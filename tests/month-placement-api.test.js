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
    return async (url, input, expected = [200]) => {
      const res = await fetch(app.baseUrl + url, {
        method: input ? "POST" : "GET", headers, body: JSON.stringify(input)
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
