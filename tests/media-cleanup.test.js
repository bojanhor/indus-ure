"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const { referencedMediaIds, mediaCandidates, cleanupMedia } = require("../scripts/media-cleanup");
test("references include trash, history, pending upload keys and attachment paths", () => {
  const ids = ["a", "b", "c", "d"].map(c => c.repeat(64));
  const found = referencedMediaIds({ trash: { photos: [{ attachmentId: ids[0] }] }, undo: { before: { thumbnailKey: `thumbnails/${ids[1]}.jpg` } }, pending: { [ids[2]]: {} }, oldUrl: `/api/attachments/${ids[3]}` });
  assert.deepEqual([...found].sort(), ids);
});
test("collector only chooses old unreferenced managed files inside objects/thumbnails", async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "indus-gc-")));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const now = Date.now(), old = new Date(now - 2 * 86400000), kept = "a".repeat(64), orphan = "b".repeat(64), recent = "c".repeat(64);
  for (const folder of ["objects", "thumbnails", ".uploads"]) {
    await fs.mkdir(path.join(dir, folder));
    for (const name of [`${kept}.jpg`, `${orphan}.jpg`, `${recent}.jpg`, "unknown.jpg"]) {
      const file = path.join(dir, folder, name); await fs.writeFile(file, "data");
      if (!name.startsWith(recent)) await fs.utimes(file, old, old);
    }
  }
  const candidates = await mediaCandidates(dir, new Set([kept]), now);
  assert.equal(candidates.length, 2);
  assert.ok(candidates.every(f => path.basename(f.file) === `${orphan}.jpg`));
  await assert.rejects(cleanupMedia({}, dir), /preverjeno recovery/);
  const calls = [];
  const client = { query: async (sql, args) => {
    calls.push([sql, args]);
    if (sql.includes("pg_try_advisory")) return { rows: [{ locked: true }] };
    if (sql.includes("storage_revision")) return { rows: [{ data: { revision: 1 } }], rowCount: 1 };
    if (sql.includes("select")) return { rows: [{ data: { attachmentId: kept } }] };
    return { rows: [] };
  } };
  const proof = { status: "success", createdAt: new Date(now).toISOString(), verified: { localArchive: true, driveMd5: true, freshDriveRead: true, readableCsv: true } };
  assert.equal((await cleanupMedia(client, dir, { dryRun: true, now })).candidates, 2);
  await assert.rejects(cleanupMedia(client, dir, { proof: { ...proof, mediaIntegrity: { status: "warning" } }, now }), /preverjeno/);
  assert.equal((await cleanupMedia(client, dir, { proof, now })).removed, 2);
  assert.equal((await mediaCandidates(dir, new Set([kept]), now)).length, 0);
  assert.ok(calls.some(([sql]) => sql.includes("for update")));
  assert.equal(await fs.readFile(path.join(dir, ".uploads", `${orphan}.jpg`), "utf8"), "data");
});
test("busy upload or backup defers GC and releases only acquired locks", async () => {
  const calls = [];
  const client = { query: async (sql, args) => { calls.push([sql, args]); return { rows: [{ locked: args[0] === "indus-ure-recovery-backup" }] }; } };
  assert.equal((await cleanupMedia(client, "/unused", { dryRun: true })).skipped, true);
  assert.equal(calls.filter(([sql]) => sql.includes("unlock")).length, 1);
  assert.equal(calls.some(([sql]) => sql === "begin"), false);
});
test("per-table GC keeps exactly the references of the combined scan, including editable originals", async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "indus-gc-union-")));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const now = Date.now(), old = new Date(now - 2 * 86400000);
  const ids = [..."0123456789ab"].map(c => c.repeat(64));
  const tables = {
    indus_meta: [{ data: { settings: { pendingAttachments: { [ids[0]]: [] } }, undoJournal: [{ before: ids[1] }] } }],
    indus_tasks: [{ data: { photos: [{ attachmentId: ids[2], imageEdit: { source: { attachmentId: ids[3] } } }] } }],
    indus_task_assignments: [{ data: { revisionHistory: [{ snapshot: { attachmentId: ids[4] } }] } }],
    indus_entries: [{ data: { url: "/api/attachments/" + ids[5] } }],
    indus_debts: [{ data: { photos: [{ attachmentId: ids[6] }] } }],
    indus_payrolls: [{ data: { old: ids[7] } }],
    indus_client_bills: [{ data: { old: ids[8] } }],
    indus_attachments: [{ storage_key: "objects/" + ids[9] + ".jpg", thumbnail_key: "thumbnails/" + ids[10] + ".jpg" }]
  };
  for (const folder of ["objects", "thumbnails"]) {
    await fs.mkdir(path.join(dir, folder));
    for (const id of ids) {
      const file = path.join(dir, folder, id + ".jpg");
      await fs.writeFile(file, id);
      await fs.utimes(file, old, old);
    }
  }
  const client = { query: async sql => {
    if (sql.includes("pg_try_advisory")) return { rows: [{ locked: true }] };
    if (sql.includes("storage_revision")) return { rows: [{ data: { revision: 1 } }], rowCount: 1 };
    const table = sql.match(/from (indus_\w+)/)?.[1];
    return { rows: table ? tables[table] : [] };
  } };
  const expected = await mediaCandidates(dir, referencedMediaIds(Object.values(tables)), now);
  assert.equal(expected.length, 2);
  const result = await cleanupMedia(client, dir, { dryRun: true, now });
  assert.equal(result.candidates, expected.length);
  assert.equal(result.candidateBytes, expected.reduce((sum, item) => sum + item.size, 0));
});
test("metadata pruning preserves recoverable history, trash, pending and Undo attachments", () => {
  const { createAttachmentTransfer } = require("../outputs/attachment-transfer");
  const ids = ["a", "b", "c", "d", "e"].map(c => c.repeat(64));
  const api = createAttachmentTransfer({ pendingAttachmentMap: db => db.pending,
    undoProtectedAttachmentIds: () => [ids[3]], validTodoAttachmentId: id => /^[a-f0-9]{64}$/.test(id), moduleValues: {} });
  const db = { todos: [{ trashedAt: '2026-10-24', photos: [{ attachmentId: ids[0] }], revisionHistory: [{ snapshot: { photos: [{ attachmentId: ids[1] }] } }] }],
    pending: { [ids[2]]: {} }, attachments: Object.fromEntries(ids.map(id => [id, { storageKey: `objects/${id}.jpg` }])) };
  assert.equal(api.pruneUnusedTodoAttachments(db), true);
  assert.deepEqual(Object.keys(db.attachments), ids.slice(0, 4));
});
