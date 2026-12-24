const assert = require("node:assert/strict");
const http = require("node:http");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { normalizeDb, undoArrayPatch } = require("../outputs/server");
const { createUndoService } = require("../outputs/undo-service");
const { startIsolatedTestApp, TEST_PASSWORD } = require("./e2e/test-app.cjs");

test("Undo keeps newer pending uploads and never restores old grants", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const hash = "b".repeat(64);
  const live = { [hash]: [{ uploadId: "new", userId: "worker", expiresAt: Date.now() + 60000 }] };
  const db = {
    settings: { billing: { hourlyRate: 10 }, pendingAttachments: live },
    attachments: { [hash]: { storageKey: "live.pdf" } },
    undoJournal: [{ id, actorId: "boss", patch: { version: 2,
      values: { settings: { billing: { hourlyRate: 20 }, pendingAttachments: { [hash]: { userId: "old" } } } },
      attachments: { changes: [{ id: hash, before: null }] }
    } }]
  };
  const { handleUndoJournal, undoBusinessSnapshot } = createUndoService({
    moduleValues: { UNDO_JOURNAL_SCHEMA_VERSION: 2, UNDO_ARRAY_SNAPSHOT_KEYS: [],
      UNDO_VALUE_SNAPSHOT_KEYS: ["settings"], UNDO_MAX_PATCH_BYTES: 4096, UNDO_JOURNAL_LIMIT: 20 },
    cleanUserId: String, cleanAuditLogText: String, cleanAuditActorName: String,
    requireUser: async () => ({ id: "boss", role: "boss" }), readBody: async () => ({ confirm: true }),
    readRequestDb: async () => db, validTodoAttachmentId: value => value === hash,
    writeDbAsync: async () => {}, reconcileTodoArchives: () => {}, scheduleAuditLog: () => {},
    sendJson: (res, status) => { res.status = status; }
  });
  assert.equal(undoBusinessSnapshot(db).settings.pendingAttachments, undefined);
  const res = {};
  await handleUndoJournal({ method: "POST" }, res, { pathname: "/api/undo-journal/" + id });
  assert.equal(res.status, 200);
  assert.equal(db.settings.billing.hourlyRate, 20);
  assert.deepEqual(db.settings.pendingAttachments, live);
  assert.equal(db.attachments[hash].storageKey, "live.pdf");
});

test("Undo ustvaritve ne sme razpustiti skupine s skritim dogodkom", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const user = { id: "worker", role: "worker" };
  const db = {
    users: { other: { name: "Rok" } },
    taskGroups: [{ id: "g", ownerId: user.id }],
    taskGroupMembers: [{ id: "hidden", groupId: "g" }],
    todos: [{ id: "hidden", syncUser: "other", title: "Zasebno" }]
  };
  const { handleUndoJournal } = createUndoService({
    moduleValues: { UNDO_JOURNAL_SCHEMA_VERSION: 2, UNDO_ARRAY_SNAPSHOT_KEYS: ["taskGroups"],
      UNDO_VALUE_SNAPSHOT_KEYS: [], UNDO_MAX_PATCH_BYTES: 4096, UNDO_JOURNAL_LIMIT: 20 },
    cleanUserId: String, cleanAuditLogText: String, cleanAuditActorName: String,
    requireUser: async () => user, readBody: async () => ({ confirm: true }), readRequestDb: async () => db,
    writeDbAsync: () => assert.fail("Zavrnjeni Undo ne sme pisati"),
    sendJson: (res, status, data) => Object.assign(res, { status, data })
  });
  for (const taskGroups of [{ changes: [{ id: "g", before: null }] }, { replace: [] }]) {
    db.undoJournal = [{ id, actorId: user.id, patch: { version: 2, arrays: { taskGroups } } }];
    const res = {};
    await handleUndoJournal({ method: "POST" }, res, { pathname: "/api/undo-journal/" + id });
    assert.equal(res.status, 403);
    assert.match(res.data.error, /Rok/);
    assert.doesNotMatch(res.data.error, /Zasebno/);
    assert.equal(db.taskGroups.length, 1);
    assert.equal(db.taskGroupMembers.length, 1);
  }
});

function request(port, pathname, { method = "GET", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers }, (res) => {
      let responseBody = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { responseBody += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: responseBody }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function waitForHealth(port) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      if ((await request(port, "/api/health")).status === 200) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Testni strežnik se ni zagnal.");
}

async function testLogin(port, userId, password) {
  const response = await request(port, "/api/test-login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId, password })
  });
  assert.equal(response.status, 200);
  const body = JSON.parse(response.body);
  return {
    cookie: response.headers["set-cookie"]?.[0] || "",
    csrfToken: body.csrfToken
  };
}

test("Delna izplačila: ponovitev je varna tudi po poplačilu ali izbrisu in ne podvoji Undo", { timeout: 30_000 }, async (t) => {
  const app = await startIsolatedTestApp();
  t.after(() => app.stop());
  const port = Number(new URL(app.baseUrl).port);
  const login = async (id) => {
    const session = await testLogin(port, id, TEST_PASSWORD);
    const headers = { Cookie: session.cookie.split(";")[0], "Content-Type": "application/json", "X-CSRF-Token": session.csrfToken };
    return async (url, method = "GET", data) => {
      const response = await request(port, url, { method, headers, body: JSON.stringify(data) });
      return { status: response.status, data: JSON.parse(response.body) };
    };
  };
  const api = await login("bojan");
  const secondSession = await login("bojan");
  const worker = await login("ibro");
  const confirmPayroll = async (date) => {
    const todo = await api("/api/todos", "POST", {
      title: "Test delnega izplačila", client: "Testna stranka", status: "execution",
      date, start: "08:00", end: "10:00", assigneeIds: ["ibro"], billingHourlyRate: 15
    });
    assert.equal(todo.status, 200, todo.data.error);
    const result = await api("/api/payrolls", "POST", { workerId: "ibro", from: date, to: date });
    assert.equal(result.status, 200, result.data.error);
    assert.equal(Object.hasOwn(result.data.payroll, "deletedPaymentIds"), false);
    return result.data.payroll;
  };
  const first = await confirmPayroll("2026-01-02");
  const other = await confirmPayroll("2026-01-03");
  const url = "/api/payrolls/" + first.id + "/payments";
  const pay = (body) => api(url, "POST", body);
  const one = { clientMutationId: "ecf0da0d-461b-4bd0-8d90-bc6bf887b50c", amount: 4.12, note: "Gotovina" };
  const two = { ...one, clientMutationId: "0266d0f0-6230-458c-b074-862ac8e2c328" };
  const journalSize = async () => (await api("/api/undo-journal")).data.actions.length;
  const before = await journalSize();
  assert.equal((await worker(url, "POST", one)).status, 403);
  for (const invalid of [{ amount: 5 }, { ...one, clientMutationId: "x" }, { ...one, amount: 0.001 }, { ...one, note: "a".repeat(1001) }]) {
    assert.equal((await pay(invalid)).status, 400);
  }
  const concurrent = await Promise.all([pay(one), secondSession(url, "POST", one)]);
  assert.deepEqual(concurrent.map(item => item.status).sort(), [200, 201]);
  assert.deepEqual(concurrent[0].data.payroll, concurrent[1].data.payroll);
  const partial = concurrent[0].data.payroll;
  assert.deepEqual(partial.payments.map(p => p.id), [one.clientMutationId]);
  assert.equal(partial.paidAmount, one.amount);
  assert.equal((await pay({ ...one, amount: 4.13 })).status, 409);
  assert.equal((await pay({ ...one, note: "Drugače" })).status, 409);
  assert.equal((await api("/api/payrolls/" + other.id + "/payments", "POST", one)).status, 409);
  assert.equal(await journalSize(), before + 1);

  const intentional = await pay(two);
  assert.equal(intentional.status, 201);
  assert.equal(intentional.data.payroll.paidAmount, 8.24);
  const final = { clientMutationId: "e29eb419-5951-417a-a840-0790e78a5116", amount: intentional.data.payroll.remainingAmount };
  const complete = await pay(final);
  assert.equal(complete.status, 201);
  assert.equal(complete.data.payroll.status, "paid");
  assert.equal(complete.data.payroll.payments.length, 3);
  for (const retry of [final, { ...one, clientMutationId: one.clientMutationId.toUpperCase(), note: " Gotovina " }]) {
    const replay = await secondSession(url, "POST", retry);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.data.payroll, complete.data.payroll);
  }
  assert.equal(await journalSize(), before + 3);
  const persisted = (await worker("/api/payrolls")).data.payrolls;
  assert.deepEqual(persisted.find(p => p.id === first.id), complete.data.payroll);
  assert.deepEqual(persisted.find(p => p.id === other.id), other);

  const removed = await api(url + "/" + two.clientMutationId, "DELETE");
  assert.equal(removed.status, 200);
  assert.equal(removed.data.payroll.remainingAmount, two.amount);
  assert.equal((await pay(two)).status, 409);
  const after = (await worker("/api/payrolls")).data.payrolls.find(p => p.id === first.id);
  assert.deepEqual(after.payments.map(p => p.id), [one.clientMutationId, final.clientMutationId]);
  assert.equal(Object.hasOwn(after, "deletedPaymentIds"), false);
  assert.equal(await journalSize(), before + 4);
  const undoLast = async () => {
    const journal = (await api("/api/undo-journal")).data;
    const undo = await api("/api/undo-journal/" + journal.actions.find(a => a.canUndo).id, "POST", { confirm: true });
    assert.equal(undo.status, 200, undo.data.error);
  };
  await undoLast(); // restore deleted partial payment
  assert.equal((await pay(two)).status, 200);
  await undoLast(); // reverse the last payment
  assert.equal((await pay(final)).status, 409);
  await undoLast(); // an earlier Undo must not forget the previous protection
  assert.equal((await pay(final)).status, 409);
  assert.equal((await pay(two)).status, 409);
  assert.equal((await pay(one)).data.payroll.paidAmount, one.amount);
});

test("Undo ne obravnava naključnega vrstnega reda baze kot poslovne spremembe", () => {
  const before = [{ id: "a", value: 1 }, { id: "b", value: 2 }];
  const after = [{ id: "b", value: 2 }, { id: "a", value: 1 }];
  assert.equal(undoArrayPatch("clientBills", before, after), null);

  const changed = undoArrayPatch("clientBills", before, [{ id: "b", value: 3 }, { id: "a", value: 1 }]);
  assert.deepEqual(changed, {
    changes: [{ id: "b", before: { id: "b", value: 2 } }],
    order: ["a", "b"]
  });
});

test("stari Undo zapisi dobijo dejanski naslov dogodka in stranke", () => {
  const todoId = "11111111-1111-4111-8111-111111111111";
  const billId = "22222222-2222-4222-8222-222222222222";
  const db = {
    todos: [{ id: todoId, title: "Menjava releja", client: "Roman Studen" }],
    clientBills: [{ id: billId, clientName: "Roman Studen" }],
    undoJournal: [
      {
        id: "33333333-3333-4333-8333-333333333333",
        createdAt: "2026-09-03T10:00:00.000Z",
        actorId: "bojan",
        actorName: "Bojan",
        action: "Bojan je ustvaril dogodek »brez naslova«",
        patch: { version: 2, arrays: { todos: { changes: [{ id: todoId, before: null }] } } }
      },
      {
        id: "44444444-4444-4444-8444-444444444444",
        createdAt: "2026-09-03T09:00:00.000Z",
        actorId: "bojan",
        actorName: "Bojan",
        action: "Bojan je potrdil obračun za stranko »stranko«",
        patch: { version: 2, arrays: { clientBills: { changes: [{ id: billId, before: null }] } } }
      }
    ]
  };
  const normalized = normalizeDb(db);
  assert.equal(normalized.changed, true);
  assert.match(db.undoJournal[0].action, /»Menjava releja«/);
  assert.match(db.undoJournal[1].action, /»Roman Studen«/);
  assert.equal(normalizeDb(db).changed, false);
});

test("Undo varno vrne zadnje poslovno dejanje in ga ne ponudi dvakrat", { timeout: 20_000 }, async () => {
  const port = 19900 + Math.floor(Math.random() * 200);
  const dataDir = path.join(os.tmpdir(), "indus-ure-undo-" + process.pid + "-" + Date.now());
  const password = "undo-api-local-test-password-123";
  const child = spawn(process.execPath, ["outputs/server.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      NODE_ENV: "test",
      INDUS_URE_TEST_MODE: "true",
      TEST_LOCAL_LOGIN_PASSWORD: password
    },
    stdio: ["ignore", "ignore", "ignore"]
  });
  try {
    await waitForHealth(port);
    const session = await testLogin(port, "bojan", password);
    const headers = {
      Cookie: session.cookie,
      "Content-Type": "application/json",
      "X-CSRF-Token": session.csrfToken
    };
    const created = await request(port, "/api/todos", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Undo preizkus", client: "Testna stranka", status: "open", assigneeIds: ["bojan"] })
    });
    assert.equal(created.status, 200);

    const journalResponse = await request(port, "/api/undo-journal", { headers: { Cookie: session.cookie } });
    assert.equal(journalResponse.status, 200);
    const journal = JSON.parse(journalResponse.body);
    assert.equal(journal.actions.length, 1);
    assert.match(journal.actions[0].action, /ustvaril dogodek/);
    assert.equal(journal.actions[0].canUndo, true);

    const persisted = JSON.parse(await fs.readFile(path.join(dataDir, "db.json"), "utf8"));
    const persistedUndo = persisted.undoJournal?.[0] || {};
    assert.equal(Object.hasOwn(persistedUndo, "beforeState"), false);
    assert.equal(persistedUndo.patch?.version, 2);
    assert.ok(Buffer.byteLength(JSON.stringify(persistedUndo), "utf8") < 20_000);

    const undone = await request(port, "/api/undo-journal/" + encodeURIComponent(journal.actions[0].id), {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: true })
    });
    assert.equal(undone.status, 200);
    assert.equal(JSON.parse(undone.body).actions[0].undoneAt.length > 0, true);

    const todos = await request(port, "/api/todos", { headers: { Cookie: session.cookie } });
    assert.equal(todos.status, 200);
    assert.equal(JSON.parse(todos.body).todos.some((todo) => todo.title === "Undo preizkus"), false);

    const repeated = await request(port, "/api/undo-journal/" + encodeURIComponent(journal.actions[0].id), {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: true })
    });
    assert.equal(repeated.status, 409);
  } finally {
    child.kill("SIGTERM");
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
