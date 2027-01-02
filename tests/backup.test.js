"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const test = require("node:test");
const { dumpConsistentDatabase, upsertReadableCsv, mediaManifest, checkMediaIntegrity, verifyLocalArchive, restoreGuide } = require("../scripts/backup-indus-ure");
const { renderReadableCsv, durationMinutes, STATUS_LABELS } = require("../scripts/backup-readable-csv");
const { finished } = require("node:stream/promises");
const { sendBrowserBackup, extractBrowserRestoreZip, installRestoredMedia } = require("../outputs/server");
const { runBackupRetention, backupCleanupIssue } = require("../outputs/backup-status");

function verifiedBackup() {
  return { status: "success", recoveryFile: "verified.tar.gz", bytes: 123, sha256: "original-sha",
    verified: { localArchive: true, driveSize: true, driveMd5: true, freshDriveRead: true, restoreInstructions: true } };
}

test("successful cleanup records both outcomes without a warning", async () => {
  const result = verifiedBackup(), steps = [];
  await runBackupRetention(result, {
    drive: async () => { steps.push("drive"); return { removed: ["old"], freedBytes: 12 }; },
    local: async () => { steps.push("local"); return { removed: [], freedBytes: 0 }; }
  });
  assert.deepEqual(steps, ["drive", "local"]);
  assert.equal(result.status, "success");
  assert.equal(result.cleanupStatus, "success");
  assert.equal(result.driveRetention.status, "success");
  assert.equal(result.localRetention.status, "success");
  assert.equal(backupCleanupIssue(result), null);
});

test("Drive cleanup failure preserves backup proof and partial progress, skips local deletion and warns separately", async () => {
  const result = verifiedBackup(), proof = structuredClone(result);
  const error = Object.assign(new Error("Drive unavailable"), { driveRetention: { removed: ["old"], freedBytes: 12 } });
  await runBackupRetention(result, {
    drive: async () => { throw error; },
    local: async () => assert.fail("Local deletion must not run")
  });
  for (const key of Object.keys(proof)) assert.deepEqual(result[key], proof[key]);
  assert.equal(result.cleanupStatus, "warning");
  assert.equal(result.driveRetention.status, "failed");
  assert.deepEqual(result.driveRetention.removed, ["old"]);
  assert.equal(result.driveRetention.freedBytes, 12);
  assert.equal(result.localRetention.status, "skipped");
  const issue = backupCleanupIssue(result);
  assert.equal(issue.code, "backup-cleanup-failed");
  assert.equal(issue.severity, "warning");
  assert.match(issue.title, /Kopija je uspela/);
  assert.match(issue.message, /Drive unavailable/);
  await runBackupRetention(result, { drive: async () => ({ removed: [] }), local: async () => ({ removed: [] }) });
  assert.equal(result.cleanupStatus, "success");
  assert.equal(result.localRetention.status, "success");
  assert.equal(backupCleanupIssue(result), null);
});

test("local cleanup failure preserves the successful off-site copy and cleanup result", async () => {
  const result = verifiedBackup();
  await runBackupRetention(result, {
    drive: async () => ({ removed: ["old"], freedBytes: 12 }),
    local: async () => { throw new Error("local lock"); }
  });
  assert.equal(result.status, "success");
  assert.equal(result.driveRetention.status, "success");
  assert.equal(result.localRetention.status, "failed");
  assert.match(backupCleanupIssue(result).message, /Lokalno: local lock/);
});

test("unverified or failed backups never run cleanup or masquerade as cleanup warnings", async () => {
  for (const result of [{ status: "failed" }, { ...verifiedBackup(), verified: { driveSize: true } }]) {
    await assert.rejects(runBackupRetention(result, {
      drive: async () => assert.fail("No cleanup before verification"),
      local: async () => assert.fail("No cleanup before verification")
    }), /uspešno preverjeno/);
  }
  assert.equal(backupCleanupIssue({ status: "failed", cleanupStatus: "warning" }), null);
  assert.equal(backupCleanupIssue({ status: "success" }), null); // legacy records
});

test("recovery media checks staged originals against SQL sizes and SHA-256 but thumbnails only against presence", async t => {
  const root = fs.mkdtempSync(path.join(require("os").tmpdir(), "indus-media-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = Buffer.from([1, 2, 3, 4]);
  const id = require("node:crypto").createHash("sha256").update(data).digest("hex");
  const index = [
    { id, storage_key: "objects/photo", thumbnail_key: "thumb", byte_size: "4" },
    { id: "legacy", storage_key: "pdf", thumbnail_key: "", byte_size: "2" }
  ];
  fs.mkdirSync(path.join(root, "objects"));
  fs.writeFileSync(path.join(root, "objects", "photo"), data);
  fs.writeFileSync(path.join(root, "thumb"), "thumbnail");
  fs.writeFileSync(path.join(root, "pdf"), "ok");
  fs.writeFileSync(path.join(root, "concurrent-upload"), "extra");
  const mediaIntegrity = checkMediaIntegrity(index, await mediaManifest(root));
  assert.equal(mediaIntegrity.status, "ok");
  assert.equal(mediaIntegrity.expectedAttachments, 2);
  assert.equal(mediaIntegrity.expectedThumbnails, 1);
  assert.equal(mediaIntegrity.checkedOriginalHashes, 1);
  assert.equal(mediaIntegrity.checkedOriginalSizes, 2);
  const steps = [];
  const result = await runBackupRetention({ ...verifiedBackup(), mediaIntegrity }, {
    drive: async () => steps.push("drive"), local: async () => steps.push("local"), media: async () => steps.push("media")
  });
  assert.deepEqual(steps, ["drive", "local", "media"]);
  assert.equal(backupCleanupIssue(result), null);
  fs.writeFileSync(path.join(root, "objects", "photo"), "oops");
  const changed = checkMediaIntegrity(index, await mediaManifest(root));
  assert.equal(changed.status, "warning");
  assert.equal(changed.hashMismatches, 1);
  assert.equal(changed.sizeMismatches, 0);
  assert.equal(changed.affectedAttachments, 1);
});

test("missing and damaged files produce an aggregate warning, preserve proof and rotation but skip physical media cleanup", async () => {
  const mediaIntegrity = checkMediaIntegrity([
    { id: "a".repeat(64), storage_key: "private-photo", thumbnail_key: "private-thumb", byte_size: "4" },
    { id: "b".repeat(64), storage_key: "empty", thumbnail_key: "empty-thumb", byte_size: "4" },
    { id: "legacy", storage_key: "unknown", byte_size: "0" },
    { id: "legacy2", storage_key: "ok", byte_size: "2" }
  ], [
    { path: "empty", bytes: 0, sha256: "c".repeat(64) }, { path: "empty-thumb", bytes: 0 },
    { path: "unknown", bytes: 1 }, { path: "ok", bytes: 2 }
  ]);
  assert.deepEqual(mediaIntegrity, {
    status: "warning", expectedAttachments: 4, expectedThumbnails: 2, affectedAttachments: 3,
    missingOriginals: 1, missingThumbnails: 1, emptyOriginals: 1, emptyThumbnails: 1,
    checkedOriginalSizes: 2, checkedOriginalHashes: 1, sizeMismatches: 1, hashMismatches: 1,
    unverifiableOriginals: 1
  });
  for (const failDrive of [false, true]) {
    const proof = verifiedBackup(), steps = [];
    const result = await runBackupRetention({ ...structuredClone(proof), mediaIntegrity }, {
      drive: async () => { steps.push("drive"); if (failDrive) throw new Error("Drive unavailable"); },
      local: async () => steps.push("local"), media: async () => steps.push("media")
    });
    for (const key of Object.keys(proof)) assert.deepEqual(result[key], proof[key]);
    assert.deepEqual(steps, failDrive ? ["drive"] : ["drive", "local"]);
    assert.equal(result.cleanupStatus, "warning");
    assert.equal(result.driveRetention.status, failDrive ? "failed" : "success");
    assert.equal(result.localRetention.status, failDrive ? "skipped" : "success");
    assert.equal(result.mediaCleanup.status, "skipped");
    assert.equal(result.mediaCleanup.removed, 0);
    const issue = backupCleanupIssue(result);
    assert.equal(issue.code, failDrive ? "backup-media-and-cleanup-warning" : "backup-media-integrity-warning");
    assert.equal(issue.severity, "warning");
    assert.match(issue.message, /3 od 4 zapisov/);
    assert.match(issue.message, /Manjkajoči izvirniki: 1, predogledi: 1/);
    assert.match(issue.message, /Čiščenje prilog je preskočeno.*MEDIA_DIR/);
    if (failDrive) assert.match(issue.message, /Drive unavailable/);
    assert.doesNotMatch(JSON.stringify({ result, issue }), /private|legacy|[abc]{64}/);
  }
});

test("archive verification streams past 16 MiB, checks the last line and still rejects a late tar failure", async () => {
  const { Readable } = require("node:stream");
  const { EventEmitter } = require("node:events");
  const first = "database.dump\r\nsanitized-state.sql\ndogodki.csv\nvpisi-ur.csv\nmedia/\napplication/package.json\nRESTORE-INDUS-URE.txt\n";
  function fakeTar(chunks, code = 0) {
    return (command, args) => {
      assert.equal(command, "tar");
      assert.deepEqual(args, ["-tzf", "archive.tar.gz"]);
      const child = new EventEmitter();
      child.stdout = Readable.from(chunks);
      child.stderr = Readable.from(code ? ["corrupt trailer"] : []);
      child.stdout.once("end", () => child.emit("close", code));
      return child;
    };
  }
  function* largeListing() {
    yield first;
    const chunk = ("media/objects/" + "a".repeat(64) + ".jpg\n").repeat(1024);
    for (let i = 0; i < 210; i++) yield chunk;
    yield "manif";
    yield "est.json";
  }
  await verifyLocalArchive("archive.tar.gz", fakeTar(largeListing()));
  await assert.rejects(verifyLocalArchive("archive.tar.gz", fakeTar([first, "manifest.json.bak"])), /nima: manifest\.json/);
  await assert.rejects(verifyLocalArchive("archive.tar.gz", fakeTar([first, "manifest.json\n"], 2)), /tar 2.*corrupt trailer/);
});

test("browser ZIP round-trips metadata and nested media through the actual exporter and importer", async t => {
  const root = fs.mkdtempSync(path.join(require("os").tmpdir(), "indus-browser-zip-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const media = path.join(root, "media"), stage = path.join(root, "restore"), file = path.join(root, "backup.zip");
  const storageKey = "objects/ab/file.bin";
  const data = Buffer.from([0, 13, 10, 255]);
  fs.mkdirSync(path.dirname(path.join(media, storageKey)), { recursive: true });
  fs.writeFileSync(path.join(media, storageKey), data);
  const response = fs.createWriteStream(file);
  response.writeHead = (status, headers) => {
    assert.equal(status, 200);
    assert.equal(headers["Content-Type"], "application/zip");
  };
  const db = { attachments: { a: { storageKey } }, todos: [{ title: "Črpalka" }] };
  await Promise.all([finished(response), sendBrowserBackup(response, db, media)]);
  const { snapshot } = await extractBrowserRestoreZip(file, stage);
  assert.deepEqual(snapshot.todos, db.todos);
  assert.deepEqual(snapshot.attachments, db.attachments);
  assert.deepEqual(fs.readFileSync(path.join(stage, "media", storageKey)), data);
});

test("browser restore retains live media and rejects conflicting immutable content", async () => {
  const root = fs.mkdtempSync(path.join(require("os").tmpdir(), "indus-restore-test-"));
  try {
    const stage = path.join(root, "stage"), live = path.join(root, "live");
    fs.mkdirSync(stage); fs.mkdirSync(live);
    fs.writeFileSync(path.join(stage, "restored.bin"), "restored");
    fs.writeFileSync(path.join(live, "concurrent.bin"), "concurrent");
    const db = { attachments: { a: { storageKey: "restored.bin" } } };
    await installRestoredMedia(db, stage, live);
    await installRestoredMedia(db, stage, live);
    assert.equal(fs.readFileSync(path.join(live, "concurrent.bin"), "utf8"), "concurrent");
    fs.unlinkSync(path.join(stage, "restored.bin"));
    fs.writeFileSync(path.join(stage, "restored.bin"), "conflicting");
    await assert.rejects(installRestoredMedia(db, stage, live), /drugačno vsebino/);
    assert.equal(fs.readFileSync(path.join(live, "restored.bin"), "utf8"), "restored");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("recovery dump, sanitized rows, CSV and attachment index share one exported PostgreSQL snapshot", async () => {
  const steps = [];
  const indexSql = "select id, storage_key, thumbnail_key, byte_size from indus_attachments";
  const rows = [{ id: "qa", storage_key: "objects/qa", thumbnail_key: "thumb/qa", byte_size: "4" }];
  const client = { query: async sql => { steps.push(sql); return { rows: sql === indexSql ? rows : [{ snapshot: "qa-snapshot" }] }; }, release: () => steps.push("release") };
  const result = await dumpConsistentDatabase({ connect: async () => client }, "work", "dump", "state", {
    dump: async (work, dest, snapshot) => { assert.equal(snapshot, "qa-snapshot"); steps.push("dump"); },
    writeState: async connection => { assert.equal(connection, client); steps.push("state"); },
    writeCsv: async connection => { assert.equal(connection, client); steps.push("csv"); return []; }
  });
  assert.deepEqual(result, { readableCsv: [], mediaIndex: rows });
  assert.deepEqual(steps, ["begin isolation level repeatable read read only", "select pg_export_snapshot() as snapshot", "dump", "state", "csv", indexSql, "commit", "release"]);
});

test("a failed recovery dump releases its transaction without publishing metadata", async () => {
  const steps = [];
  const client = { query: async sql => { steps.push(sql); return { rows: [{ snapshot: "qa" }] }; }, release: () => steps.push("release") };
  await assert.rejects(dumpConsistentDatabase({ connect: async () => client }, "work", "dump", "state", {
    dump: async () => { throw new Error("failed dump"); }, writeState: async () => { throw new Error("must not run"); }
  }), /failed dump/);
  assert.deepEqual(steps.slice(-2), ["rollback", "release"]);
});

test("offline retries keep one verified rescue; publication leaves regular and unknown files intact", {
  skip: process.platform === "win32" && "Unix permissions"
}, async t => {
  const { storeLocalFallback, publishLocal } = require("../scripts/backup-indus-ure");
  const io = require("node:fs/promises");
  const dir = await io.mkdtemp(path.join(require("node:os").tmpdir(), "ure-outage-"));
  t.after(() => io.rm(dir, { recursive: true, force: true }));
  const work = await io.mkdtemp(path.join(dir, ".working-"));
  const file = path.join(work, "test.tar.gz");
  const existing = path.join(dir, "keep.dump");
  await io.writeFile(existing, "original");
  const bad = path.join(dir, "indus-ure-local-only-" + "0".repeat(64) + ".tar.gz");
  await io.writeFile(bad, "bad", { mode: 0o600 });
  const hash = data => require("node:crypto").createHash("sha256").update(data).digest("hex");
  await io.writeFile(file, "first", { mode: 0o600 });
  const first = await storeLocalFallback(dir, file, hash("first"));
  await io.unlink(file);
  assert.equal(await io.readFile(first, "utf8"), "first");
  await io.writeFile(file, "second", { mode: 0o600 });
  const second = await storeLocalFallback(dir, file, hash("second"));
  await assert.rejects(io.stat(first), { code: "ENOENT" });
  await assert.rejects(publishLocal(dir, file, file + ".sha256", second));
  assert.equal(await io.readFile(second, "utf8"), "second");
  await io.writeFile(file + ".sha256", hash("second"), { mode: 0o600 });
  await publishLocal(dir, file, file + ".sha256", second);
  await assert.rejects(io.stat(second), { code: "ENOENT" });
  assert.equal(await io.readFile(path.join(dir, "test.tar.gz"), "utf8"), "second");
  assert.equal(await io.readFile(existing, "utf8"), "original");
  assert.equal(await io.readFile(bad, "utf8"), "bad");
});

test("backup entry points restrict permissions before creating files", () => {
  const file = name => fs.readFileSync(path.join(__dirname, "..", name), "utf8");
  assert.match(file("deploy/indus-ure-backup.service"), /^UMask=0077\s*$/m);
  assert.match(file("deploy/indus-ure-backup"), /umask 077\s+exec \/usr\/bin\/node/);
  assert.match(file("scripts/backup-indus-ure.js"), /process\.umask\(0o077\);\s+if \(process\.argv\.length === 2\) main/);
  const manual = file("deploy/indus-ure-local-dump");
  assert.match(manual, /umask 077[^]*mktemp -d[^]*pg_dump[^]*database\.dump\.partial/);
  assert.match(manual, /sha256sum --check --status/);
  const qa = file("scripts/server/run-indus-ure-postgres-qa");
  for (const line of qa.split("\n").filter(line => line.includes("pg_dump "))) {
    assert.match(line, /^\(umask 077; /);
  }
  const attachments = file("scripts/restore-attachments-from-recovery.js");
  assert.doesNotMatch(attachments, /0o644|0o755/);
  assert.match(attachments, /input: dump/);
});

test("recovery reads private dump and state via stdin with the application role", () => {
  assert.match(restoreGuide(), /mediaIntegrity.*warning.*indus_attachments/);
  const source = restoreGuide();
  assert.match(source, /umask 077\s+mkdir -m 0700 restore/);
  assert.match(source, /chmod 0600 restore\/database\.dump restore\/sanitized-state\.sql/);
  assert.doesNotMatch(source, /chmod 0644 restore/);
  assert.match(source, /pg_restore --exit-on-error --no-owner --no-acl --role=indus_ure -d indus_ure < restore\/database\.dump/);
  assert.match(source, /psql -X -v ON_ERROR_STOP=1 -d indus_ure < restore\/sanitized-state\.sql/);
  assert.match(source, /apt-get install -y libvips-tools libheif-examples/);
  const deployGuide = fs.readFileSync(path.join(__dirname, "..", "DEPLOY-UBUNTU.md"), "utf8");
  assert.match(deployGuide, /libvips-tools libheif-examples/);
});

function parseCsv(content) {
  assert.ok(content.startsWith("\uFEFF"));
  const rows = []; let row = [], field = "", quoted = false;
  for (let i = 1; i < content.length; i++) {
    const c = content[i];
    if (c === '"') {
      if (quoted && content[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && c === ";") { row.push(field); field = ""; }
    else if (!quoted && c === "\r" && content[i + 1] === "\n") { row.push(field); rows.push(row); row = []; field = ""; i++; }
    else field += c;
  }
  assert.equal(quoted, false); assert.equal(field, ""); assert.deepEqual(row, []);
  const [headers, ...records] = rows;
  for (const record of records) assert.equal(record.length, headers.length);
  return records.map(record => Object.fromEntries(headers.map((h, i) => [h, record[i]])));
}
const csvMetadata = { backupId: "backup-test", createdAt: "2026-10-19T03:00:00Z" };
function readableFixture() {
  return {
    users: [{ id: "bojan", name: "Bojan", google: { tokens: "SECRET" } }, { id: "ibro", name: "Ibro", passwordHash: "SECRET" }],
    clients: [{ clientId: "c", name: "Podjetje Ščž", email: "SECRET" }],
    tasks: [
      { id: "plan", title: 'Omarica; "Ščž"', notes: "Prva vrstica\nDruga vrstica", material: "6 kontaktorjev", date: "2026-10-14", clientId: "c", client: "Stranka", status: "open", calendarOnly: true, start: "08:00", end: "09:00", revisionHistory: ["SECRET"] },
      { id: "hour", status: "execution", date: "2026-10-14", start: "16:15", end: "18:15", clientBillableMinutes: 0, clientKm: 2.5 },
      { id: "trash", status: "open", trashedAt: "2026-10-18T10:00:00Z", title: "=HYPERLINK(1)" }
    ],
    assignments: [
      { id: "p1", taskId: "plan", syncUser: "bojan" }, { id: "p2", taskId: "plan", syncUser: "ibro", archivedAt: "old" },
      { id: "h1", taskId: "hour", syncUser: "ibro", billingKm: 0, archivedAt: "old", archivedPayrollId: "pay", archivedClientBillId: "bill" }
    ],
    entries: [{ id: "legacy", syncUser: "ibro", status: "billed", work: "Star koledarski vnos", sourceTodoId: "plan" }]
  };
}
test("CSV preserves all events, groups co-workers, distinguishes archive/trash and excludes secrets", () => {
  const files = renderReadableCsv(readableFixture(), csvMetadata);
  assert.deepEqual(files.map(f => [f.name, f.rows]), [["dogodki.csv", 4], ["vpisi-ur.csv", 1]]);
  assert.ok(files.every(f => !f.content.includes("SECRET")));
  const events = parseCsv(files[0].content), plan = events.find(r => r["ID dogodka"] === "plan");
  assert.equal(plan.Naslov, 'Omarica; "Ščž"'); assert.equal(plan["Opis del"], "Prva vrstica\nDruga vrstica");
  assert.equal(plan.Izvajalci, "Bojan | Ibro"); assert.equal(plan["Stanje zapisa"], "Delno arhivirano");
  assert.equal(plan["Ura od"], ""); assert.equal(plan["Cel dan"], "Da");
  assert.equal(plan["Naziv stranke v imeniku"], "Podjetje Ščž");
  assert.equal(events.find(r => r["ID dogodka"] === "trash")["Stanje zapisa"], "Koš");
  assert.equal(events.find(r => r["ID dogodka"] === "legacy")["Vrsta zapisa"], "Stari koledarski vnos");
  const [hour] = parseCsv(files[1].content);
  assert.equal(hour["Vpisane ure"], "2"); assert.equal(hour["Ure za stranko (dogodek, enkrat)"], "0");
  assert.equal(hour["Km delavca (vpisano)"], "0"); assert.equal(hour["Km stranke (vpisano)"], "2,5");
  assert.equal(hour["Urna postavka (vpisana)"], ""); assert.equal(hour["Stanje zapisa"], "Arhiv");
  assert.equal(hour["ID obračuna delavca"], "pay"); assert.equal(hour["ID obračuna stranke"], "bill");
  assert.equal(hour["ID varnostne kopije"], csvMetadata.backupId);
});
test("CSV never executes formula-like text, including leading whitespace and multiline fields", () => {
  for (const title of ["=1+1", "+cmd", "-cmd", "@SUM(1)", " \t=1", "\rmalicious", "\nmalicious", "\t1"]) {
    const fixture = readableFixture(); fixture.tasks[0].title = title;
    const record = parseCsv(renderReadableCsv(fixture, csvMetadata)[0].content).find(r => r["ID dogodka"] === "plan");
    assert.equal(record.Naslov, "'" + title);
  }
});
test("CSV handles missing hours, midnight, warranty and shared client hours without double counting", () => {
  assert.equal(durationMinutes({ start: "23:30", end: "24:00" }), 30);
  for (const data of [{}, { start: "08:00", end: "08:00" }, { start: "25:00", end: "26:00" }]) assert.equal(durationMinutes(data), null);
  const fixture = readableFixture(); const hour = fixture.tasks.find(t => t.id === "hour");
  fixture.assignments.push({ id: "h2", taskId: "hour", syncUser: "bojan" });
  hour.clientBillableMinutes = 90;
  let records = parseCsv(renderReadableCsv(fixture, csvMetadata)[1].content);
  assert.deepEqual(records.map(r => r["Ure za stranko (dogodek, enkrat)"]), ["1,5", ""]);
  hour.clientBillableMinutes = null;
  records = parseCsv(renderReadableCsv(fixture, csvMetadata)[1].content);
  assert.deepEqual(records.map(r => r["Ure za stranko (dogodek, enkrat)"]), ["4", ""]);
  hour.warranty = true;
  assert.equal(parseCsv(renderReadableCsv(fixture, csvMetadata)[1].content)[0]["Ure za stranko (dogodek, enkrat)"], "0");
  hour.status = "meal"; hour.warranty = false; hour.end = "";
  records = parseCsv(renderReadableCsv(fixture, csvMetadata)[1].content);
  assert.equal(records[0]["Vpisane ure"], ""); assert.equal(records[0]["Ure za stranko (dogodek, enkrat)"], "0");
});
test("CSV remains valid when empty and fails closed on orphaned records", () => {
  for (const file of renderReadableCsv({}, csvMetadata)) assert.deepEqual(parseCsv(file.content), []);
  assert.throws(() => renderReadableCsv({ assignments: [{ id: "orphan", taskId: "unknown" }] }, csvMetadata), /nima dogodka/);
  assert.throws(() => renderReadableCsv({ tasks: [{ id: "orphan", status: "execution" }] }, csvMetadata), /nima izvajalca/);
  assert.deepEqual(STATUS_LABELS, Object.fromEntries(Object.entries(require("../outputs/server").TODO_STATUS_DEFINITIONS).map(([key, value]) => [key, value.label])));
});
test("CSV generation failure rolls back the snapshot before any publishing", async () => {
  const steps = [];
  const client = { query: async sql => { steps.push(sql); return { rows: [{ snapshot: "qa" }] }; }, release: () => steps.push("release") };
  await assert.rejects(dumpConsistentDatabase({ connect: async () => client }, "work", "dump", "state", {
    dump: async () => {}, writeState: async () => {}, writeCsv: async () => { throw new Error("CSV failed"); }
  }), /CSV failed/);
  assert.deepEqual(steps.slice(-2), ["rollback", "release"]);
});

async function csvDriveFixture(t) {
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "indus-csv-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "dogodki.csv"), content = renderReadableCsv(readableFixture(), csvMetadata)[0].content;
  fs.writeFileSync(file, content);
  const files = new Map(), calls = [];
  const save = async (op, args) => {
    calls.push(op); let body = "";
    for await (const chunk of args.media.body) body += chunk.toString("utf8");
    assert.equal(body, content);
    const id = args.fileId || "csv-id", old = files.get(id) || {};
    const metadata = { ...old, ...args.requestBody, id, parents: old.parents || args.requestBody.parents,
      ownedByMe: true, trashed: false, size: String(Buffer.byteLength(body)), md5Checksum: require("crypto").createHash("md5").update(body).digest("hex") };
    files.set(id, metadata); return { data: structuredClone(metadata) };
  };
  const drive = { files: {
    list: async () => ({ data: { files: [...files.values()] } }),
    get: async ({ fileId }) => ({ data: structuredClone(files.get(fileId)) }),
    create: args => save("create", args), update: args => save("update", args)
  } };
  return { file, drive, files, calls, metadata: { ...csvMetadata, rows: 4 } };
}
test("latest Drive CSV retains its ID and parent and verifies every upload by size and hash", async t => {
  const f = await csvDriveFixture(t);
  const first = await upsertReadableCsv(f.drive, "folder", f.file, f.metadata);
  const second = await upsertReadableCsv(f.drive, "folder", f.file, { ...f.metadata, backupId: "next" });
  assert.equal(first.id, second.id); assert.deepEqual(f.calls, ["create", "update"]);
  assert.equal(f.files.size, 1); assert.deepEqual(f.files.get(first.id).parents, ["folder"]);
  assert.equal(f.files.get(first.id).appProperties.backupId, "next");
});
test("Drive CSV refuses moved/unowned files and duplicates without overwriting", async t => {
  const f = await csvDriveFixture(t);
  await upsertReadableCsv(f.drive, "folder", f.file, f.metadata);
  const original = structuredClone(f.files.get("csv-id"));
  for (const patch of [{ parents: ["elsewhere"] }, { ownedByMe: false }, { trashed: true }, { mimeType: "text/plain" }, { appProperties: {} }]) {
    f.files.set("csv-id", { ...original, ...patch });
    await assert.rejects(upsertReadableCsv(f.drive, "folder", f.file, f.metadata), /upravljani mapi/);
  }
  f.files.set("csv-id", original); f.files.set("duplicate", { ...original, id: "duplicate" });
  await assert.rejects(upsertReadableCsv(f.drive, "folder", f.file, f.metadata), /Podvojeni/);
  assert.deepEqual(f.calls, ["create"]);
});
test("CSV upload with incorrect content is not reported as verified", async t => {
  const f = await csvDriveFixture(t), get = f.drive.files.get;
  f.drive.files.get = async args => { const response = await get(args); response.data.md5Checksum = "bad"; return response; };
  await assert.rejects(upsertReadableCsv(f.drive, "folder", f.file, f.metadata), /MD5/);
});
