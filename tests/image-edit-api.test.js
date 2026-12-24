"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createAttachmentModel } = require("../outputs/attachment-model");
const { pruneUnusedTodoAttachments, clientReportAttachmentSelection } = require("../outputs/server");
const { startIsolatedTestApp, TEST_PASSWORD } = require("./e2e/test-app.cjs");

const model = createAttachmentModel({
  MAX_TODO_IMAGE_DATA_LENGTH: 700000, MAX_TODO_ATTACHMENTS_DATA_LENGTH: 5000000,
  MAX_TODO_THUMBNAIL_DATA_LENGTH: 100000, MAX_TODO_ATTACHMENTS: 200,
  canManageTodo: (user, todo) => user.role === "boss" || todo.syncUser === user.id
});
const sourceData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
const jpeg = (byte = 1) => "data:image/jpeg;base64," + Buffer.from([255, 216, 255, byte, 255, 217]).toString("base64");
const sourceId = model.todoAttachmentContentId(sourceData);
const item = (type, fields) => ({ id: randomUUID(), color: "#cb0011", type, size: 2.5, ...fields });
const example = () => ({
  id: randomUUID(), name: "motor.jpg", data: jpeg(), comment: "Omarica",
  imageEdit: {
    version: 1, source: { data: sourceData }, width: 120, height: 80, turn: 1,
    crop: { x: 5, y: 1, w: 69, h: 115 },
    items: [
      item("text", { x: 1, y: 2, text: "Črpalka žična", rotation: -12, background: true, maxWidth: 50 }),
      item("number", { x: 30, y: 4, number: 2 }),
      ...["arrow", "rect", "circle"].map(type => item(type, { x1: 5, y1: 6, x2: 12, y2: 26 })),
      ...["pen", "marker"].map(type => item(type, { points: [{ x: 1, y: 2.5 }, { x: 2, y: 4 }] }))
    ]
  }
});

test("editing a staged upload retains only its authorized source, including while Undo needs it", () => {
  const grant = { uploadId: randomUUID(), userId: "ibro", expiresAt: Date.now() + 60000 };
  const second = { ...grant, userId: "bojan", uploadId: randomUUID() };
  const db = { settings: { pendingAttachments: { [sourceId]: [grant, second] } },
    attachments: { [sourceId]: { storageKey: "photo.png", mimeType: "image/png" } } };
  const photo = example();
  photo.imageEdit.source = { attachmentId: sourceId, uploadId: grant.uploadId };
  assert.throws(() => model.storeTodoAttachments(db, { photos: [photo] }, { id: "bojan", role: "boss" }),
    { code: "ATTACHMENT_UNAVAILABLE", photoId: photo.id });
  assert.deepEqual(Object.keys(db.attachments), [sourceId]);
  const saved = model.storeTodoAttachments(db, { photos: [photo] }, { id: "ibro" });
  assert.deepEqual(saved.photos[0].imageEdit.source, { attachmentId: sourceId });
  assert.deepEqual(db.settings.pendingAttachments[sourceId], [second]);
  assert.deepEqual(model.storeTodoAttachments(db, saved, {}, { normalizing: true }), saved);
  db.settings.pendingAttachments = {};
  db.todos = [saved];
  pruneUnusedTodoAttachments(db);
  assert.ok(db.attachments[sourceId]);
  db.todos = [];
  db.undoJournal = [{ patch: { imageEditLayers: [saved.photos[0].imageEdit] } }];
  pruneUnusedTodoAttachments(db);
  assert.ok(db.attachments[sourceId]);
  db.undoJournal = [];
  pruneUnusedTodoAttachments(db);
  assert.equal(db.attachments[sourceId], undefined);
});

test("invalid or oversized edits reject the whole batch before registering files", () => {
  for (const change of [
    edit => { edit.version = 2; }, edit => { edit.turn = -1; }, edit => { edit.width = 0; },
    edit => { edit.crop.w = 80; }, edit => { edit.crop.x = 1.1; },
    edit => { edit.source.data = "data:application/pdf;base64,JVBERi0="; },
    edit => { edit.items[0].text = "a".repeat(501); }, edit => { edit.items[0].maxWidth = 0; },
    edit => { edit.items[0].rotation = Infinity; }, edit => { edit.items[0].color = "red"; },
    edit => { edit.items[1].number = 1000; }, edit => { edit.items[1].size = -1; },
    edit => { edit.items[2].x1 = NaN; }, edit => { edit.items[3].type = "unknown"; },
    edit => { edit.items.push(edit.items[0]); }, edit => { edit.items[5].points = Array(20001).fill({ x: 1, y: 1 }); },
    edit => { edit.items = Array(201).fill(edit.items[0]); }
  ]) {
    const db = { attachments: {} }, bad = example();
    change(bad.imageEdit);
    assert.throws(() => model.storeTodoAttachments(db, { photos: [example(), bad] }, { id: "ibro" }),
      { code: "INVALID_IMAGE_EDIT", photoId: bad.id });
    assert.deepEqual(db.attachments, {});
  }
});

async function login(app, userId) {
  const login = await fetch(app.baseUrl + "/api/test-login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId, password: TEST_PASSWORD })
  });
  assert.equal(login.status, 200);
  return { Cookie: login.headers.get("set-cookie").split(";", 1)[0], "X-CSRF-Token": (await login.json()).csrfToken, "Content-Type": "application/json" };
}

test("HTTP: flattened export, original permissions, edit, legacy caption, large drawing Undo, and clear", { timeout: 60000 }, async t => {
  const app = await startIsolatedTestApp();
  t.after(() => app.stop());
  const boss = await login(app, "bojan"), worker = await login(app, "ibro");
  async function api(path, body, headers = boss, status = 200) {
    const response = await fetch(app.baseUrl + path, { method: !body ? "GET" : body.id ? "PUT" : "POST", headers, body: JSON.stringify(body) });
    const json = await response.json();
    assert.equal(response.status, status, json.error);
    return json;
  }
  const photo = example(), title = "Urejanje slike " + randomUUID();
  // Deliberately exceed the ordinary 512 KiB Undo budget.
  photo.imageEdit.items[5].points = Array.from({ length: 17000 }, (_, i) => ({ x: i / 321, y: i / 232 }));
  assert.ok(Buffer.byteLength(JSON.stringify(photo)) > 512 * 1024);
  const body = { title, status: "open", assigneeIds: ["bojan"], photos: [photo] };
  const { todos } = await api("/api/todos", body);
  const saved = todos.find(todo => todo.title === title);
  const path = "/api/todos/" + saved.id;
  const [stored] = saved.photos;
  assert.deepEqual(stored.imageEdit, { ...photo.imageEdit, source: { attachmentId: sourceId } });
  assert.equal(stored.attachmentId, model.todoAttachmentContentId(photo.data));
  assert.equal(stored.data, "");
  const sourceUrl = "/api/attachments/" + sourceId;
  const read = async url => Buffer.from(await (await fetch(app.baseUrl + url, { headers: boss })).arrayBuffer()).toString("base64");
  assert.equal(await read(sourceUrl), sourceData.split(",")[1]);
  assert.equal(await read(stored.url), photo.data.split(",")[1]);
  const denied = await fetch(app.baseUrl + sourceUrl, { headers: worker });
  assert.equal(denied.status, 404);
  const stealing = example();
  stealing.imageEdit.source = { attachmentId: sourceId };
  const failed = await api("/api/todos", { ...body, assigneeIds: ["ibro"], photos: [stealing] }, worker, 400);
  assert.equal(failed.code, "ATTACHMENT_UNAVAILABLE");
  assert.equal(failed.photoId, stealing.id);
  const report = { groups: [{ todos: [saved] }] };
  assert.deepEqual(clientReportAttachmentSelection(report, [stored.attachmentId]).map(f => f.id), [stored.attachmentId]);
  assert.throws(() => clientReportAttachmentSelection(report, [sourceId]));
  const original = (await api(path)).todo;
  assert.deepEqual(original.photos[0].imageEdit, stored.imageEdit);
  const shared = { ...original, assigneeIds: ["bojan", "ibro"] };
  const legacy = { ...stored, comment: "Popravljena opomba" };
  delete legacy.imageEdit;
  await api(path, { ...shared, photos: [legacy] });
  assert.deepEqual((await api(path)).todo.photos[0].imageEdit, stored.imageEdit);
  const permitted = await fetch(app.baseUrl + sourceUrl, { headers: worker });
  assert.equal(permitted.status, 200);
  await permitted.body.cancel();
  const cleared = { ...stored, data: jpeg(2), imageEdit: { ...stored.imageEdit, items: [] } };
  await api(path, { ...shared, photos: [cleared] });
  const after = (await api(path)).todo.photos[0];
  assert.deepEqual(after.imageEdit.items, []);
  assert.deepEqual(after.imageEdit.source, { attachmentId: sourceId });
  assert.equal(await read(after.url), cleared.data.split(",")[1]);
  const { actions } = await api("/api/undo-journal");
  assert.ok(actions[0].canUndo);
  await api("/api/undo-journal/" + actions[0].id, { confirm: true });
  const restored = (await api(path)).todo.photos[0];
  assert.deepEqual(restored.imageEdit, stored.imageEdit);
  const workerCopy = (await api("/api/todos", undefined, worker)).todos.find(todo => todo.title === title);
  assert.deepEqual(workerCopy.photos[0].imageEdit, stored.imageEdit);
  assert.equal(restored.comment, legacy.comment);
  assert.equal(await read(sourceUrl), sourceData.split(",")[1]);
  assert.equal(await read(restored.url), photo.data.split(",")[1]);
});

test("photo forms accept rendered and original images over the old 6 MB limit and reject oversize explicitly", { timeout: 30000 }, async t => {
  const app = await startIsolatedTestApp();
  t.after(() => app.stop());
  const headers = await login(app, "bojan");
  const post = body => fetch(app.baseUrl + "/api/todos", { method: "POST", headers, body });
  const image = value => "data:image/jpeg;base64," +
    Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(460000, value), Buffer.from([255, 217])]).toString("base64");
  const photos = Array.from({ length: 5 }, () => {
    const photo = example();
    photo.data = image(1);
    photo.imageEdit.source.data = image(2);
    return photo;
  });
  const body = JSON.stringify({ title: "Test 6 MB", assigneeIds: ["bojan"], photos });
  assert.ok(Buffer.byteLength(body) > 6000000);
  const response = await post(body);
  const json = await response.json();
  assert.equal(response.status, 200, json.error);
  const saved = json.todos.find(todo => todo.title === "Test 6 MB");
  assert.equal(saved.photos.length, 5);
  assert.equal(saved.photos[0].imageEdit.source.attachmentId, model.todoAttachmentContentId(image(2)));
  assert.ok(JSON.stringify(saved).length < 20000, "no data URLs in the response");
  const oversized = await post(" ".repeat(16 * 1024 ** 2 + 1));
  assert.equal(oversized.status, 413);
  assert.match((await oversized.json()).error, /prevelika/);
});
