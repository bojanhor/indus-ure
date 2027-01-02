"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { pipeline } = require("node:stream/promises");
const { createGzip } = require("node:zlib");
const tar = require("tar-stream");
const { readArchive, verifyAttachments, verifyRecovery } = require("../scripts/verify-recovery");

const sha = data => crypto.createHash("sha256").update(data).digest("hex");
const photo = "original", thumbnail = "preview";
const row = { id: sha(photo), storage_key: "objects/photo.jpg", thumbnail_key: "thumbnails/photo.jpg", byte_size: photo.length };

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ure-recovery-test-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const work = path.join(root, "private"), archive = path.join(root, "test.tar.gz");
  fs.mkdirSync(work, { mode: 0o700 });
  const pack = tar.pack();
  const writing = pipeline(pack, createGzip(), fs.createWriteStream(archive));
  const manifest = {
    format: "indus-ure-recovery-v2", applicationSecretsIncluded: false,
    mediaIntegrity: { status: "ok", expectedAttachments: 1, expectedThumbnails: 1 },
    mediaFiles: [
      { path: row.storage_key, bytes: photo.length, sha256: row.id },
      { path: row.thumbnail_key, bytes: thumbnail.length, sha256: sha(thumbnail) }
    ]
  };
  if (options.extra) pack.entry(options.extra, "");
  pack.entry({ name: "application/", type: "directory" });
  for (const name of ["database.dump", "sanitized-state.sql", "application/package.json",
    "application/outputs/server.js", "app-config.json", "dogodki.csv", "vpisi-ur.csv", "RESTORE-INDUS-URE.txt"]) {
    if (name !== options.omit) pack.entry({ name }, "test");
  }
  pack.entry({ name: "media/" + row.storage_key }, options.photo ?? photo);
  if (!options.noThumbnail) pack.entry({ name: "media/" + row.thumbnail_key }, thumbnail);
  pack.entry({ name: "manifest.json" }, JSON.stringify(manifest));
  pack.finalize();
  await writing;
  return { root, archive, work };
}

test("recovery stages only fixed files, verifies original and independent thumbnail digest", async t => {
  const { archive, work } = await fixture(t);
  const index = await readArchive(archive, work);
  assert.deepEqual(fs.readdirSync(work).sort(), ["database.dump", "manifest.json", "sanitized-state.sql"]);
  assert.deepEqual(verifyAttachments(index, [row]), { status: "ok", attachments: 1, thumbnails: 1, mediaFiles: 2 });
  for (const patch of [{ id: "0".repeat(64) }, { thumbnail_key: "missing" }, { byte_size: 1 }, { storage_key: "missing" }]) {
    assert.throws(() => verifyAttachments(index, [{ ...row, ...patch }]));
  }
  assert.throws(() => verifyAttachments(index, []));
});

test("recovery rejects incomplete state, altered media, missing thumbnails and truncated gzip", async t => {
  for (const options of [{ omit: "sanitized-state.sql" }, { photo: "ORIGINAL" }, { noThumbnail: true }, { truncated: true }]) {
    const { archive, work } = await fixture(t, options);
    if (options.truncated) fs.truncateSync(archive, fs.statSync(archive).size - 7);
    await assert.rejects(readArchive(archive, work));
  }
});

test("recovery refuses traversal, duplicate files, symlinks and hardlinks", async t => {
  for (const extra of [
    { name: "../outside" }, { name: "/outside" }, { name: "media/../outside" },
    { name: "application/package.json" }, { name: "media/t", type: "symlink", linkname: "../outside" },
    { name: "media/t", type: "link", linkname: "database.dump" }
  ]) {
    const { archive, work, root } = await fixture(t, { extra });
    await assert.rejects(readArchive(archive, work));
    assert.equal(fs.existsSync(path.join(root, "outside")), false);
  }
});

test("verification errors omit sensitive filenames before reaching PostgreSQL", async t => {
  const { archive } = await fixture(t, { extra: { name: "../private-test-value" } });
  await assert.rejects(verifyRecovery(archive), error =>
    /Preizkus obnovitve ni uspel/.test(error.message) && !/private-test-value|test\.tar\.gz/.test(error.message));
});
