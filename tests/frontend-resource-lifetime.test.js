"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const readSource = file => fs.readFileSync(path.join(__dirname, "../outputs", file), "utf8");

test("PDF thumbnail workers are released on load failure, render failure and success", async () => {
  const context = vm.createContext({
    atob, console: { warn() {} },
    document: { createElement: () => ({ getContext: () => ({ fillRect() {} }), toDataURL: () => "thumbnail" }) }
  });
  vm.runInContext(readSource("editor/media-codec.js"), context);
  for (const phase of ["load", "render", "success"]) {
    let destroyed = 0;
    const pdfjs = {
      getDocument: () => ({
        destroy: async () => { destroyed++; },
        promise: phase === "load" ? Promise.reject(Error("Invalid PDF")) : Promise.resolve({
          getPage: async () => ({
            getViewport: () => ({ width: 120, height: 100 }),
            render: () => ({ promise: phase === "render" ? Promise.reject(Error("Cannot render")) : Promise.resolve() })
          })
        })
      })
    };
    const codec = context.createMediaCodec({ moduleValues: {
      pdfJsModulePromise: Promise.resolve(pdfjs), appConfig: { editor: { jpegMaxSide: 1280, jpegQuality: 80 } }
    } });
    const result = await codec.createPdfThumbnailSafely("data:application/pdf;base64,YQ==");
    assert.equal(result, phase === "success" ? "thumbnail" : "", phase);
    assert.equal(destroyed, 1, phase);
  }
});

function serviceWorker() {
  const handlers = {}, files = new Map(), origin = "https://ure.example";
  const key = request => typeof request === "string" ? request : request.url.slice(origin.length);
  let fetchResponse;
  const context = vm.createContext({
    URL,
    self: { location: { origin }, addEventListener(event, callback) { handlers[event] = callback; } },
    caches: {
      open: async () => ({ put: async (request, response) => files.set(key(request), await response.text()) }),
      match: async request => files.has(key(request)) ? new Response(files.get(key(request))) : undefined
    },
    fetch: async () => {
      if (!fetchResponse) throw Error("offline");
      return fetchResponse;
    }
  });
  vm.runInContext(readSource("service-worker.js"), context);
  async function get(url, response, mode = "navigate") {
    fetchResponse = response;
    let pending;
    const writes = [];
    handlers.fetch({
      request: { url: origin + url, method: "GET", mode },
      respondWith(task) { pending = task; }, waitUntil(task) { writes.push(task); }
    });
    if (!pending) return undefined;
    const body = await (await pending).text();
    await Promise.all(writes);
    return body;
  }
  return { get, files };
}

test("offline startup keeps the last successful generic HTML shell, not error, quick or unrelated pages", async () => {
  const { get, files } = serviceWorker();
  const html = (text, status = 200) => new Response(text, { status, headers: { "content-type": "text/html; charset=utf-8" } });
  assert.equal(await get("/?group=example", html("app")), "app");
  assert.equal(await get("/?quick=hours", html("hours")), "hours");
  assert.equal(await get("/index.html", html("outage", 503)), "outage");
  assert.equal(await get("/", new Response("not HTML")), "not HTML");
  assert.equal(await get("/unrelated", html("other")), undefined);
  assert.equal(await get("/"), "app");
  assert.deepEqual([...files.entries()], [["/index.html", "app"]]);
});

test("static cache does not grow with arbitrary query parameters and keeps quick manifests distinct", async () => {
  const { get, files } = serviceWorker();
  const paths = ["/assets/indus-icon.svg", "/vendor/pdfjs/build/pdf.min.mjs", "/manifest.webmanifest"];
  for (const file of [...paths, "/manifest.webmanifest?quick=hours", "/manifest.webmanifest?quick=task"]) {
    assert.equal(await get(file, new Response(file), "cors"), file);
    assert.equal(await get(file, null, "cors"), file);
  }
  for (const file of paths) {
    for (let i = 0; i < 10; i++) assert.equal(await get(file + "?v=" + i, null, "cors"), undefined);
  }
  assert.equal(files.size, 5);
});

function offlineFixture(rows) {
  const context = vm.createContext({
    state: { user: { id: "worker" }, token: "cookie" }, navigator: { onLine: true }
  });
  const html = readSource("index.html");
  vm.runInContext(html.slice(html.indexOf("const offlineTodoDbName ="), html.indexOf("async function refreshSessionSecurityContext(")), context);
  const stats = { reads: 0, writes: 0, snapshots: 0, notice: null, retries: 0 };
  context.offlineStoreRequest = async (store, mode, action) => {
    assert.equal(store, "todoOps");
    if (mode === "readonly") stats.reads++; else stats.writes++;
    const request = action({ openCursor: () => ({}) });
    for (const [index, row] of rows.entries()) {
      request.result = {
        value: structuredClone(row), continue() {},
        update(value) { assert.equal(mode, "readwrite"); rows[index] = value; }
      };
      request.onsuccess();
    }
    request.result = null;
    request.onsuccess();
  };
  context.saveOfflineSnapshotSoon = () => stats.snapshots++;
  context.updateOfflineSyncNotice = status => { stats.notice = status; };
  context.scheduleOfflineTodoRetry = () => stats.retries++;
  return { context, stats };
}

test("idle sync checks the queue once without rewriting an unchanged offline snapshot", async () => {
  const { context, stats } = offlineFixture([]);
  assert.equal(await context.flushOfflineTodoQueue(), false);
  assert.equal(stats.reads, 1);
  assert.equal(stats.snapshots, 0);
  assert.equal(stats.notice.items.length, 0);
  assert.equal(stats.retries, 0);
});

test("queue status retains only the current user's notice and retry data, preserving unexpired files", async () => {
  const retryAt = Date.now() + 60000;
  const rows = [
    { userId: "other", todo: { title: "hidden task" } },
    { userId: "worker", conflict: true, lastErrorCode: "todo_not_found", todo: { title: "my task" } },
    { userId: "worker", retryAt, todo: { photos: [{ data: "inline", comment: "caption" }] },
      localFiles: [{ file: "expired", expiresAt: 1 }, { file: "keep", expiresAt: retryAt }] }
  ];
  const { context, stats } = offlineFixture(rows);
  assert.equal(await context.flushOfflineTodoQueue(), false);
  assert.equal(stats.writes, 1);
  assert.equal(stats.snapshots, 0);
  assert.equal(stats.retries, 1);
  const { items } = stats.notice;
  assert.equal(items.length, 2);
  assert.equal(context.offlineConflictReason(items[0]), "Opravilo je bilo medtem odstranjeno.");
  assert.equal(items[1].retryAt, retryAt);
  assert.equal(items[1].hasAttachments, true);
  assert.ok(items.every(item => !("todo" in item) && !("localFiles" in item)));
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[2].localFiles, [{ file: "keep", expiresAt: retryAt }]);
  assert.equal(rows[2].todo.photos[0].comment, "caption");
});

test("private photo data never reaches the snapshot serializer or mutates the original", () => {
  const { context } = offlineFixture([]);
  const photo = { data: { toJSON() { throw Error("unnecessary copy"); } }, imageEdit: { items: [] }, comment: "motor" };
  const todo = { title: "servis", photos: [photo] };
  const copy = context.offlineSnapshotTodo(todo);
  assert.deepEqual(JSON.parse(JSON.stringify(copy)), {
    title: "servis", photos: [{ comment: "motor", offlineUnavailable: true }]
  });
  assert.ok(photo.data && photo.imageEdit);
});
