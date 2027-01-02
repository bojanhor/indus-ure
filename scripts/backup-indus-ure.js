#!/usr/bin/env node
"use strict";

// Restore-ready off-site backup. The archive intentionally excludes OAuth
// credentials, login sessions, password hashes and ICS feed tokens.
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");
const { once } = require("events");
const { createInterface } = require("readline");
const { finished } = require("stream/promises");
const { promisify } = require("util");
const { Pool } = require("pg");
const { google } = require("googleapis");
const nodemailer = require("nodemailer");
const { retentionPolicy, retainLocal } = require("./backup-retention");
const { driveRetentionPolicy, manageDriveRetention } = require("./drive-backup-retention");
const { runBackupRetention, backupCleanupIssue } = require("../outputs/backup-status");
const { writeReadableCsv } = require("./backup-readable-csv");
const { verifyRecovery } = require("./verify-recovery");

const execFileAsync = promisify(execFile);
const DATABASE_URL = process.env.DATABASE_URL || "";
const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || "/var/lib/indus-ure/media");
const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || "/var/backups/indus-ure/offsite");
const APP_DIR = path.resolve(__dirname, "..");
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || "";
const OWNER_EMAIL = String(process.env.GOOGLE_DRIVE_OWNER_EMAIL || "bojan@indus.si").trim().toLowerCase();
const PARENT_FOLDER_ID = String(process.env.GOOGLE_DRIVE_BACKUP_PARENT_FOLDER_ID || process.env.GOOGLE_DRIVE_TASKS_FOLDER_ID || "").trim();
const ALERT_SMTP_URL = String(process.env.ALERT_SMTP_URL || "").trim();
const ALERT_EMAIL_FROM = String(process.env.ALERT_EMAIL_FROM || "").trim();
const ALERT_EMAIL_TO = String(process.env.ALERT_EMAIL_TO || "bojan@indus.si").trim();
const APP_ID = "indus-ure-v2";
const PURPOSE = {
  folder: "recovery-backups",
  archive: "recovery-backup",
  checksum: "recovery-checksum",
  instructions: "recovery-restore-instructions"
};

function requireConfig() {
  if (!DATABASE_URL) throw new Error("DATABASE_URL manjka.");
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REDIRECT_URI) throw new Error("Google OAuth podatki manjkajo za off-site backup.");
  if (!PARENT_FOLDER_ID) throw new Error("GOOGLE_DRIVE_BACKUP_PARENT_FOLDER_ID manjka.");
}
function stamp() { return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z"); }
function literal(value) { return `'${String(value ?? "").replaceAll("'", "''")}'`; }
async function digest(file, algorithm) {
  const hash = crypto.createHash(algorithm);
  await new Promise((resolve, reject) => fs.createReadStream(file).on("error", reject).on("data", (chunk) => hash.update(chunk)).on("end", resolve));
  return hash.digest("hex");
}
async function bytes(file) { return Number((await fsp.stat(file)).size || 0); }
const sha256 = (file) => digest(file, "sha256");
const md5 = (file) => digest(file, "md5");

function pgConnection() {
  const parsed = new URL(DATABASE_URL);
  if (!/^postgres(?:ql)?:$/.test(parsed.protocol) || !parsed.hostname || !parsed.pathname || parsed.pathname === "/") throw new Error("DATABASE_URL ni veljaven PostgreSQL URL za backup.");
  return {
    host: parsed.hostname,
    port: parsed.port || "5432",
    user: decodeURIComponent(parsed.username || ""),
    database: decodeURIComponent(parsed.pathname.replace(/^\//, "")),
    password: decodeURIComponent(parsed.password || ""),
    sslMode: parsed.searchParams.get("sslmode") || ""
  };
}
function pgpass(value) { return String(value || "").replace(/\\/g, "\\\\").replace(/:/g, "\\:"); }
async function dumpDatabase(workDir, destination, snapshot = "") {
  const db = pgConnection();
  const passfile = path.join(workDir, ".pgpass");
  await fsp.writeFile(passfile, `${pgpass(db.host)}:${pgpass(db.port)}:${pgpass(db.database)}:${pgpass(db.user)}:${pgpass(db.password)}\n`, { mode: 0o600 });
  const env = { ...process.env, PGPASSFILE: passfile };
  if (db.sslMode) env.PGSSLMODE = db.sslMode;
  const args = ["--format=custom", "--no-owner", "--no-acl", `--file=${destination}`, `--host=${db.host}`, `--port=${db.port}`, `--dbname=${db.database}`];
  if (snapshot) args.push(`--snapshot=${snapshot}`);
  for (const table of ["public.indus_users", "public.indus_sessions", "public.indus_meta", "public.indus_notifications", "public.indus_backup_runs"]) args.push(`--exclude-table-data=${table}`);
  if (db.user) args.push(`--username=${db.user}`);
  await execFileAsync("pg_dump", args, { env, maxBuffer: 2 * 1024 * 1024 });
}

async function copyMedia(destination) {
  if (!fs.existsSync(MEDIA_DIR)) return;
  for (const item of await fsp.readdir(MEDIA_DIR, { withFileTypes: true })) {
    if (item.isDirectory() || item.isFile()) await fsp.cp(path.join(MEDIA_DIR, item.name), path.join(destination, item.name), { recursive: true, force: true });
  }
}
function appFilter(source) {
  const relative = path.relative(APP_DIR, source).split(path.sep).join("/");
  if (!relative) return true;
  const parts = relative.split("/");
  if (parts.some((part) => new Set([".git", "node_modules", "data", "coverage", ".codex", ".agents"]).has(part))) return false;
  const name = parts.at(-1);
  return ![".env", ".env.local", ".env.production"].includes(name) && !name.endsWith(".log");
}
async function copyApplication(destination) { await fsp.cp(APP_DIR, destination, { recursive: true, force: true, filter: appFilter }); }
async function mediaManifest(root) {
  const files = [];
  async function walk(folder) {
    for (const item of await fsp.readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name);
      if (item.isDirectory()) await walk(file);
      else if (item.isFile()) files.push({ path: path.relative(root, file).split(path.sep).join("/"), bytes: await bytes(file), sha256: await sha256(file) });
    }
  }
  if (fs.existsSync(root)) await walk(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

// Compare the staged files, not a second read of live storage. Extra files
// (e.g. concurrent uploads) are not evidence of a broken recovery snapshot.
// Only counts may leave this function, never private media keys or hashes.
function checkMediaIntegrity(index, files) {
  const byPath = new Map(files.map(file => [file.path, file]));
  const summary = {
    status: "ok", expectedAttachments: index.length, expectedThumbnails: 0, affectedAttachments: 0,
    missingOriginals: 0, missingThumbnails: 0, emptyOriginals: 0, emptyThumbnails: 0,
    checkedOriginalSizes: 0, checkedOriginalHashes: 0, sizeMismatches: 0, hashMismatches: 0,
    unverifiableOriginals: 0
  };
  for (const row of index) {
    let affected = false;
    const original = row.storage_key && byPath.get(row.storage_key);
    if (!original) {
      summary.missingOriginals++;
      affected = true;
    } else {
      const expectedBytes = Number(row.byte_size);
      // Old rows may have a default size of zero or a non-digest identifier.
      const hasSize = Number.isSafeInteger(expectedBytes) && expectedBytes > 0;
      const hasHash = /^[a-f0-9]{64}$/i.test(row.id);
      if (original.bytes === 0) { summary.emptyOriginals++; affected = true; }
      if (!hasSize && !hasHash) { summary.unverifiableOriginals++; affected = true; }
      if (hasSize) {
        summary.checkedOriginalSizes++;
        if (original.bytes !== expectedBytes) { summary.sizeMismatches++; affected = true; }
      }
      if (hasHash) {
        summary.checkedOriginalHashes++;
        if (original.sha256 !== row.id.toLowerCase()) { summary.hashMismatches++; affected = true; }
      }
    }
    // Thumbnails share the original's ID, not its bytes or checksum.
    if (row.thumbnail_key) {
      summary.expectedThumbnails++;
      const thumbnail = byPath.get(row.thumbnail_key);
      if (!thumbnail) { summary.missingThumbnails++; affected = true; }
      else if (thumbnail.bytes === 0) { summary.emptyThumbnails++; affected = true; }
    }
    if (affected) summary.affectedAttachments++;
  }
  if (summary.affectedAttachments) summary.status = "warning";
  return summary;
}

function sensitiveKey(key) {
  const value = String(key || "").toLowerCase();
  return value === "google" || value === "calendarfeeds" || value === "calendartoken" || /(token|password|secret|credential|authorization|cookie|session|private.?key)/.test(value);
}
function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !sensitiveKey(key)).map(([key, item]) => [key, sanitize(item)]));
}
async function writeSanitizedState(pool, destination) {
  const users = await pool.query("select id, data from indus_users order by id");
  const meta = await pool.query("select key, data from indus_meta where key = any($1::text[]) order by key", [["application", "storage_version", "storage_revision"]]);
  const cleanUsers = users.rows.map((row) => ({ id: String(row.id), data: sanitize(row.data) }));
  const cleanMeta = meta.rows.map((row) => ({ key: String(row.key), data: sanitize(row.data) }));
  const json = JSON.stringify({ users: cleanUsers, meta: cleanMeta });
  if (/(refresh_token|access_token|id_token|passwordhash|calendarfeeds|calendartoken)/i.test(json)) throw new Error("Sanitizacija recovery backupa je zaznala skrivnost v paketu.");
  const sql = [
    "-- Generated by INDUS URE. No OAuth credentials, login sessions, password hashes or ICS feed tokens.",
    "begin;", "delete from indus_sessions;", "delete from indus_users;", "delete from indus_meta;"
  ];
  if (cleanUsers.length) sql.push(`insert into indus_users (id, data) values\n${cleanUsers.map((row) => `  (${literal(row.id)}, ${literal(JSON.stringify(row.data))}::jsonb)`).join(",\n")}\non conflict (id) do update set data = excluded.data, updated_at = now();`);
  if (cleanMeta.length) sql.push(`insert into indus_meta (key, data) values\n${cleanMeta.map((row) => `  (${literal(row.key)}, ${literal(JSON.stringify(row.data))}::jsonb)`).join(",\n")}\non conflict (key) do update set data = excluded.data, updated_at = now();`);
  sql.push("commit;", "");
  await fsp.writeFile(destination, sql.join("\n"), { mode: 0o600 });
}

async function dumpConsistentDatabase(pool, workDir, database, state, {
  dump = dumpDatabase, writeState = writeSanitizedState, writeCsv = writeReadableCsv,
  metadata = { backupId: "snapshot", createdAt: new Date().toISOString() }
} = {}) {
  const client = await pool.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    const snapshot = (await client.query("select pg_export_snapshot() as snapshot")).rows[0].snapshot;
    await dump(workDir, database, snapshot);
    await writeState(client, state);
    const readableCsv = await writeCsv(client, workDir, metadata);
    const mediaIndex = (await client.query("select id, storage_key, thumbnail_key, byte_size from indus_attachments")).rows;
    await client.query("commit");
    return { readableCsv, mediaIndex };
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally { client.release(); }
}

function baseRestoreGuide() {
  return "INDUS URE - HITRA OBNOVA\n==========================\nPosodobljeno 2. 1. 2027. Velja za Ure, NE za Fakture.\nPodrobnosti: application/OPERATIONS.md in application/DEPLOY-UBUNTU.md.\n\nPaket vsebuje PostgreSQL bazo, priloge, kodo aplikacije in app-config.json. Datoteko app-config.json po pregledu obnovi v /var/lib/indus-ure/app-config.json (lastnik indus-ure, pravice 0600). V testnem okolju je v DATA_DIR. Namenoma NE vsebuje OAuth žetonov, prijavnih sej, hashov gesel, ICS povezav ali /etc/indus-ure.env.\ndatabase.dump in sanitized-state.sql sta zajeta v istem izvoženem PostgreSQL posnetku. Obnovi OBA iz ISTEGA paketa.\n\n1. Prenesi .tar.gz in istoimensko .sha256 datoteko. Preveri in razpakiraj v zasebno mapo:\n   sha256sum -c indus-ure-recovery-....tar.gz.sha256\n   umask 077\n   mkdir -m 0700 restore && tar --no-same-owner --no-same-permissions -xzf indus-ure-recovery-....tar.gz -C restore\n   chmod 0600 restore/database.dump restore/sanitized-state.sql\n   Datoteki odpre tvoja lupina. Uporabniku postgres ne odpiraj dostopa do mape ali datotek.\n\n2. Na ciljnem Ubuntu namesti Node 20+, PostgreSQL, nginx, git in tar ter obdelavo slik:\n   sudo apt-get install -y libvips-tools libheif-examples\n   Ustvari uporabnika indus-ure in mape po application/DEPLOY-UBUNTU.md.\n   NAJPREJ preveri obnovo v izolirani bazi in hash prilog. Za redno objavo je obvezen run-indus-ure-postgres-qa; obnovitev produkcije potrebuje posebej dovoljenje lastnika.\n\n3. Pred potrjeno produkcijsko obnovo naredi neodvisno kopijo trenutne baze, medijev in okolja. Ustavi aplikacijo IN vse skripte, timerje ali druge pisce baze. Preveri ciljni strežnik:\n   sudo systemctl stop indus-ure.service indus-ure-worker-digest.timer indus-ure-backup.timer\n   Preveri tudi morebitne že tekoče digest/backup storitve.\n\n4. BAZA - naslednji ukazi PREPIŠEJO indus_ure, nikoli indus_fakture:\n   sudo -u postgres dropdb --if-exists indus_ure\n   sudo -u postgres createdb --owner=indus_ure indus_ure\n   sudo -u postgres pg_restore --exit-on-error --no-owner --no-acl --role=indus_ure -d indus_ure < restore/database.dump\n   sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d indus_ure < restore/sanitized-state.sql\n   Ne izpusti indus_meta/storage_revision. Ne zaganjaj starega pisca brez CAS zaščite.\n\n5. PRILOGE IN KODA:\n   Ohranjen star MEDIA_DIR naj bo ločena pred-obnovitvena kopija; ne briši ga vnaprej.\n   Pripravi prazno /var/lib/indus-ure/media in vanjo kopiraj restore/media/.\n   Lastništvo indus-ure:indus-ure, zasebne mape 0700.\n   Kodo restore/application/ pripravi kot ločeno preverjeno izdajo, npm ci --omit=dev.\n   Ne prepisuj aktivne izdaje. Preklop izvedi šele po testih, z aplikacijo ustavljeno.\n   Nepovezane stare medijske datoteke se namenoma ohranijo; čiščenje ni del obnove.\n\n6. Ročno obnovi /etc/indus-ure.env iz LOČENEGA varnega zapisa:\n   DATABASE_URL, NODE_ENV=production, HOST=127.0.0.1, PORT=8123,\n   MEDIA_DIR=/var/lib/indus-ure/media, PUBLIC_BASE_URL=https://ure.indus.si,\n   Google OAuth, GOOGLE_DRIVE_BACKUP_PARENT_FOLDER_ID,\n   GOOGLE_DRIVE_TASKS_FOLDER_ID (Dokumenti/Preglednice), GOOGLE_DRIVE_OWNER_EMAIL,\n   BACKUP_DIR=/var/backups/indus-ure/offsite.\n   Lokalna javna prijava z geslom NI vključena. Google identitete uporabnikov ostanejo.\n   Izbirna servisna LAN prijava zahteva LAN_SUPPORT_LOGIN_ENABLED, LAN_SUPPORT_LOGIN_PASSWORD\n   (vsaj 24 znakov), izbiro obstoječega uporabnika ter preverjen LAN proxy;\n   natančna imena in omrežne pogoje preveri v OPERATIONS.md. Ne odpiraj je internetu.\n   Skrivnosti in sej ne kopiraj v chat ali Git.\n\n7. Namesti systemd/nginx datoteke iz application/deploy/, nato:\n   sudo systemctl daemon-reload\n   sudo systemctl start indus-ure.service\n   curl --fail http://127.0.0.1:8123/api/health\n   Preveri prijavo, opravilo, prilogo, obračun, števila vrstic in dnevnik napak.\n   Šele po uspešnem preverjanju ponovno vključi prej omogočene timerje.\n\n8. Kot Bojan v Nastavitvah ponovno poveži Google. ICS povezave in seje se ne obnovijo.\n   Ustvari nove read-only ICS povezave ter preveri uspešen nov recovery backup in Drive navodila.\n\nPred produkcijsko obnovo postopek preveri na ločenem testnem strežniku.\n";
}
function restoreGuide() {
  return baseRestoreGuide().replace("Posodobljeno 11. 9. 2026.", "Posodobljeno 23. 10. 2026.")
    .replace("2. Na ciljnem Ubuntu", "Pred obnovo preveri polje mediaIntegrity v manifest.json. Status warning pomeni, da del prilog manjka ali ga ni bilo mogoče potrditi. Primerjaj indus_attachments z mediaFiles in preveri izvorne datoteke ter starejše kopije. Preverjen prenos arhiva sam po sebi ne dokazuje popolnosti prilog. V starejših kopijah tega polja ni.\n\n2. Na ciljnem Ubuntu")
    + "\nBERLJIV PREGLED BREZ APLIKACIJE\nV arhivu sta dogodki.csv in vpisi-ur.csv, zajeta v ISTEM PostgreSQL posnetku kot baza. Zadnja izvoza sta tudi samostojni datoteki v isti mapi Google Drive; vedno preveri stolpca Izvoz (UTC) in ID varnostne kopije.\nOdpri ju z Excelom ali LibreOffice: UTF-8, locilo podpicje, narekovaj dvojni, decimalna vejica. Datumi so YYYY-MM-DD, ure lokalne Europe/Ljubljana; casovni zigi izvoza so UTC. Opisi ohranijo prelome vrstic. Besedilo, ki bi ga preglednica izvedla kot formulo, ima varnostni apostrof.\ndogodki.csv vsebuje vse ohranjene dogodke (eno vrstico na skupno opravilo), vpise ur, material, zapiske in stare koledarske vnose. Izvajalci so navedeni skupaj. vpisi-ur.csv vsebuje posamezne vpise dela, malice, voznje in nabave po delavcih.\nVkljucena sta arhiv in kos: filtriraj Stanje zapisa. Trajno izbrisanih dogodkov v novi kopiji ni; poisci starejsi arhiv. Priloge so v media/, niso vgrajene v CSV. CSV ni popolna obnova baze, zgodovine ali obracunov.\nVpisane ure so razlika od-do, ne koncni obracun place (malica, prevoz na delo, popravki in urne postavke se ne preracunavajo). Prazna numericna polja pomenijo, da vrednost ni vpisana; niso nicla. Minute/ure za stranko so predogled dogodka, pri garanciji 0, in niso ponovno sestevane pri vec izvajalcih. Stari koledarski vnosi so samo v dogodki.csv, da ne podvojijo ur. ID obracunov pomagajo prepoznati ze obracunane vpise.\nDatoteki sta zaupni poslovni evidenci. Ne spreminjaj njunih pravic deljenja. Samostojni datoteki se ob vsakem backupu posodobita; rocne opombe shrani v svojo kopijo. Ob napaki izvoza ostaneta prejsnji datoteki. Ce se ustavi nalaganje med datotekama, lahko kazeta razlicna ID kopije; uporabi par iz istega preverjenega arhiva.\n"
    + "\nHRAMBA KOPIJ\nGoogle Drive: največ 7 popolnih kopij – zadnja kopija za danes/včeraj/predvčeraj ter po ena zadnja kopija iz zadnjih 4 zaključenih tednov (ponedeljek–nedelja, Europe/Ljubljana). Dnevna in tedenska točka lahko uporabljata isti paket; v ponedeljek in torek je ob rednem kopiranju 6 paketov, ostale dni 7. Tretja tedenska točka se ohrani, da lahko postane četrta. To ni natančna drseča starost 7/14/28 dni. Manjkajoči tedni ostanejo prazni. Lokalno: nespremenjeno 7 dnevnih in 3 pred-objavne. Najmanj 3 popolne kopije, če so na voljo. Pred-objavna oznaka na Drivu ne podaljša hrambe.\nNastavitve: BACKUP_OFFSITE_RETENTION_MODE=daily3-weekly4-v1, BACKUP_OFFSITE_DELETE_APPROVED=true po izrecnem dovoljenju lastnika z dne 23. 10. 2026, BACKUP_LOCAL_RETENTION_DAYS=7, BACKUP_LOCAL_DEPLOYMENT_COPIES=3. Stari BACKUP_OFFSITE_RETENTION_DAYS in BACKUP_OFFSITE_DEPLOYMENT_COPIES ne veljata več. Trajni izbris je nepovraten in se izvede šele po preverjeni novi kopiji. CSV in navodila se ne brišejo.\nPodroben postopek in omejitve: application/OPERATIONS.md.\n";
}
async function verifyLocalArchive(file, start = spawn) {
  // Large media collections can have hundreds of thousands of paths. Drain
  // the complete listing and check tar's exit even after all names were seen.
  const missing = new Set(["database.dump", "sanitized-state.sql", "dogodki.csv", "vpisi-ur.csv", "media", "application/package.json", "RESTORE-INDUS-URE.txt", "manifest.json"]);
  const tar = start("tar", ["-tzf", file], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const listing = createInterface({ input: tar.stdout, crlfDelay: Infinity });
  listing.on("line", name => {
    missing.delete(name);
    if (name.startsWith("media/")) missing.delete("media");
  });
  let detail = "";
  tar.stderr.setEncoding("utf8").on("data", chunk => { detail += chunk.slice(0, 1024 - detail.length); });
  const [[code, signal]] = await Promise.all([once(tar, "close"), once(listing, "close"), finished(tar.stderr)]);
  if (code !== 0) throw new Error(`Preverjanje arhiva ni uspelo (tar ${signal || code}): ${detail.trim()}`);
  if (missing.size) throw new Error(`Lokalni recovery paket nima: ${[...missing].join(", ")}.`);
}

function poolForDatabase() { return new Pool({ connectionString: DATABASE_URL, ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false } }); }
async function ensureTables(pool) {
  await pool.query(`
    create table if not exists indus_backup_runs (id text primary key, status text not null, finished_at timestamptz, data jsonb not null, created_at timestamptz not null default now());
    create table if not exists indus_meta (key text primary key, data jsonb not null, updated_at timestamptz not null default now());
    create table if not exists indus_notifications (id text primary key, user_id text not null default '', severity text not null default 'info', read_at timestamptz, data jsonb not null, created_at timestamptz not null default now());
    create index if not exists indus_notifications_user_idx on indus_notifications (user_id, read_at, created_at desc);
  `);
}
async function recordRun(pool, id, status, data) {
  await pool.query("insert into indus_backup_runs (id, status, finished_at, data) values ($1, $2, now(), $3::jsonb) on conflict (id) do update set status = excluded.status, finished_at = excluded.finished_at, data = excluded.data", [id, status, JSON.stringify(data)]);
  // Only operational metadata for completed backup jobs; never business rows.
  // Keep the last year, at least 400 results and the last of each outcome.
  try {
    await pool.query(`with jobs as (
      select id, finished_at,
        row_number() over (order by finished_at desc, id desc) as recent,
        row_number() over (partition by status order by finished_at desc, id desc) as by_status
      from indus_backup_runs where finished_at is not null and status in ('success','failed')
    ) delete from indus_backup_runs where id in (
      select id from jobs where recent > 400 and by_status > 1 and finished_at < now() - interval '1 year'
    )`);
  } catch { process.stderr.write("Preveri hrambo dnevnika kopij Ur.\n"); }
}
async function clearBackupAlerts(pool) {
  // A successful retry proves the current backup is healthy, but it must not erase a failed backup before it is seen.
  await pool.query("delete from indus_notifications where user_id = $1 and read_at is null and data ->> 'code' = $2", ["bojan", "backup-stale"]);
}
async function recordFailureAlert(pool, result) {
  const existing = await pool.query("select id from indus_notifications where user_id = $1 and read_at is null and data ->> 'code' = $2 limit 1", ["bojan", "backup-failed"]);
  if (existing.rowCount) return;
  const notification = { id: crypto.randomUUID(), code: "backup-failed", severity: "critical", title: "Varnostna kopija ni uspela", message: `Samodejni recovery backup ni uspel: ${result.error}`.slice(0, 900), createdAt: result.finishedAt };
  await pool.query("insert into indus_notifications (id, user_id, severity, data) values ($1, $2, $3, $4::jsonb)", [notification.id, "bojan", notification.severity, JSON.stringify(notification)]);
}
async function notifyFailure(result) {
  if (!ALERT_SMTP_URL || !ALERT_EMAIL_FROM || !ALERT_EMAIL_TO) return;
  await nodemailer.createTransport(ALERT_SMTP_URL).sendMail({ from: ALERT_EMAIL_FROM, to: ALERT_EMAIL_TO, subject: "INDUS URE: neuspesna varnostna kopija", text: `Backup ${result.id} ni uspel ob ${result.finishedAt}.\n\n${result.error}` });
}

async function driveForOwner(pool) {
  const result = await pool.query("select data from indus_users where lower(coalesce(data->>'email', '')) = $1 limit 1", [OWNER_EMAIL]);
  const user = result.rows[0]?.data;
  if (!user?.google?.tokens || !user?.google?.driveScopeVersion) throw new Error("Bojan mora v INDUS URE ponovno povezati Google Drive pred prvim off-site backupom.");
  const auth = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
  auth.setCredentials(user.google.tokens);
  return google.drive({ version: "v3", auth });
}
async function meta(pool, key) { return (await pool.query("select data from indus_meta where key = $1", [key])).rows[0]?.data || null; }
async function setMeta(pool, key, value) { await pool.query("insert into indus_meta (key, data) values ($1, $2::jsonb) on conflict (key) do update set data = excluded.data, updated_at = now()", [key, JSON.stringify(value)]); }
async function backupFolder(pool, drive) {
  const stored = await meta(pool, "backup_drive_folder");
  if (stored?.id) {
    try {
      const current = await drive.files.get({ fileId: stored.id, fields: "id,mimeType,trashed" });
      if (current.data?.mimeType === "application/vnd.google-apps.folder" && !current.data.trashed) return current.data.id;
    } catch {}
  }
  const q = [`'${PARENT_FOLDER_ID.replace(/'/g, "\\'")}' in parents`, "trashed = false", "mimeType = 'application/vnd.google-apps.folder'", `appProperties has { key='indusApp' and value='${APP_ID}' }`, `appProperties has { key='purpose' and value='${PURPOSE.folder}' }`].join(" and ");
  const found = await drive.files.list({ q, fields: "files(id)", orderBy: "createdTime asc", pageSize: 10 });
  let id = found.data.files?.[0]?.id || "";
  if (!id) {
    const created = await drive.files.create({ requestBody: { name: "INDUS URE - recovery backups", mimeType: "application/vnd.google-apps.folder", parents: [PARENT_FOLDER_ID], appProperties: { indusApp: APP_ID, purpose: PURPOSE.folder } }, fields: "id,parents" });
    id = created.data?.id || "";
    if (!id || !(created.data.parents || []).includes(PARENT_FOLDER_ID)) throw new Error("Namenske Drive mape za backup ni mogoče varno ustvariti.");
  }
  await setMeta(pool, "backup_drive_folder", { id, parentId: PARENT_FOLDER_ID, createdAt: new Date().toISOString() });
  return id;
}
async function upload(drive, folderId, localFile, purpose, backupId = "", mimeType = "application/octet-stream") {
  const result = await drive.files.create({
    requestBody: { name: path.basename(localFile), parents: [folderId], mimeType, appProperties: { indusApp: APP_ID, purpose, ...(backupId ? { backupId } : {}) } },
    media: { mimeType, body: fs.createReadStream(localFile) },
    fields: "id,name,size,md5Checksum,parents,trashed"
  });
  if (!result.data?.id || result.data.trashed || !(result.data.parents || []).includes(folderId)) throw new Error(`Google Drive ni sprejel ${path.basename(localFile)}.`);
  return result.data;
}
async function verifyDrive(drive, folderId, localFile, remote) {
  const [size, localMd5, fetched] = await Promise.all([bytes(localFile), md5(localFile), drive.files.get({ fileId: remote.id, fields: "id,size,md5Checksum,parents,trashed" })]);
  const fresh = fetched.data || {};
  if (fresh.trashed || !(fresh.parents || []).includes(folderId)) throw new Error(`Google Drive datoteke ${path.basename(localFile)} ni v pravi mapi.`);
  if (Number(fresh.size || 0) !== size) throw new Error(`Google Drive velikost ni pravilna: ${path.basename(localFile)}.`);
  if (!fresh.md5Checksum || fresh.md5Checksum.toLowerCase() !== localMd5.toLowerCase()) throw new Error(`Google Drive MD5 preverjanje ni uspelo: ${path.basename(localFile)}.`);
  return { id: fresh.id, bytes: size, md5: localMd5 };
}
async function upsertInstructions(drive, folderId, file) {
  const q = [`'${folderId.replace(/'/g, "\\'")}' in parents`, "trashed = false", `appProperties has { key='indusApp' and value='${APP_ID}' }`, `appProperties has { key='purpose' and value='${PURPOSE.instructions}' }`].join(" and ");
  const found = await drive.files.list({ q, fields: "files(id)", orderBy: "createdTime desc", pageSize: 1 });
  const requestBody = { name: path.basename(file), mimeType: "text/plain", appProperties: { indusApp: APP_ID, purpose: PURPOSE.instructions } };
  const existing = found.data.files?.[0]?.id;
  const remote = existing
    ? (await drive.files.update({ fileId: existing, requestBody, media: { mimeType: "text/plain", body: fs.createReadStream(file) }, fields: "id,size,md5Checksum,parents,trashed" })).data
    : await upload(drive, folderId, file, PURPOSE.instructions, "", "text/plain");
  return verifyDrive(drive, folderId, file, remote);
}
async function upsertReadableCsv(drive, folderId, file, metadata) {
  const name = path.basename(file);
  if (!["dogodki.csv", "vpisi-ur.csv"].includes(name) || !/^[\w-]+$/.test(folderId)) throw new Error("Neveljaven CSV cilj.");
  const purpose = `recovery-latest-${name}`;
  const fields = "id,name,mimeType,size,md5Checksum,parents,trashed,ownedByMe,appProperties";
  const found = await drive.files.list({
    q: `'${folderId}' in parents and trashed = false and appProperties has { key='indusApp' and value='${APP_ID}' } and appProperties has { key='purpose' and value='${purpose}' }`,
    fields: `nextPageToken,files(${fields})`, pageSize: 100
  });
  if (found.data.nextPageToken || (found.data.files || []).length > 1) throw new Error(`Podvojeni avtomatski CSV na Drive: ${name}.`);
  const existing = found.data.files?.[0];
  if (existing) {
    const fresh = (await drive.files.get({ fileId: existing.id, fields })).data;
    if (!fresh || fresh.trashed || fresh.ownedByMe !== true || !fresh.parents?.includes(folderId)
        || fresh.mimeType !== "text/csv" || fresh.appProperties?.indusApp !== APP_ID || fresh.appProperties?.purpose !== purpose) {
      throw new Error(`Drive CSV ni več v upravljani mapi ali nima pravega lastništva: ${name}.`);
    }
  }
  const requestBody = { name, mimeType: "text/csv",
    description: `INDUS URE – samodejni berljivi izvoz. Posnetek: ${metadata.createdAt}. ${metadata.rows} vrstic. Ob vsakem backupu se nadomesti; ročne opombe shrani v svojo kopijo.`,
    appProperties: { indusApp: APP_ID, purpose, backupId: metadata.backupId, snapshotAt: metadata.createdAt } };
  const media = { mimeType: "text/csv", body: fs.createReadStream(file) };
  const remote = existing
    ? (await drive.files.update({ fileId: existing.id, requestBody, media, fields })).data
    : (await drive.files.create({ requestBody: { ...requestBody, parents: [folderId] }, media, fields })).data;
  if (!remote?.id) throw new Error(`Drive ni sprejel CSV: ${name}.`);
  return { name, rows: metadata.rows, backupId: metadata.backupId, ...await verifyDrive(drive, folderId, file, remote) };
}
async function inspectOrMarkDriveRetention({ markOnly = false, requiredArchive } = {}) {
  requireConfig();
  const pool = poolForDatabase(); let lock;
  try {
    lock = await pool.connect();
    if (!(await lock.query("select pg_try_advisory_lock(hashtext('indus-ure-recovery-backup')) as locked")).rows[0].locked) throw new Error("Druga varnostna kopija že poteka.");
    const folderId = (await meta(pool, "backup_drive_folder"))?.id;
    if (!folderId) throw new Error("Obstoječa mapa Drive kopij ni nastavljena.");
    return await manageDriveRetention(await driveForOwner(pool), folderId, { directory: BACKUP_DIR, policy: driveRetentionPolicy(), dryRun: !markOnly, markOnly, requiredArchive });
  } finally {
    if (lock) { await lock.query("select pg_advisory_unlock(hashtext('indus-ure-recovery-backup'))").catch(() => {}); lock.release(); }
    await pool.end();
  }
}
// A prolonged Drive outage must not fill storage with one new copy per retry.
// Under the backup lock, publish a private, content-addressed rescue link
// before any network call. Never rotate regular backups on a failed upload.
async function storeLocalFallback(directory, archive, checksum) {
  const name = `indus-ure-local-only-${checksum}.tar.gz`;
  const rescue = path.join(directory, name);
  const stat = await fsp.lstat(archive);
  if (!stat.isFile() || !/^[0-9a-f]{64}$/.test(checksum) || (stat.mode & 0o077)) throw new Error("Nevarna lokalna kopija.");
  try { await fsp.link(archive, rescue); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    const saved = await fsp.lstat(rescue);
    if (!saved.isFile() || saved.uid !== stat.uid || await sha256(rescue) !== checksum) throw error;
  }
  for (const other of await fsp.readdir(directory)) {
    const match = /^indus-ure-local-only-([0-9a-f]{64})\.tar\.gz$/.exec(other);
    if (!match || other === name) continue;
    const file = path.join(directory, other);
    const prev = await fsp.lstat(file);
    if (!prev.isFile() || prev.uid !== stat.uid || prev.nlink !== 1 || (prev.mode & 0o077)
        || await sha256(file) !== match[1]) continue;
    const current = await fsp.lstat(file);
    if (current.ino === prev.ino && current.dev === prev.dev && current.ctimeMs === prev.ctimeMs) await fsp.unlink(file);
  }
  return rescue;
}

async function publishLocal(directory, archive, checksumPath, rescue) {
  const target = path.join(directory, path.basename(archive));
  await fsp.link(archive, target);
  try { await fsp.link(checksumPath, target + ".sha256"); }
  catch (err) { await fsp.unlink(target); throw err; }
  const saved = await fsp.lstat(rescue), published = await fsp.lstat(target);
  if (saved.ino === published.ino && saved.dev === published.dev) await fsp.unlink(rescue);
}

async function main() {
  const id = `backup-${stamp()}-${crypto.randomBytes(4).toString("hex")}`;
  const pool = poolForDatabase(); let work = "", backupLock = null;
  try {
    requireConfig();
    const localRetentionPolicy = retentionPolicy();
    const offsiteRetentionPolicy = driveRetentionPolicy();
    backupLock = await pool.connect();
    if (!(await backupLock.query("select pg_try_advisory_lock(hashtext('indus-ure-recovery-backup')) as locked")).rows[0].locked) throw new Error("Druga varnostna kopija že poteka.");
    await ensureTables(pool);
    await fsp.mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 });
    work = await fsp.mkdtemp(path.join(BACKUP_DIR, ".working-"));
    const database = path.join(work, "database.dump"), state = path.join(work, "sanitized-state.sql"), media = path.join(work, "media"), application = path.join(work, "application"), guide = path.join(work, "RESTORE-INDUS-URE.txt"), manifestPath = path.join(work, "manifest.json");
    const archive = path.join(work, `indus-ure-recovery-${stamp()}.tar.gz`), checksumPath = `${archive}.sha256`;
    await fsp.mkdir(media, { recursive: true, mode: 0o700 });
    const createdAt = new Date().toISOString();
    const { readableCsv, mediaIndex } = await dumpConsistentDatabase(pool, work, database, state, { metadata: { backupId: id, createdAt } });
    await copyMedia(media);
    await copyApplication(application);
    const configuration = require("../outputs/app-config").createAppConfig({
      file: path.join(process.env.NODE_ENV === "production" ? "/var/lib/indus-ure" : (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(APP_DIR, "outputs", "data")), "app-config.json")
    }).get();
    await fsp.writeFile(path.join(work, "app-config.json"), JSON.stringify(configuration, null, 2), { mode: 0o600 });
    await fsp.writeFile(guide, restoreGuide(), { mode: 0o600 });
    const mediaFiles = await mediaManifest(media);
    const mediaIntegrity = checkMediaIntegrity(mediaIndex, mediaFiles);
    const manifest = { format: "indus-ure-recovery-v2", id, createdAt, readableCsv, application: "INDUS URE", database: "database.dump", sanitizedState: "sanitized-state.sql", media: "media", applicationSource: "application", configuration: "app-config.json", applicationSecretsIncluded: false, excluded: ["OAuth tokens", "password hashes", "active sessions", "ICS feed tokens", "server environment secrets"], mediaFiles, mediaIntegrity, verification: ["local tar listing", "isolated PostgreSQL restore and media verification", "SHA-256 sidecar", "Google Drive size", "Google Drive MD5", "fresh Drive metadata read"], restore: "Follow RESTORE-INDUS-URE.txt." };
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    await execFileAsync("tar", ["-C", work, "-czf", archive, "database.dump", "sanitized-state.sql", "dogodki.csv", "vpisi-ur.csv", "media", "application", "app-config.json", "RESTORE-INDUS-URE.txt", "manifest.json"], { maxBuffer: 2 * 1024 * 1024 });
    await verifyLocalArchive(archive);
    const restoreCheck = await verifyRecovery(archive);
    if (restoreCheck.status !== "ok") throw new Error("Preizkus obnovitve ni uspel.");
    const checksum = await sha256(archive);
    await fsp.writeFile(checksumPath, `${checksum}  ${path.basename(archive)}\n`, { mode: 0o600 });
    const rescue = await storeLocalFallback(BACKUP_DIR, archive, checksum);
    const drive = await driveForOwner(pool), folderId = await backupFolder(pool, drive);
    // Never leave an orphaned large upload if its small sidecar cannot be written.
    const instructions = await upsertInstructions(drive, folderId, guide);
    const remoteChecksum = await upload(drive, folderId, checksumPath, PURPOSE.checksum, id, "text/plain");
    const remoteArchive = await upload(drive, folderId, archive, PURPOSE.archive, id);
    const [archiveCheck, checksumCheck] = await Promise.all([verifyDrive(drive, folderId, archive, remoteArchive), verifyDrive(drive, folderId, checksumPath, remoteChecksum)]);
    const readableFiles = [];
    // Publish only fully generated files AFTER the recovery archive is verified.
    // Updates retain IDs/sharing; no deletion and no accumulating daily CSV copies.
    for (const file of readableCsv) readableFiles.push(await upsertReadableCsv(drive, folderId, path.join(work, file.name), { ...file, backupId: id, createdAt }));
    const result = { id, status: "success", createdAt: manifest.createdAt, readableFiles, mediaIntegrity, restoreCheck, recoveryFile: path.basename(archive), checksumFile: path.basename(checksumPath), bytes: archiveCheck.bytes, md5: archiveCheck.md5, sha256: checksum, driveFileId: archiveCheck.id, driveChecksumFileId: checksumCheck.id, driveFolderId: folderId, verified: { restored: restoreCheck.status === "ok", localArchive: true, driveSize: true, driveMd5: true, freshDriveRead: true, restoreInstructions: Boolean(instructions.id), readableCsv: readableFiles.length === 2 } };
    await publishLocal(BACKUP_DIR, archive, checksumPath, rescue);
    await runBackupRetention(result, {
      drive: () => manageDriveRetention(drive, folderId, { directory: BACKUP_DIR, verifiedBackup: result, policy: offsiteRetentionPolicy, allowPermanentDelete: process.env.BACKUP_OFFSITE_DELETE_APPROVED === "true" }),
      local: () => retainLocal(BACKUP_DIR, { verifiedBackup: result, policy: localRetentionPolicy }),
      media: () => require("./media-cleanup").cleanupMedia(backupLock, MEDIA_DIR, { proof: result })
    });
    await recordRun(pool, id, "success", result);
    // The app monitor reports cleanup warnings separately from backup failure.
    const cleanupIssue = backupCleanupIssue(result);
    if (cleanupIssue) process.stderr.write(`INDUS URE backup WARNING [${cleanupIssue.code}]: ${cleanupIssue.message}\n`);
    try { await clearBackupAlerts(pool); } catch (error) { process.stderr.write(`Backup alert cleanup failed: ${error.message}\n`); }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const result = { id, status: "failed", finishedAt: new Date().toISOString(), error: error.message || String(error), ...(error.driveRetention ? { driveRetention: error.driveRetention } : {}) };
    try { await recordRun(pool, id, "failed", result); } catch {}
    try { await recordFailureAlert(pool, result); } catch (notifyError) { process.stderr.write(`Backup app notification failed: ${notifyError.message || notifyError}\n`); }
    try { await notifyFailure(result); } catch (notifyError) { process.stderr.write(`Backup email notification failed: ${notifyError.message || notifyError}\n`); }
    process.stderr.write(`INDUS URE backup failed: ${result.error}\n`); process.exitCode = 1;
  } finally {
    if (work) await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    if (backupLock) {
      await backupLock.query("select pg_advisory_unlock(hashtext('indus-ure-recovery-backup'))").catch(() => {});
      backupLock.release();
    }
    await pool.end().catch(() => {});
  }
}
if (require.main === module) {
  process.umask(0o077);
  if (process.argv.length === 2) main();
  else if (process.argv.length === 3 && process.argv[2] === "--inspect-retention") {
    inspectOrMarkDriveRetention().then(result => process.stdout.write(JSON.stringify(result) + "\n"))
      .catch(error => { process.stderr.write(error.message + "\n"); process.exitCode = 1; });
  } else { process.stderr.write("Neveljavni argumenti. Za pregled uporabi --inspect-retention.\n"); process.exitCode = 1; }
}
module.exports = { dumpConsistentDatabase, dumpDatabase, writeSanitizedState, mediaManifest, checkMediaIntegrity, verifyLocalArchive, sanitize, restoreGuide, inspectOrMarkDriveRetention, upsertReadableCsv };
module.exports.storeLocalFallback = storeLocalFallback;
module.exports.publishLocal = publishLocal;
