#!/usr/bin/env node
"use strict";

// Only for INDUS Ure's own freshly generated recovery archives. Do not execute
// untrusted SQL. No config, database connection, clients or code from the app.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { createGunzip } = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const tar = require("tar-stream");

const PG = "/usr/lib/postgresql/18/bin";
const MB = 1024 * 1024;
const staged = new Map([
  ["database.dump", 2048 * MB],
  ["sanitized-state.sql", 256 * MB],
  ["manifest.json", 32 * MB]
]);
const required = [...staged.keys(), "application/package.json", "application/outputs/server.js",
  "app-config.json", "dogodki.csv", "vpisi-ur.csv", "RESTORE-INDUS-URE.txt"];

function check(ok) {
  if (!ok) throw new Error("Preizkus obnovitve ni uspel.");
}

// Do not extract by pathname. Only the three fixed files above touch disk.
// Hash media as it passes, including unreferenced files covered by the manifest.
async function readArchive(archive, work) {
  const members = new Set(), media = new Map();
  const extract = tar.extract();
  let total = 0;
  async function consume({ name, type, size }, body) {
    check(["file", "directory"].includes(type) && Number.isSafeInteger(size) && size >= 0);
    if (type === "directory") name = name.replace(/\/$/, "");
    check(!/[\\:\x00-\x1f]/.test(name) && name.length <= 4096
      && name.split("/").every(part => part && part !== "." && part !== ".."));
    check(!members.has(name) && members.size < 250000);
    members.add(name);
    total += size;
    check(total <= 64 * 1024 * MB);
    if (staged.has(name)) {
      check(type === "file" && size > 0 && size <= staged.get(name));
      await pipeline(body, fs.createWriteStream(path.join(work, name), { flags: "wx", mode: 0o600 }));
      return;
    }
    if (required.includes(name)) check(type === "file" && size > 0);
    const hash = type === "file" && name.startsWith("media/") && crypto.createHash("sha256");
    for await (const chunk of body) if (hash) hash.update(chunk);
    if (hash) media.set(name.slice(6), { bytes: size, sha256: hash.digest("hex") });
  }
  extract.on("entry", (header, body, next) => {
    body.on("error", () => {}); // streamx forwards its failure to the enclosing extractor too
    consume(header, body).then(() => next(), next);
  });
  const stat = await fs.promises.lstat(archive);
  check(stat.isFile() && stat.size > 0);
  await pipeline(fs.createReadStream(archive), createGunzip(), extract,
    { signal: AbortSignal.timeout(10 * 60 * 1000) });
  check(required.every(name => members.has(name)));
  const manifest = JSON.parse(await fs.promises.readFile(path.join(work, "manifest.json"), "utf8"));
  check(manifest.format === "indus-ure-recovery-v2" && manifest.applicationSecretsIncluded === false);
  check(manifest.mediaIntegrity?.status === "ok" && Array.isArray(manifest.mediaFiles));
  const pending = new Set(media.keys());
  for (const file of manifest.mediaFiles) {
    const actual = media.get(file.path);
    check(pending.delete(file.path) && file.sha256 === actual.sha256 && file.bytes === actual.bytes);
  }
  check(!pending.size);
  return { media, expected: manifest.mediaIntegrity };
}

function verifyAttachments({ media, expected }, rows) {
  let thumbnails = 0;
  check(rows.length === expected.expectedAttachments);
  for (const row of rows) {
    const file = media.get(row.storage_key);
    check(file?.bytes > 0);
    const hasHash = /^[a-f0-9]{64}$/i.test(row.id);
    // Historical records may only have one of size/hash.
    check(hasHash || Number(row.byte_size) > 0);
    if (hasHash) check(file.sha256 === row.id.toLowerCase());
    if (Number(row.byte_size) > 0) check(file.bytes === Number(row.byte_size));
    if (row.thumbnail_key) {
      check(media.get(row.thumbnail_key)?.bytes > 0);
      thumbnails++;
    }
  }
  check(thumbnails === expected.expectedThumbnails);
  return { status: "ok", attachments: rows.length, thumbnails, mediaFiles: media.size };
}

// No host PG*, password, shell profile, service file, application secret or
// network endpoint is inherited. Never fall back to the default socket/port.
function postgres(work) {
  const env = {
    PATH: PG + ":/usr/bin:/bin", LC_ALL: "C.UTF-8", HOME: work, TMPDIR: work,
    PGHOST: work, PGPORT: "55872", PGUSER: "bootstrap", PGCONNECT_TIMEOUT: "5"
  };
  const data = path.join(work, "cluster");
  function run(binary, args, stdin = "ignore", timeout = 45000) {
    return execFileSync(path.join(PG, binary), args, {
      cwd: work, env, stdio: [stdin, "pipe", "pipe"], encoding: "utf8",
      timeout, killSignal: "SIGKILL", maxBuffer: 32 * MB
    }).trim();
  }
  const client = ["-XAtq", "-w", "-v", "ON_ERROR_STOP=1"];
  const app = [...client, "-U", "verify_only", "-d", "restore_probe"];
  function fromFile(file, command) {
    const fd = fs.openSync(path.join(work, file), "r");
    try { command(fd); } finally { fs.closeSync(fd); }
  }
  return {
    start() {
      run("initdb", ["-D", data, "--no-sync", "--auth-local=trust", "--auth-host=reject", "-U", env.PGUSER]);
      const options = [
        "-c listen_addresses=", "-k " + work, "-p " + env.PGPORT, "-c unix_socket_permissions=0700",
        "-c shared_buffers=16MB", "-c max_connections=12", "-c jit=off",
        "-c statement_timeout=90s", "-c temp_file_limit=256MB", "-c log_min_error_statement=panic"
      ].join(" ");
      run("pg_ctl", ["-D", data, "-w", "-t", "30", "-l", path.join(work, "postgres.log"), "-o", options, "start"]);
      const where = run("psql", [...client, "-d", "postgres", "-c",
        "select current_setting('data_directory') where current_setting('listen_addresses') = '' and inet_server_addr() is null"]);
      check(where === data);
      run("createuser", ["--no-superuser", "--no-createdb", "--no-createrole", "verify_only"]);
      run("createdb", ["--owner=verify_only", "restore_probe"]);
    },
    restore() {
      fromFile("database.dump", fd => run("pg_restore", [
        "-w", "--exit-on-error", "--no-owner", "--no-acl", "-U", "verify_only", "-d", "restore_probe"
      ], fd, 180000));
      // Both files belong to one snapshot. Disallow psql commands (including
      // reconnection or shell escapes) in the generated SQL.
      const restrict = crypto.randomBytes(24).toString("hex");
      fromFile("sanitized-state.sql", fd => run("psql", [...app, "-c", "\\restrict " + restrict, "-f", "-"], fd, 120000));
    },
    verify() {
      const valid = run("psql", [...app, "-c", `
        select exists (select from indus_users)
          and not exists (select from indus_sessions)
          and (select count(*)=3 from indus_meta where key in ('application','storage_version','storage_revision'))
          and not exists (select from indus_task_assignments a left join indus_tasks t on t.id=a.task_id where t.id is null)
          and not exists (
            select from indus_tasks t cross join lateral jsonb_array_elements(coalesce(t.data->'photos','[]'::jsonb)) p
            where p->>'attachmentId' <> '' and not exists (
              select from indus_attachments a where a.id = p->>'attachmentId'
            )
          )`]);
      check(valid === "t");
      const rows = run("psql", [...app, "-c", `
        select row_to_json(a) from (select id, storage_key, thumbnail_key, byte_size from indus_attachments) a`]);
      return rows ? rows.split("\n").map(line => JSON.parse(line)) : [];
    },
    stop() {
      if (fs.existsSync(path.join(data, "postmaster.pid"))) {
        run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "-t", "30", "stop"]);
      }
    }
  };
}

async function verifyRecovery(archive) {
  let stage = "okolje";
  try {
    check(process.platform === "linux" && process.getuid() !== 0);
    const work = await fs.promises.mkdtemp("/var/tmp/indus-ure-verify-");
    const pg = postgres(work);
    try {
      stage = "arhiv in manifest";
      const index = await readArchive(archive, work);
      stage = "izolirani PostgreSQL";
      pg.start();
      stage = "uvoz baze in stanja";
      pg.restore();
      stage = "povezave in priloge";
      return verifyAttachments(index, pg.verify());
    } finally {
      try {
        pg.stop();
        await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        stage = "zapiranje preizkusnega okolja";
        throw new Error();
      }
    }
  } catch {
    // No database or tar errors, filenames, SQL or values in logs/alerts.
    throw new Error(`Preizkus obnovitve ni uspel: ${stage}.`);
  }
}

if (require.main === module) {
  verifyRecovery(process.argv[2]).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { verifyRecovery, readArchive, verifyAttachments };
