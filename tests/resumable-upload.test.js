"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { Readable, PassThrough } = require("node:stream");
const { createResumableUpload } = require("../outputs/resumable-upload");

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ure-resume-"));
  const calls = [];
  const scope = { userId: "ibro", kind: "pdf", transferId: randomUUID() };
  const make = () => createResumableUpload({
    directory, maxBytes: () => 100_000_000,
    finish: async (req, { kind, stream, size }) => {
      const file = Buffer.concat(await stream.toArray());
      assert.equal(file.length, size);
      calls.push({ kind, file: file.toString(), name: req.headers["x-indus-file-name"] });
      return { photo: { id: randomUUID(), uploadId: randomUUID(), name: "račun.pdf" } };
    },
    ...options
  });
  let upload = make();
  t.after(async () => { upload.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const call = (method, child = {}) => upload({ method }, { ...scope, ...child });
  const post = (range, data, { headers, ...child } = {}) => {
    const req = typeof data === "string" ? Readable.from([Buffer.from(data)]) : data;
    req.method = "POST";
    req.headers = {
      "content-range": "bytes " + range, "content-type": "application/pdf",
      "x-indus-file-name": encodeURIComponent("račun.pdf"), ...headers
    };
    return upload(req, { ...scope, ...child });
  };
  return {
    directory, post, calls, scope, call, cleanup: () => upload.cleanup(),
    restart: async () => { upload.close(); upload = make(); await upload.cleanup(); }
  };
}

test("committed parts survive restart; exact replays before and after the final response never duplicate data", async t => {
  const { directory, post, calls, call, restart } = await fixture(t);
  assert.equal((await call("GET")).status, 404);
  assert.deepEqual((await post("0-4/10", "%PDF-")).body, { offset: 5 });
  const part = (await fs.readdir(directory)).find(name => name.endsWith(".bin"));
  await fs.appendFile(path.join(directory, part), "uncommitted");
  await restart();
  assert.deepEqual((await call("GET")).body, { offset: 5 });
  assert.equal((await post("0-4/10", "%BAD-")).status, 409);
  assert.deepEqual((await post("0-4/10", "%PDF-")).body, { offset: 5 });
  const final = await post("5-9/10", "12345");
  assert.equal(final.status, 201);
  assert.ok(final.body.photo.uploadId);
  assert.deepEqual(calls, [{ kind: "pdf", file: "%PDF-12345", name: encodeURIComponent("račun.pdf") }]);
  assert.equal((await fs.readdir(directory)).some(name => name.endsWith(".bin")), false);
  await restart();
  assert.deepEqual((await call("GET")).body, final.body);
  assert.equal((await post("5-9/10", "12346")).status, 409);
  assert.deepEqual((await post("5-9/10", "12345")).body, final.body);
  assert.equal(calls.length, 1);
});

test("same transfer ID has isolated owners, immutable metadata and no gap or overlap", async t => {
  const { post, call, calls } = await fixture(t);
  const other = { userId: "bojan" };
  assert.equal((await post("3-4/5", "ab")).status, 409);
  await post("0-2/5", "123");
  assert.equal((await call("GET", other)).status, 404);
  assert.equal((await call("DELETE", other)).status, 404);
  assert.deepEqual((await post("0-1/4", "AB", other)).body, { offset: 2 });
  for (const [range, data, overrides] of [
    ["3-4/5", "45", { headers: { "x-indus-file-name": "other.pdf" } }],
    ["3-4/5", "45", { kind: "image", headers: { "content-type": "image/png" } }],
    ["3-4/6", "45", {}], ["2-4/5", "345", {}], ["4-4/5", "5", {}]
  ]) {
    const response = await post(range, data, overrides);
    assert.equal(response.status, 409);
    assert.equal(response.body.offset, 3);
  }
  assert.equal((await post("3-4/5", "45")).status, 201);
  assert.equal((await post("2-3/4", "CD", other)).status, 201);
  assert.deepEqual(calls.map(c => c.file), ["12345", "ABCD"]);
});

test("strict ranges and configured limits reject invalid files before committing data", async t => {
  let limit = 10000000;
  const { post, call, directory } = await fixture(t, { maxBytes: () => limit });
  for (const [range, overrides, status] of [
    ["0-3/4", { transferId: "../other" }, 400],
    ["0-3/4", { headers: { "x-indus-file-name": encodeURIComponent("../file.pdf") } }, 400],
    ["0-3/4", { headers: { "content-type": "video/mp4" } }, 415],
    ["0-3/4", { headers: { "content-length": "3" } }, 400],
    ["0-3/3", {}, 400], ["-1-2/4", {}, 400], ["2-1/4", {}, 400],
    ["0-3/9007199254740993", {}, 400], ["0-4194304/8000000", {}, 413]
  ]) assert.equal((await post(range, "1234", overrides)).status, status, range);
  assert.deepEqual(await fs.readdir(directory), []);
  await post("0-2/5", "123");
  limit = 4;
  assert.equal((await post("3-4/5", "45")).status, 413);
  assert.deepEqual((await call("GET")).body, { offset: 3 });
});

test("short, oversized and disconnected chunks leave the last committed offset intact", async t => {
  const { post, call, calls } = await fixture(t);
  await post("0-2/5", "123");
  for (const data of ["4", "456", Readable.from((async function* () {
    yield Buffer.from("4");
    throw new Error("disconnect");
  })())]) {
    assert.equal((await post("3-4/5", data)).status, 400);
    assert.deepEqual((await call("GET")).body, { offset: 3 });
  }
  const stream = new PassThrough();
  const writing = post("3-4/5", stream);
  stream.write("4");
  assert.equal((await post("3-4/5", "xx")).status, 409);
  assert.deepEqual((await call("GET")).body, { offset: 3 });
  stream.end("5");
  assert.equal((await writing).status, 201);
  assert.equal(calls[0].file, "12345");
});

test("transient finish errors roll back the last chunk for retry, invalid content releases its reservation", async t => {
  const seen = [];
  const { post, call, restart } = await fixture(t, {
    finish: async (_, { stream }) => {
      seen.push(Buffer.concat(await stream.toArray()).toString());
      if (seen.length === 1) throw Object.assign(new Error("storage not ready"), { status: 503 });
      if (seen.length === 2) throw Object.assign(new Error("Datoteka ni veljaven PDF."), { status: 400 });
      return { photo: { id: "ok" } };
    }
  });
  await post("0-2/5", "123");
  const failed = await post("3-4/5", "45");
  assert.equal(failed.status, 503);
  assert.equal(failed.body.offset, 3);
  assert.doesNotMatch(failed.body.error, /storage not ready/);
  await restart();
  assert.deepEqual((await call("GET")).body, { offset: 3 });
  assert.equal((await post("3-4/5", "45")).status, 400);
  assert.equal((await call("GET")).status, 404);
  assert.equal((await post("0-4/5", "12345")).status, 201);
  assert.deepEqual(seen, ["12345", "12345", "12345"]);
});

test("partial count and declared byte budgets survive restart, cancellation and inactivity expiry", async t => {
  let now = 100;
  const { directory, post, call, restart, cleanup } = await fixture(t, {
    now: () => now, ttlMs: 100, maxPerUser: 1, maxTotal: 2, maxReservedBytes: 10
  });
  await fs.writeFile(path.join(directory, "unrelated.bin"), "keep");
  await post("0-1/6", "12");
  await restart();
  assert.equal((await post("0-1/4", "ab", { transferId: randomUUID() })).status, 429);
  assert.equal((await post("0-1/5", "ab", { userId: "bojan" })).status, 429);
  await post("0-1/3", "ab", { userId: "bojan" });
  assert.equal((await post("0-0/1", "x", { userId: "other" })).status, 429);
  assert.equal((await call("DELETE", { userId: "bojan" })).status, 200);
  assert.equal((await post("0-0/1", "x", { userId: "other" })).status, 201);
  now = 150;
  await post("2-4/6", "345");
  now = 201;
  await cleanup();
  assert.equal((await call("GET", { userId: "other" })).status, 404);
  assert.deepEqual((await call("GET")).body, { offset: 5 });
  now = 251;
  await restart();
  assert.equal((await call("GET")).status, 404);
  assert.deepEqual(await fs.readdir(directory), ["unrelated.bin"]);
});

test("expired receipts and partials release their quota before the next scheduled cleanup", async t => {
  let now = 100;
  const { post, call, restart } = await fixture(t, {
    now: () => now, ttlMs: 100, maxRecords: 2, maxPerUser: 1, cleanupIntervalMs: 0
  });
  const pending = { transferId: randomUUID() }, other = { transferId: randomUUID() };
  assert.equal((await post("0-2/3", "123")).status, 201);
  assert.equal((await post("0-1/3", "12", pending)).status, 200);
  await restart();
  assert.equal((await post("0-1/3", "12", { ...other, userId: "bojan" })).status, 429);
  now = 201;
  assert.deepEqual((await post("0-1/3", "12", other)).body, { offset: 2 });
  assert.equal((await call("GET")).status, 404);
  assert.equal((await call("GET", pending)).status, 404);
});

test("authenticated API: resume PDF, check owner permissions, preserve caption history and replay receipt", { timeout: 30000 }, async t => {
  const { startIsolatedTestApp, TEST_PASSWORD } = require("./e2e/test-app.cjs");
  const app = await startIsolatedTestApp();
  t.after(() => app.stop());
  const login = async userId => {
    const response = await fetch(app.baseUrl + "/api/test-login", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, password: TEST_PASSWORD })
    });
    assert.equal(response.status, 200);
    return { Cookie: response.headers.get("set-cookie").split(";", 1)[0], "X-CSRF-Token": (await response.json()).csrfToken };
  };
  const worker = await login("ibro"), boss = await login("bojan");
  const transfer = app.baseUrl + "/api/uploads/pdf/" + randomUUID();
  const bytes = Buffer.alloc(4 * 1024 * 1024 + 8, 32);
  bytes.write("%PDF-1.4\n");
  bytes.write("\n%%EOF", bytes.length - 6);
  const split = bytes.length - 8;
  const post = (start, end, headers = worker) => fetch(transfer, {
    method: "POST",
    headers: {
      ...headers, "Content-Type": "application/pdf", "X-Indus-File-Name": encodeURIComponent("načrt.pdf"),
      "Content-Range": "bytes " + start + "-" + (end - 1) + "/" + bytes.length
    },
    body: bytes.subarray(start, end)
  });
  assert.equal((await fetch(transfer)).status, 401);
  assert.equal((await post(0, 3, { Cookie: worker.Cookie })).status, 403);
  const first = await post(0, split);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { offset: split });
  assert.equal((await fetch(transfer, { headers: boss })).status, 404);
  assert.equal((await fetch(transfer, { method: "DELETE", headers: boss })).status, 404);
  assert.deepEqual(await (await fetch(transfer, { headers: worker })).json(), { offset: split });
  const result = await post(split, bytes.length);
  assert.equal(result.status, 201, await result.clone().text());
  const { photo } = await result.json();
  assert.ok(photo.attachmentId && photo.uploadId);
  assert.equal((await fetch(app.baseUrl + photo.url, { headers: boss })).status, 404);
  const save = async (item, comment) => {
    const response = await fetch(app.baseUrl + "/api/todos" + (item.id ? "/" + item.id : ""), {
      method: item.id ? "PUT" : "POST", headers: { ...worker, "Content-Type": "application/json" },
      body: JSON.stringify({ ...item, photos: [{ ...(item.photos?.[0] || photo), comment }] })
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).todos.find(todo => todo.title === item.title);
  };
  const created = await save({ title: "Preizkus prenosa po delih", status: "open", assigneeIds: ["ibro"] }, "Prvi opis");
  const edited = await save(created, "Drugi opis");
  assert.equal(edited.photos[0].comment, "Drugi opis");
  assert.equal(edited.revisionHistory, undefined);
  assert.deepEqual(await (await post(split, bytes.length)).json(), { photo });
  const detail = await fetch(app.baseUrl + "/api/todos/" + edited.id, { headers: boss });
  const { todo } = await detail.json();
  assert.equal(todo.photos.length, 1);
  assert.equal(todo.photos[0].comment, "Drugi opis");
  assert.equal(todo.revisionHistory.at(-1).snapshot.photos[0].comment, "Prvi opis");
  assert.equal(JSON.stringify(todo).includes(photo.uploadId), false);
  assert.equal((await fetch(transfer, { method: "DELETE", headers: worker })).status, 200);
  const saved = await fetch(app.baseUrl + photo.url, { headers: boss });
  assert.equal(saved.status, 200);
  assert.ok(Buffer.from(await saved.arrayBuffer()).equals(bytes));
});
