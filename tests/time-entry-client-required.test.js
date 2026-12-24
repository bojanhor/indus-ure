const assert = require("node:assert/strict");
const test = require("node:test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./e2e/test-app.cjs");

test("existing project hours lookup is read-only, matches source group/day/worker and excludes trash", { timeout: 30_000 }, async () => {
  const app = await startIsolatedTestApp();
  try {
    const loginAs = async userId => {
      const response = await fetch(`${app.baseUrl}/api/test-login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId, password: TEST_PASSWORD }) });
      const session = await response.json();
      const headers = { "Content-Type": "application/json", Cookie: response.headers.get("set-cookie").split(";", 1)[0], "X-CSRF-Token": session.csrfToken };
      return async (path, method = "GET", body) => {
        const response = await fetch(app.baseUrl + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: response.status, data: await response.json() };
      };
    };
    const api = await loginAs("bojan");
    const base = { title: "Lookup source", client: "Lookup client", status: "open", date: "2032-10-14", syncUser: "ibro", assigneeIds: ["ibro", "bojan"] };
    const planned = await api("/api/todos", "POST", base);
    assert.equal(planned.status, 200, JSON.stringify(planned.data));
    const sources = planned.data.todos.filter(item => item.title === base.title);
    assert.equal(sources.length, 2);
    const source = sources.find(item => item.syncUser === "ibro");
    const alias = sources.find(item => item.syncUser === "bojan");
    const create = async (title, overrides = {}) => {
      const response = await api("/api/todos", "POST", { ...base, title, status: "execution", assigneeIds: ["ibro"], clientId: source.clientId, sourceProjectTodoId: source.id, start: "08:00", end: "09:00", ...overrides });
      assert.equal(response.status, 200, JSON.stringify(response.data));
      return response.data.todos.find(item => item.title === title);
    };
    const first = await create("First hours");
    const second = await create("Second hours via other assignment", { sourceProjectTodoId: alias.id, start: "09:00", end: "10:00" });
    await create("Different day", { date: "2032-10-15" });
    await create("Different worker", { syncUser: "bojan", assigneeIds: ["bojan"] });
    const unrelated = await api("/api/todos", "POST", { ...base, assigneeIds: ["ibro"] });
    const otherSource = unrelated.data.todos.find(item => item.title === base.title && !sources.some(s => s.id === item.id));
    await create("Same title, different source", { sourceProjectTodoId: otherSource.id, start: "10:00", end: "11:00" });
    const path = `/api/todos/${source.id}/project-hours?date=${base.date}&workerId=ibro`;
    const before = await api("/api/todos");
    const lookup = await api(path);
    assert.equal(lookup.status, 200);
    assert.equal(lookup.data.workerName, "Ibro");
    assert.deepEqual(lookup.data.entries, [first, second].map(({ id, start, end }) => ({ id, start, end })));
    assert.deepEqual((await api("/api/todos")).data, before.data, "GET cannot alter entries");
    assert.deepEqual((await api(path.replace(base.date, "2032-10-16"))).data.entries, []);
    assert.equal((await api(path.replace(base.date, "not-a-date"))).status, 400);
    const workerApi = await loginAs("ibro");
    assert.equal((await workerApi(path)).status, 200);
    assert.equal((await workerApi(path.replace("workerId=ibro", "workerId=bojan"))).status, 403);
    const privatePlan = await api("/api/todos", "POST", { ...base, title: "Private plan", syncUser: "bojan", assigneeIds: ["bojan"] });
    const privateId = privatePlan.data.todos.find(item => item.title === "Private plan").id;
    assert.equal((await workerApi(path.replace(source.id, privateId))).status, 404);
    assert.equal((await fetch(app.baseUrl + path)).status, 401);
    // Settled entries still warrant a warning and retain their existing edit lock.
    const settled = await api("/api/client-bills", "POST", { clientId: first.clientId, eventIds: [first.assignmentGroupId || first.id] });
    assert.equal(settled.status, 201, JSON.stringify(settled.data));
    assert.equal((await api(path)).data.entries.length, 2);
    assert.equal((await api(`/api/todos/${second.id}`, "DELETE")).status, 200);
    assert.deepEqual((await api(path)).data.entries.map(item => item.id), [first.id]);
    // Settling a child does not lock the plan or future sibling entries.
    const next = await create("More hours on the same project");
    assert.notEqual(next.id, first.id);
    assert.equal(next.sourceProjectTodoId, source.id);
    assert.equal((await api(path)).data.entries.length, 2);
  } finally { await app.stop(); }
});

test("customer PDF always uses billable hours; event sharing retains actual time and business values stay unchanged", { timeout: 40_000 }, async () => {
  const app = await startIsolatedTestApp();
  try {
    const login = await fetch(`${app.baseUrl}/api/test-login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId: "bojan", password: TEST_PASSWORD }) });
    const session = await login.json();
    const headers = { "Content-Type": "application/json", Cookie: login.headers.get("set-cookie").split(";", 1)[0], "X-CSRF-Token": session.csrfToken };
    const call = (path, method = "GET", body) => fetch(app.baseUrl + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    const created = await call("/api/todos", "POST", { title: "PDF hour comparison", client: "PDF hours QA", status: "execution", date: "2032-06-02", start: "08:00", end: "11:00", syncUser: "ibro", assigneeIds: ["ibro"], clientBillableMinutes: 240 });
    assert.equal(created.status, 200);
    const todo = (await created.json()).todos.find(item => item.title === "PDF hour comparison");
    assert.equal(todo.clientBillableMinutes, 240);
    const multipleWorkers = { ...todo, assigneeIds: ['ibro', 'bojan'], date: '2032-06-08', start: '08:00', end: '09:00' };
    assert.equal((await call('/api/todos', 'POST', multipleWorkers)).status, 400);
    assert.equal((await call(`/api/todos/${todo.id}`, 'PUT', multipleWorkers)).status, 400);
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdfText = async response => {
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /application\/pdf/);
      const document = await getDocument({ data: new Uint8Array(await response.arrayBuffer()), verbosity: 0, useSystemFonts: true }).promise;
      try {
        const pages = [];
        for (let page = 1; page <= document.numPages; page++) pages.push((await (await document.getPage(page)).getTextContent()).items.map(item => item.str).join(" "));
        return pages.join(" ");
      } finally { await document.destroy(); }
    };
    const payload = { clientId: todo.clientId, eventIds: [todo.assignmentGroupId || todo.id], attachmentIds: [], exportOptions: { hoursMode: "worker_time" } };
    const direct = await pdfText(await call("/api/client-report/pdf", "POST", payload));
    assert.match(direct, /Za obračun\s*:?\s*4 h/);
    assert.match(direct, /Skupaj\s*:?\s*4 h/);
    assert.doesNotMatch(direct, /Čas izvajalcev|3 h/);
    payload.exportOptions.hoursMode = "worker_total";
    const ticketResponse = await call("/api/client-report/pdf-ticket", "POST", payload);
    assert.equal(ticketResponse.status, 201);
    const download = await pdfText(await call((await ticketResponse.json()).downloadUrl));
    assert.match(download, /Za obračun\s*:?\s*4 h/);
    assert.doesNotMatch(download, /Čas izvajalcev|3 h/);
    for (let mask = 0; mask < 32; mask++) {
      const options = { showWorkerTitle: Boolean(mask & 1), showWorkerName: Boolean(mask & 2), showHours: Boolean(mask & 4), showDates: Boolean(mask & 8), showTimes: Boolean(mask & 16) };
      const body = { ...payload, exportOptions: { ...options, hoursMode: "worker_time" } };
      const response = mask % 2 ? await call("/api/client-report/pdf", "POST", body)
        : await call((await (await call("/api/client-report/pdf-ticket", "POST", body)).json()).downloadUrl);
      const text = await pdfText(response);
      assert.equal(/Izvajalec\s*:/.test(text), options.showWorkerTitle || options.showWorkerName, `worker line mask ${mask}`);
      assert.equal(text.includes("Ibro"), options.showWorkerName, `worker name mask ${mask}`);
      assert.equal(/Za obračun\s*:?\s*4 h/.test(text), options.showHours, `hours mask ${mask}`);
      assert.equal(/Skupaj\s*:?\s*4 h/.test(text), options.showHours, `total mask ${mask}`);
      assert.equal(text.includes("02. 06. 2032"), options.showDates, `date mask ${mask}`);
      assert.equal(text.includes('08:00-11:00'), options.showTimes, `exact time mask ${mask}`);
      assert.doesNotMatch(text, /3 h/);
    }
    for (const [field, value] of [['reportWorkerTitle', 'Monter QA'], ['reportWorkerName', 'Izvajalec QA']]) {
      const current = (await (await call(`/api/todos/${todo.id}`)).json()).todo;
      assert.equal((await call(`/api/todos/${todo.id}/client-billing-fields`, 'POST', { [field]: value, baseUpdatedAt: current.updatedAt })).status, 200);
    }
    const secondResponse = await call('/api/todos', 'POST', { title: 'Drugi izvajalec QA', client: todo.client, clientId: todo.clientId, status: 'execution', date: todo.date, start: '08:00', end: '10:00', syncUser: 'bojan', assigneeIds: ['bojan'], clientBillableMinutes: 60 });
    assert.equal(secondResponse.status, 200);
    const second = (await secondResponse.json()).todos.find(item => item.title === 'Drugi izvajalec QA');
    const summaryBody = { ...payload, eventIds: [todo.assignmentGroupId || todo.id, second.assignmentGroupId || second.id], exportOptions: {} };
    const withSummary = await pdfText(await call('/api/client-report/pdf', 'POST', summaryBody));
    const summaryText = withSummary.slice(withSummary.lastIndexOf('Ure za obračun'));
    assert.match(summaryText, /Monter QA \(Izvajalec QA\)\s*:?\s*4 h/);
    assert.match(summaryText, /Izvajalec \(Bojan\)\s*:?\s*1 h/);
    assert.match(summaryText, /Skupaj\s*:?\s*5 h/);
    const unnamed = await pdfText(await call('/api/client-report/pdf', 'POST', { ...summaryBody, exportOptions: { showWorkerTitle: false, showWorkerName: false } }));
    assert.doesNotMatch(unnamed, /Monter QA|Izvajalec QA|Ibro|Bojan/);
    assert.match(unnamed, /Skupaj\s*:?\s*5 h/);
    // Normal event editing preserves report-only overrides and original worker identity.
    const currentTodo = (await (await call(`/api/todos/${todo.id}`)).json()).todo;
    assert.equal((await call(`/api/todos/${todo.id}`, 'PUT', { ...currentTodo, title: 'PDF hour comparison edited', assigneeIds: ['ibro'], baseUpdatedAt: currentTodo.updatedAt })).status, 200);
    const afterEdit = (await (await call(`/api/todos/${todo.id}`)).json()).todo;
    assert.equal(afterEdit.reportWorkerTitle, 'Monter QA'); assert.equal(afterEdit.reportWorkerName, 'Izvajalec QA'); assert.equal(afterEdit.syncUser, 'ibro');
    const shareTicket = await call(`/api/todos/${todo.id}/share-pdf-ticket`, "POST", {});
    assert.equal(shareTicket.status, 201);
    const shared = await pdfText(await call((await shareTicket.json()).downloadUrl));
    assert.match(shared, /08:00-11:00/);
    assert.match(shared, /3 h/);
    assert.doesNotMatch(shared, /Monter QA|Izvajalec QA/);
    const stored = (await (await call(`/api/todos/${todo.id}`)).json()).todo;
    assert.equal(stored.start, "08:00"); assert.equal(stored.end, "11:00"); assert.equal(stored.clientBillableMinutes, 240);
  } finally { await app.stop(); }
});

test("selected bulk client transfer merges safely, creates adhoc clients, and Undo restores only that batch; midnight survives API", { timeout: 40_000 }, async () => {
  const app = await startIsolatedTestApp();
  try {
    const login = await fetch(`${app.baseUrl}/api/test-login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId: "bojan", password: TEST_PASSWORD }) });
    const session = await login.json();
    const headers = { "Content-Type": "application/json", Cookie: login.headers.get("set-cookie").split(";", 1)[0], "X-CSRF-Token": session.csrfToken };
    const api = async (path, method = "GET", body) => {
      const response = await fetch(app.baseUrl + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, data: await response.json() };
    };
    const create = async (title, client, start, end) => {
      const result = await api("/api/todos", "POST", { title, client, status: "execution", date: "2032-03-18", start, end, assigneeIds: ["ibro"], syncUser: "ibro" });
      assert.equal(result.status, 200, JSON.stringify(result.data));
      return result.data.todos.find(t => t.title === title);
    };
    const first = await create("Bulk selected", "Source", "08:00", "09:00");
    const unselected = await create("Bulk unselected", "Source", "09:00", "10:00");
    let target = await create("Target existing", "Target", "23:00", "24:00");
    assert.equal(target.end, "24:00");
    const overlap = await api("/api/todos", "POST", { title: "Overlap", client: "Target", status: "execution", date: "2032-03-18", start: "23:30", end: "24:00", assigneeIds: ["ibro"], syncUser: "ibro" });
    assert.equal(overlap.status, 200);
    assert.equal(overlap.data.todos.find(t => t.title === "Overlap").end, "24:00");
    target = (await api(`/api/todos/${target.id}`)).data.todo;
    const move = await api("/api/todos/bulk-client", "POST", { eventIds: [first.assignmentGroupId || first.id], clientId: target.clientId, sourceClientId: first.clientId });
    assert.equal(move.status, 200, JSON.stringify(move.data));
    assert.equal(move.data.todos.find(t => t.id === first.id).clientId, target.clientId);
    assert.equal(move.data.todos.find(t => t.id === unselected.id).clientId, unselected.clientId);
    const { history, revisionHistory, ...listFields } = target;
    assert.deepEqual(move.data.todos.find(t => t.id === target.id), { ...listFields, historyDeferred: true });
    assert.deepEqual((await api(`/api/todos/${target.id}`)).data.todo, target);
    const undo = async () => {
      const journal = await api("/api/undo-journal");
      const action = journal.data.actions.find(a => a.canUndo);
      assert.match(action.action, /paketno/);
      const result = await api(`/api/undo-journal/${action.id}`, "POST", { confirm: true });
      assert.equal(result.status, 200, JSON.stringify(result.data));
    };
    await undo();
    assert.equal((await api(`/api/todos/${first.id}`)).data.todo.clientId, first.clientId);
    assert.deepEqual((await api(`/api/todos/${target.id}`)).data.todo, target);
    const adhoc = await api("/api/todos/bulk-client", "POST", { eventIds: [first.assignmentGroupId || first.id], clientName: "New adhoc target", sourceClientId: first.clientId });
    assert.equal(adhoc.status, 200, JSON.stringify(adhoc.data));
    assert.equal(adhoc.data.client.name, "New adhoc target");
    assert.ok(adhoc.data.client.clientId);
    await undo();
    assert.equal((await api(`/api/todos/${first.id}`)).data.todo.clientId, first.clientId);
    const stale = await api("/api/todos/bulk-client", "POST", { eventIds: [first.assignmentGroupId || first.id], clientName: "Must not exist", sourceClientId: target.clientId });
    assert.equal(stale.status, 409);
    const clients = await api("/api/clients");
    assert.ok(!clients.data.clients.some(c => ["Must not exist", "New adhoc target"].includes(c.name)));
    const billed = await api("/api/client-bills", "POST", { clientId: first.clientId, eventIds: [first.assignmentGroupId || first.id] });
    assert.equal(billed.status, 201, JSON.stringify(billed.data));
    const locked = await api("/api/todos/bulk-client", "POST", { eventIds: [first.assignmentGroupId || first.id], clientName: "Locked target" });
    assert.equal(locked.status, 409);
  } finally { await app.stop(); }
});

test("API zavrne vpis ur brez stranke tudi pri urejanju in spremembi opravila v ure", { timeout: 30_000 }, async () => {
  const app = await startIsolatedTestApp();
  try {
    for (const userId of ["bojan", "ibro"]) {
      const login = await fetch(`${app.baseUrl}/api/test-login`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, password: TEST_PASSWORD })
      });
      assert.equal(login.status, 200);
      const session = await login.json();
      const headers = {
        "Content-Type": "application/json",
        Cookie: login.headers.get("set-cookie").split(";", 1)[0],
        "X-CSRF-Token": session.csrfToken
      };
      const api = async (pathname, method, body) => {
        const response = await fetch(`${app.baseUrl}${pathname}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: response.status, data: await response.json() };
      };
      const base = { title: `Delo ${userId}`, date: "2032-02-12", endDate: "2032-02-12", start: "08:00", end: "09:00", syncUser: userId, assigneeIds: [userId] };
      for (const status of ["execution", "drive", "purchase"]) {
        for (const client of ["", "   "]) {
          const rejected = await api("/api/todos", "POST", { ...base, status, client, clientId: "" });
          assert.equal(rejected.status, 400, JSON.stringify(rejected.data));
          assert.equal(rejected.data.error, "Za vpis ur izberi stranko.");
        }
        const fake = await api("/api/todos", "POST", { ...base, status, clientId: "neobstojeca-stranka" });
        assert.equal(fake.status, 400, JSON.stringify(fake.data));
      }
      const valid = await api("/api/todos", "POST", { ...base, status: "execution", client: `Ad hoc ${userId}` });
      assert.equal(valid.status, 200, JSON.stringify(valid.data));
      const saved = valid.data.todos.find((todo) => todo.title === base.title);
      assert.ok(saved.clientId, "Ad hoc stranka se mora še vedno razrešiti in shraniti.");
      const before = await api(`/api/todos/${saved.id}`, "GET");
      const cleared = await api(`/api/todos/${saved.id}`, "PUT", { ...saved, assigneeIds: [userId], client: " ", clientId: "" });
      assert.equal(cleared.status, 400);
      assert.equal(cleared.data.error, "Za vpis ur izberi stranko.");
      const after = await api(`/api/todos/${saved.id}`, "GET");
      assert.deepEqual(after.data.todo, before.data.todo, "Zavrnjeno urejanje ne sme spreminjati obstoječega vpisa.");

      const planned = await api("/api/todos", "POST", { ...base, title: `Plan ${userId}`, start: "", end: "", status: "open" });
      assert.equal(planned.status, 200, JSON.stringify(planned.data));
      const task = planned.data.todos.find((todo) => todo.title === `Plan ${userId}`);
      const converted = await api(`/api/todos/${task.id}`, "PUT", { ...task, assigneeIds: [userId], status: "execution", start: "09:00", end: "10:00" });
      assert.equal(converted.status, 400);
      assert.equal(converted.data.error, "Za vpis ur izberi stranko.");
      const unchanged = await api(`/api/todos/${task.id}`, "GET");
      assert.equal(unchanged.data.todo.status, "open");

      // Separate work, driving, procurement and meal entries may all share a time.
      for (const status of ["execution", "drive", "purchase", "meal"]) {
        const entry = { ...base, status, title: "Sočasno " + status, client: saved.client, clientId: saved.clientId };
        for (const invalid of [{ end: "" }, { end: "12:65" }, { hoursNeedsReview: true }]) {
          const rejected = await api("/api/todos", "POST", { ...entry, ...invalid });
          assert.equal(rejected.status, 400, JSON.stringify(rejected.data));
        }
        const parallel = await api("/api/todos", "POST", entry);
        assert.equal(parallel.status, 200, JSON.stringify(parallel.data));
        const sameSlot = parallel.data.todos.filter(t => t.syncUser === userId && t.date === base.date && t.start === base.start && t.end === base.end);
        assert.equal(sameSlot.filter(t => t.status === status).length, status === "execution" ? 2 : 1);
      }
      const meal = await api("/api/todos", "POST", { ...base, status: "meal", start: "12:00", end: "12:30" });
      assert.equal(meal.status, 200, JSON.stringify(meal.data));
      assert.equal(meal.data.todos.find((todo) => todo.status === "meal" && todo.syncUser === userId).clientId, "");
    }
  } finally {
    await app.stop();
  }
});
