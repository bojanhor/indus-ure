"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function fixture() {
  const timers = new Map(), fallback = new Map(), records = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    localStorage: {
      setItem: (key, value) => fallback.set(key, value),
      getItem: key => fallback.get(key),
      removeItem: key => fallback.delete(key)
    },
    window: { setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer; } },
    clearTimeout: id => timers.delete(id)
  });
  const file = path.join(__dirname, "../outputs/editor/drafts.js");
  vm.runInContext(fs.readFileSync(file, "utf8"), context, { filename: file });
  const dialog = { open: true }, title = { value: "Omara" };
  const state = {
    user: { id: "worker" }, todoCreationDraftModeAtOpen: "task",
    todoDialogClientContactIds: [],
    todoDialogPhotos: [{ name: "motor.jpg", data: "data:image/jpeg;base64,abc", comment: "Levo" }],
    todoDialogDriveFiles: [{ name: "Načrt", fileId: "plan" }]
  };
  const api = context.createCreationDrafts({
    $: id => id === "todoDialog" ? dialog : id === "todoFormTask" ? title : { value: "", dataset: {} },
    state, selectedTodoFormAssignees: () => [], todoFormSelectedClient: () => null,
    readCalculation: () => 0, todoStatus: () => ({ id: "open" }), renewDraftAttachments() {},
    moduleValues: { offlineTodoCreationDraftPrefix: "draft-", offlineTodoCreationDraftMaxAgeMs: 86400000,
      offlineTodoCreationDraftTimer: 0, timeEntryStatusIds: new Set() },
    async offlineStoreRequest(_name, _mode, operation) {
      // The DOM and user can change before IndexedDB actually opens.
      await Promise.resolve();
      return operation({
        get: key => records.get(key), delete: key => records.delete(key),
        put: record => records.set(record.key, structuredClone(record))
      });
    }
  });
  return { api, dialog, title, state, timers, fallback, records };
}

test("group/absence switch keeps the close snapshot through late clicks, timers and page hide", async () => {
  const { api, dialog, state, timers, fallback, records } = fixture();
  api.scheduleTodoCreationDraftSave();
  const [delayedSave] = timers.values();
  assert.ok(delayedSave);
  dialog.open = false;
  assert.equal(api.isNewTodoCreationDialog(), true, "close binding must still recognize a pending creation");
  const pending = api.persistTodoCreationDraft({ closing: true });
  assert.equal(timers.size, 0);
  state.todoDialogPhotos = [];
  state.todoDialogDriveFiles = [];
  api.scheduleTodoCreationDraftSave();
  assert.equal(timers.size, 0, "delayed form click cannot arm another timer");
  await api.persistTodoCreationDraft(); // visibilitychange
  await api.persistTodoCreationDraft(); // pagehide
  await pending;
  dialog.open = true;
  delayedSave(); // a callback queued before clearTimeout must not read a new form
  await Promise.resolve();
  assert.equal(JSON.parse(fallback.get("draft-worker")).draft.photos[0].comment, "Levo");
  assert.equal(records.get("draft-worker").draft.driveFiles[0].fileId, "plan");
  const restored = await api.loadTodoCreationDraft("task");
  assert.equal(restored.photos[0].data, "data:image/jpeg;base64,abc");
  assert.equal(restored.photos[0].comment, "Levo");
});

test("ordinary open-form persistence works and a late IndexedDB write retains the original owner", async () => {
  const { api, state, records, dialog, title } = fixture();
  const pending = api.persistTodoCreationDraft();
  state.user = { id: "other" };
  await pending;
  assert.equal(records.get("draft-worker").userId, "worker");
  assert.equal(records.has("draft-other"), false);
  state.user = { id: "worker" };
  dialog.open = false;
  title.value = "";
  state.todoDialogPhotos = [];
  state.todoDialogDriveFiles = [];
  await api.persistTodoCreationDraft();
  assert.ok(records.has("draft-worker"), "inactive empty form cannot erase a persisted draft");
  await api.persistTodoCreationDraft({ closing: true });
  assert.equal(records.has("draft-worker"), false, "closing an intentionally emptied form clears it");
});
