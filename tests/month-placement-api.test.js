"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { startIsolatedTestApp, TEST_PASSWORD } = require("./e2e/test-app.cjs");

const first = "2032-04-14", second = "2032-04-15";
const route = "/api/todos/calendar-order";

test("Arhivirana prva dodelitev ne skrije zaklepa in ne povozi datuma aktivne dodelitve", () => {
  const { place } = require("../outputs/month-placement");
  const base = { assignmentGroupId: "shared", status: "open", date: first, endDate: first };
  const old = { ...base, id: "archived", syncUser: "bojan", updatedAt: "older", archivedAt: "2026-02-01" };
  const live = { ...base, id: "current", syncUser: "ibro", updatedAt: "newer" };
  const db = { todos: [old, live] };
  const worker = { role: "worker", id: "ibro" };
  const request = move(live, { baseUpdatedAt: live.updatedAt });
  const hooks = { locked: () => false, validate: row => row.copies.includes(old) && { status: 403, error: "zaklenjeno" } };
  assert.equal(place(db, worker, move(old), hooks).status, 403);
  assert.equal(place(db, worker, request, hooks).status, 403);
  assert.equal(live.date, first);
  hooks.validate = () => null;
  hooks.reschedule = (row, date) => row.copies.forEach(todo => Object.assign(todo, { date, endDate: date }));
  assert.equal(place(db, worker, request, hooks).changed, true);
  assert.deepEqual(db.todos.map(todo => [todo.date, todo.calendarOrder]), [[second, 1], [second, 1]]);
});

async function setup(t) {
  const app = await startIsolatedTestApp();
  t.after(() => app.stop());
  async function login(userId) {
    const response = await fetch(app.baseUrl + "/api/test-login", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, password: TEST_PASSWORD })
    });
    assert.equal(response.status, 200);
    const headers = {
      "Content-Type": "application/json",
      Cookie: response.headers.get("set-cookie").split(";")[0],
      "X-CSRF-Token": (await response.json()).csrfToken
    };
    return async (url, input, expected = [200], method = input ? "POST" : "GET") => {
      const res = await fetch(app.baseUrl + url, {
        method, headers, body: JSON.stringify(input)
      });
      const data = await res.json();
      assert.ok(expected.includes(res.status), url + ": HTTP " + res.status + " " + (data.error || ""));
      return data;
    };
  }
  const boss = await login("bojan"), worker = await login("ibro");
  async function create(title, extra = {}) {
    const { todos } = await boss("/api/todos", {
      title, status: "open", date: first, endDate: first, assigneeIds: ["ibro"], ...extra
    }, [200, 201]);
    return todos.find(todo => todo.title === title);
  }
  const group = async (call, title) => (await call("/api/task-groups", { title, date: second }, [201])).id;
  return { boss, worker, create, group };
}

function move(source, extra = {}) {
  return {
    sourceId: source.id, sourceDate: source.date, fromGroupId: "", date: second, targetGroupId: "",
    targetId: "", placement: "after", visibleIds: [], ...extra
  };
}

test("Šef bere zgodovino po straneh, delavec nima dostopa; zastareli pregled ne meša različic", async t => {
  const { boss, worker, create } = await setup(t);
  const item = await create("Zgodovina");
  const path = "/api/todos/" + item.id;
  const history = path + "/history";
  await worker(history, undefined, [403]);
  await boss(history + "?before=-1", undefined, [400]);
  for (let i=0; i<21; i++) await boss(path, { ...item, title: "Sprememba " + i }, [200], "PUT");
  const list = (await boss("/api/bootstrap")).todos.find(t => t.id === item.id);
  assert.equal(list.historyDeferred, true);
  assert.equal(list.history, undefined);
  assert.equal(list.revisionHistory, undefined);
  const page = await boss(history);
  assert.equal(page.history.length, 20);
  assert.equal(page.before, 2);
  assert.equal(page.revisionHistory.length, 12);
  const url = history + "?before=" + page.before + "&version=" + encodeURIComponent(page.updatedAt);
  const first = await boss(url);
  assert.equal(first.before, 0);
  assert.equal(first.revisionHistory, undefined);
  assert.deepEqual([...first.history, ...page.history], (await boss(path)).todo.history);
  await boss(path, { ...item, title: "Spremenjeno na drugi napravi" }, [200], "PUT");
  await boss(url, undefined, [409]);
});

test("Mesečni premik med dnevoma spremeni termin in mesto obeh dodelitev, ne pa ur in prioritet", async t => {
  const { boss, create } = await setup(t);
  const source = await create("Skupno", { assigneeIds: ["bojan", "ibro"], start: "09:15", end: "10:30" });
  const last = await create("Zadnji", { date: second, endDate: second });
  const top = await create("Prvi", { date: second, endDate: second });
  const original = (await boss("/api/todos")).todos;
  await boss(route, move(source, { targetId: last.id, placement: "before", visibleIds: [top.id, last.id] }));
  const saved = (await boss("/api/todos")).todos;
  const copies = saved.filter(todo => todo.assignmentGroupId === source.assignmentGroupId);
  assert.deepEqual(copies.map(todo => todo.syncUser).sort(), ["bojan", "ibro"]);
  const rank = id => saved.find(todo => todo.id === id).calendarOrder;
  for (const copy of copies) {
    assert.deepEqual([copy.date, copy.endDate, copy.start, copy.end], [second, second, "09:15", "10:30"]);
    assert.equal(copy.calendarOrder, rank(source.id));
    assert.ok(rank(top.id) < copy.calendarOrder && copy.calendarOrder < rank(last.id));
  }
  const priorities = rows => rows.map(todo => [todo.id, todo.sharedManualOrder, todo.sharedManualBucket]).sort();
  assert.deepEqual(priorities(saved), priorities(original));
});

test("Mesečni vrstni red preskoči skrito mesto delavca in ne razkrije njegovega opravila", async t => {
  const { boss, worker, create } = await setup(t);
  const c = await create("C"), b = await create("Skrito", { assigneeIds: ["bojan"] }), a = await create("A");
  const result = await worker(route, move(c, {
    date: first, targetId: a.id, placement: "before", visibleIds: [a.id, c.id]
  }));
  assert.ok(!JSON.stringify(result).includes(b.id));
  const saved = (await boss("/api/todos")).todos;
  assert.deepEqual(saved.sort((x, y) => x.calendarOrder - y.calendarOrder).map(todo => todo.id), [c.id, b.id, a.id]);
});

test("V skupini ostane skrito opravilo na mestu, nov član prevzame datum, ne pa ure skupine", async t => {
  const { boss, worker, create, group } = await setup(t);
  const groupId = await group(worker, "Dela v skupini");
  const member = { date: second, endDate: second, targetTaskGroupId: groupId };
  const c = await create("C", member);
  const b = await create("B", { ...member, assigneeIds: ["bojan"] });
  const a = await create("A", member);
  const d = await create("D", { start: "12:15", end: "13:45" });
  const path = "/api/task-groups/" + groupId;
  const ids = (...todos) => todos.map(todo => todo.assignmentGroupId);

  await worker(route, move(c, {
    fromGroupId: groupId, targetGroupId: groupId, targetId: a.id, placement: "before", visibleIds: [a.id, c.id]
  }));
  assert.deepEqual((await boss(path)).group.monthOrderIds, ids(c, b, a));
  assert.deepEqual((await worker(path)).group.monthOrderIds, ids(c, a));

  await worker(route, move(d, { targetGroupId: groupId, targetId: c.id, visibleIds: [c.id, a.id] }));
  const visible = (await worker(path)).group;
  assert.deepEqual(visible.monthOrderIds, ids(c, d, a));
  assert.ok(!JSON.stringify(visible).includes(b.assignmentGroupId));
  const task = (await worker("/api/todos/" + d.id)).todo;
  const date = visible.dateFollowerIds.includes(d.assignmentGroupId) ? visible.date : task.date;
  assert.deepEqual([date, task.start, task.end], [second, "12:15", "13:45"]);
});

test("Datirana mapa se premakne kot celota, dogodek nedatirane mape ostane njen član", async t => {
  const { boss, create, group } = await setup(t);
  const folderId = await group(boss, "Termin");
  const child = await create("Član", { date: second, endDate: second, targetTaskGroupId: folderId });
  const read = async id => (await boss("/api/task-groups/" + id)).group;
  const folder = await read(folderId);
  const source = { date: second, id: "org:" + folderId };
  await boss(route, move(source, { date: first, revision: folder.revision }));
  const moved = await read(folderId);
  assert.notEqual(moved.revision, folder.revision);
  assert.equal(moved.date, first);
  assert.deepEqual(moved.dateFollowerIds, [child.assignmentGroupId]);
  await boss(route, move({ ...source, date: first }, { revision: folder.revision }), [409]);
  const empty = (await boss("/api/task-groups", { title: "Brez datuma" }, [201])).id;
  const alone = await create("Lastni datum", { targetTaskGroupId: empty });
  await boss(route, move(alone, { fromGroupId: empty }));
  assert.deepEqual((await read(empty)).eventIds, [alone.assignmentGroupId]);
  assert.equal((await boss("/api/todos/" + alone.id)).todo.date, second);
});

test("Mesečni premik zavrne tuje, zastarele, zaklenjene ali gnezdene cilje brez delnih sprememb", async t => {
  const { boss, worker, create, group } = await setup(t);
  const own = await create("Moje"), foreign = await create("Tuji vir", { assigneeIds: ["bojan"] });
  const target = await create("Tuji cilj", { date: second, endDate: second, assigneeIds: ["bojan"] });
  const visible = await group(worker, "Vidna"), other = await group(worker, "Druga"), hidden = await group(boss, "Skrita");
  const snapshot = async () => [(await boss("/api/todos")).todos, (await boss("/api/task-groups")).taskGroups];
  const before = await snapshot();
  const denied = async (body, codes) => {
    const result = await worker(route, body, codes);
    assert.ok(result.error);
    assert.doesNotMatch(JSON.stringify(result), /Tuji vir|Tuji cilj|Skrita/);
  };
  await denied(move(foreign, { targetGroupId: visible }), [403, 404]);
  await denied(move(own, { targetId: target.id, visibleIds: [target.id] }), [403, 404]);
  await denied(move(own, { targetGroupId: hidden }), [403, 404]);
  await denied(move(own, { targetGroupId: visible, sourceDate: "2032-04-12" }), [409]);
  await denied(move(own, { fromGroupId: visible }), [409]);
  await denied(move({ id: "org:" + visible, date: second }, { targetGroupId: other }), [400, 403, 409]);
  await boss("/api/todos/" + own.id + "/lock", { lockToken: "" });
  await denied(move(own, { targetGroupId: visible }), [409]);
  assert.deepEqual(await snapshot(), before);
});

test("Prvi skupni datum zahteva svežo potrditev tudi za skrite člane, brez razkritja ali delnih sprememb", async t => {
  const { boss, worker, create } = await setup(t);
  const { id } = await worker("/api/task-groups", { title: "Skupni termin" }, [201]);
  const path = "/api/task-groups/" + id;
  const mine = await create("Moje brez datuma", { targetTaskGroupId: id, date: "", endDate: "" });
  const hidden = await create("Zaupno naročilo", { targetTaskGroupId: id, assigneeIds: ["bojan"] });
  const initial = (await worker(path)).group;
  assert.deepEqual(initial.eventIds, [mine.assignmentGroupId]);
  const payload = { title: initial.title, revision: initial.revision, date: second, endDate: second };
  const secrets = [hidden];
  const checkPrivacy = response => {
    for (const todo of secrets) for (const value of [todo.id, todo.assignmentGroupId, todo.title]) {
      assert.ok(!JSON.stringify(response).includes(value), "Odgovor vsebuje skrito opravilo");
    }
  };
  const prompt = async dateConfirmation => {
    const snapshot = (await boss("/api/todos")).todos;
    const warning = await worker(path, { ...payload, dateConfirmation }, [409], "PUT");
    assert.equal(warning.code, "group_date_confirmation");
    assert.equal(typeof warning.dateConfirmation, "string");
    assert.ok(warning.dateConfirmation);
    assert.notEqual(warning.dateConfirmation, dateConfirmation);
    checkPrivacy(warning);
    assert.deepEqual((await worker(path)).group, initial);
    assert.deepEqual((await boss("/api/todos")).todos, snapshot);
    return warning.dateConfirmation;
  };
  const original = await prompt();
  const changedDate = "2032-04-16";
  await boss("/api/todos/" + hidden.id, {
    ...hidden, baseUpdatedAt: hidden.updatedAt, date: changedDate, endDate: changedDate, planningDateEdited: true
  }, [200], "PUT");
  const afterEdit = await prompt(original);
  const added = await create("Skrita dodatna naloga", { targetTaskGroupId: id, assigneeIds: ["bojan"] });
  secrets.push(added);
  const afterJoin = await prompt(afterEdit);
  const accepted = await worker(path, { ...payload, dateConfirmation: afterJoin }, [200], "PUT");
  checkPrivacy(accepted);
  assert.deepEqual((await worker(path)).group.eventIds, [mine.assignmentGroupId]);
  for (const item of [mine, hidden, added]) {
    const { todo } = await boss("/api/todos/" + item.id);
    assert.deepEqual([todo.date, todo.endDate], [second, second]);
  }
  const undo = (await boss("/api/undo-journal")).actions.find(action => action.canUndo);
  assert.match(undo.action, /uredil skupino/);
  await boss("/api/undo-journal/" + undo.id, { confirm: true });
  assert.equal((await boss(path)).group.date, "");
  for (const [item, date] of [[mine, ""], [hidden, changedDate], [added, first]]) {
    assert.equal((await boss("/api/todos/" + item.id)).todo.date, date);
  }
});

test("Nedatirana skupina ob spremembi datuma člana ohrani članstvo; prazni in enaki datumi ne zahtevajo potrditve", async t => {
  const { boss, create } = await setup(t);
  const { id } = await boss("/api/task-groups", { title: "Ločeni termini" }, [201]);
  const path = "/api/task-groups/" + id;
  const a = await create("Cel dan", { targetTaskGroupId: id });
  const b = await create("Brez termina", { targetTaskGroupId: id, date: "", endDate: "" });
  const c = await create("Z uro", { targetTaskGroupId: id, date: second, endDate: second, start: "08:15", end: "09:45" });
  await boss("/api/todos/" + a.id, {
    ...a, baseUpdatedAt: a.updatedAt, date: second, endDate: second, planningDateEdited: true
  }, [200], "PUT");
  const group = (await boss(path)).group;
  assert.deepEqual(group.eventIds.slice().sort(), [a, b, c].map(todo => todo.assignmentGroupId).sort());
  assert.equal((await boss("/api/todos/" + b.id)).todo.date, "");
  await boss(path, { ...group, date: second, endDate: second }, [200], "PUT");
  const rows = (await boss("/api/todos")).todos;
  for (const item of [a, b, c]) {
    const saved = rows.find(row => row.id === item.id);
    assert.deepEqual([saved.date, saved.endDate], [second, second]);
  }
  const dated = (await boss(path)).group;
  await boss(path, { ...dated, date: "", endDate: "" }, [200], "PUT");
  assert.equal((await boss(path)).group.date, "");
  const cleared = (await boss("/api/todos")).todos;
  for (const item of [a, b, c]) {
    const saved = cleared.find(row => row.id === item.id);
    assert.deepEqual([saved.date, saved.endDate], [second, second]);
  }
});

test("Datirana skupina shrani datum ob nastanku, dodajanju in premiku; razpustitev ohrani zadnji termin", async t => {
  const { boss, create } = await setup(t);
  const third = "2032-04-16";
  const { id } = await boss("/api/task-groups", { title: "Skupna montaža", date: second, endDate: third }, [201]);
  const path = "/api/task-groups/" + id;
  const allDay = await create("Skupna celodnevna naloga", { targetTaskGroupId: id, assigneeIds: ["bojan", "ibro"] });
  const timed = await create("Termin po urah", { start: "09:15", end: "10:30" });
  await boss("/api/todos/reorder", { sourceId: timed.id, targetGroupId: id, placement: "after" });
  const checkStored = async (startDay, lastDay) => {
    // Read fresh from the task endpoints instead of projecting group dates on the client.
    const copies = (await boss("/api/todos")).todos.filter(item => item.assignmentGroupId === allDay.assignmentGroupId);
    assert.equal(copies.length, 2);
    for (const copy of copies) assert.deepEqual([copy.date, copy.endDate], [startDay, lastDay]);
    const { todo } = await boss("/api/todos/" + timed.id);
    assert.deepEqual([todo.date, todo.endDate, todo.start, todo.end], [startDay, startDay, "09:15", "10:30"]);
  };
  await checkStored(second, third);
  const original = (await boss(path)).group;
  await boss(path, { ...original, date: first, endDate: first }, [200], "PUT");
  await checkStored(first, first);
  const current = (await boss(path)).group;
  await boss(route, move({ id: "org:" + id, date: first }, { revision: current.revision }));
  await checkStored(second, second);
  const moved = (await boss(path)).group;
  await boss(path, { revision: moved.revision }, [200], "DELETE");
  await boss(path, undefined, [404]);
  await checkStored(second, second);
});

test("Časovnica ohrani skupino ob popravku ure, drug dan izloči opravilo samo iz datirane skupine", async t => {
  const { boss, create } = await setup(t);
  for (const date of [first, ""]) {
    const { id } = await boss("/api/task-groups", { title: date || "Poljubni dnevi", date }, [201]);
    const task = await create("Časovnica " + id, { targetTaskGroupId: id, start: "09:00", end: "10:00" });
    const path = "/api/todos/" + task.id;
    for (const target of [first, second]) {
      const { lockToken } = await boss(path + "/lock", { lockToken: "" });
      const saved = await boss(path + "/time", { date: target, start: "11:15", end: "12:45", editLockToken: lockToken });
      const item = saved.todos.find(todo => todo.id === task.id);
      assert.deepEqual([item.date, item.endDate, item.start, item.end], [target, target, "11:15", "12:45"]);
      assert.deepEqual(saved.taskGroups.find(group => group.id === id).eventIds,
        date && target !== date ? [] : [task.assignmentGroupId]);
    }
  }
});

test("Zaklenjeni skriti član prepreči delni premik skupine tako v urejevalniku kot na koledarju", async t => {
  const { boss, worker, create, group } = await setup(t);
  const id = await group(worker, "Zaklenjena skupina");
  await create("Vidno opravilo", { targetTaskGroupId: id, date: second, endDate: second });
  const hidden = await create("Skrita montaža", { targetTaskGroupId: id, date: second, endDate: second, assigneeIds: ["bojan"] });
  await boss("/api/todos/" + hidden.id + "/lock", { lockToken: "" });
  const path = "/api/task-groups/" + id;
  const folder = (await worker(path)).group;
  const snapshot = async () => [(await boss(path)).group, (await boss("/api/todos")).todos];
  const before = await snapshot();
  const editor = await worker(path, { ...folder, date: first, endDate: first }, [409], "PUT");
  const monthly = await worker(route, move({ id: "org:" + id, date: second }, { date: first, revision: folder.revision }), [409]);
  for (const error of [editor, monthly]) {
    assert.ok(error.error);
    assert.ok(!JSON.stringify(error).includes(hidden.title));
    assert.ok(!JSON.stringify(error).includes(hidden.id));
  }
  assert.deepEqual(await snapshot(), before);
});
