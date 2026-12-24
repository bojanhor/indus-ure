const { test, expect } = require('@playwright/test');
const { TEST_PASSWORD, startIsolatedTestApp } = require('./test-app.cjs');
test.use({ serviceWorkers: 'block', hasTouch: true });
let app;
test.beforeEach(async () => { app = await startIsolatedTestApp(); });
test.afterEach(async () => { await app?.stop(); });
async function login(page, worker = 'bojan') {
  await page.goto(app.baseUrl);
  await page.locator('#localTestUser').selectOption(worker);
  await page.locator('#localTestPassword').fill(TEST_PASSWORD);
  await page.locator('#localTestLoginBtn').click();
  await expect(page.locator('#app')).toBeVisible();
  await page.waitForLoadState('networkidle');
}
const api = (page, url, method = 'GET', data) => page.evaluate(async ({ url, method, data }) => {
  try { return { result: await windowApi(), status: 200 }; }
  catch (error) { return { status: error.status, error: error.message }; }
  function windowApi() { return api(url, { method, ...(data && { body: JSON.stringify(data) }) }); }
}, { url, method, data });
const move = (page, sourceId, targetGroupId, fromGroupId = '') => api(page, '/api/todos/reorder', 'POST', { sourceId, targetGroupId, fromGroupId, placement: 'after' });
async function seed(page) {
  const { result } = await api(page, '/api/clients', 'POST', { name: 'Skupine preizkus' });
  for (const todo of [
    { title: 'Samo Bojan', assigneeIds: ['bojan'], date: '2026-11-20', urgent: true },
    { title: 'Samo Ibro', assigneeIds: ['ibro'], date: '2026-11-20' },
    { title: 'Samostojno', assigneeIds: ['bojan'] },
    { title: 'Ne sodi v skupino', assigneeIds: ['ibro'], date: '2026-11-20', status: 'execution', syncUser: 'ibro', start: '08:00', end: '09:00' }
  ]) {
    const created = await api(page, '/api/todos', 'POST', { status: 'open', clientId: result.client.clientId, client: result.client.name, ...todo });
    expect(created.status).toBe(200);
  }
  const snapshot = (await api(page, '/api/bootstrap')).result;
  await page.evaluate(snapshot => { applyBootstrapSnapshot(snapshot); setWorkContext('admin'); setView('todos'); }, snapshot);
  return Object.fromEntries(snapshot.todos.map(todo => [todo.title, todo]));
}
async function reload(page) {
  const snapshot = (await api(page, '/api/bootstrap')).result;
  await page.evaluate(snapshot => { applyBootstrapSnapshot(snapshot); render(); }, snapshot);
}
async function effectiveDates(page, members) {
  return page.evaluate(ids => ids.map(id => {
    const todo = state.todos.find(item => item.id === id);
    return taskGroupUi.calendarProjection(todo).date || '';
  }), members.map(todo => todo.id));
}
async function assignGroupDate(page, group, date) {
  await page.locator(`.task-group-card[data-task-group-id="${group.id}"] .task-group-edit`).click();
  await page.locator('#taskGroupDate').fill(date);
  await page.locator('#taskGroupDate').dispatchEvent('change');
  await expect(page.locator('#taskGroupEndDate')).toHaveValue(date);
  await page.locator('#saveTaskGroup').click();
}
async function chooseGroupTime(page, hour, minute) {
  const picker = page.locator('#taskGroupQuickTimePicker');
  await picker.locator(`[data-time-picker-hour="${hour}"]`).click();
  await picker.locator(`[data-time-picker-minute="${minute}"]`).click();
}
test('boss loads task history only on expansion and browses both ways without collapsing it', async ({ page }) => {
  await login(page);
  const { Samostojno: todo } = await seed(page);
  const endpoint = '/api/todos/' + todo.id;
  const title = 'Posodobljeno opravilo QA';
  const updated = await api(page, endpoint, 'PUT', { ...todo, title, assigneeIds: ['bojan'] });
  expect(updated.status, updated.error).toBe(200);

  const historyUrl = endpoint + '/history';
  const requests = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === historyUrl) requests.push(request.method());
  });
  const { result: snapshot } = await api(page, '/api/bootstrap');
  expect(snapshot.todos.find(item => item.id === todo.id)).toMatchObject({ title });
  for (const item of snapshot.todos) {
    expect(item).not.toHaveProperty('history');
    expect(item).not.toHaveProperty('revisionHistory');
  }
  await page.evaluate(snapshot => { applyBootstrapSnapshot(snapshot); render(); }, snapshot);
  await page.locator('#todoItems').getByRole('button', { name: 'Uredi opravilo: ' + title, exact: true }).click();
  await expect(page.locator('#todoFormTask')).toHaveValue(title);
  const audit = page.locator('#todoFormAudit');
  const details = audit.locator('details');
  const summary = details.locator('summary');
  await expect(summary).toBeVisible();
  await expect(details).toHaveJSProperty('open', false);
  expect(requests).toEqual([]);

  const response = page.waitForResponse(r => new URL(r.url()).pathname === historyUrl && r.request().method() === 'GET');
  await summary.click();
  expect((await response).status()).toBe(200);
  const events = audit.locator('.todo-form-activity-events');
  await expect(events).toBeVisible();
  await expect(events).toContainText('spremenjeno opravilo');
  await audit.locator('[data-todo-history-nav="-1"]').click();
  await expect(details).toHaveJSProperty('open', true);
  const preview = audit.locator('.todo-history-preview');
  await expect(preview).toBeVisible();
  await expect(preview).toContainText(todo.title);
  await audit.locator('[data-todo-history-nav="1"]').click();
  await expect(details).toHaveJSProperty('open', true);
  await expect(preview).toHaveCount(0);
  await expect(audit.locator('.todo-history-navigation')).toContainText('Trenutno stanje');
  await expect(page.locator('#todoFormTask')).toHaveValue(title);
  expect(requests).toEqual(['GET']);
});

test('undated board hides dated groups and their members without flattening undated groups', async ({ page }) => {
  await login(page);
  const todos = await seed(page);
  const dated = (await api(page, '/api/task-groups', 'POST', { title: 'Skupina ima datum', date: '2026-12-10' })).result;
  const undated = (await api(page, '/api/task-groups', 'POST', { title: 'Skupina je brez datuma' })).result;
  expect((await move(page, todos.Samostojno.id, dated.id)).status).toBe(200);
  expect((await move(page, todos['Samo Bojan'].id, undated.id)).status).toBe(200);
  const untimed = await api(page, '/api/todos', 'POST', {
    title: 'Naroči kontaktor QA', status: 'open', assigneeIds: ['bojan'], targetTaskGroupId: undated.id
  });
  expect(untimed.status).toBe(200);
  await reload(page);
  const board = page.locator('#todoItems');
  const onlyUndated = board.locator(`[data-task-group-id="${undated.id}"]`);
  await page.locator('#todoSortMode').selectOption('manual_undated');
  await expect(board).not.toContainText('Skupina ima datum');
  await expect(board).not.toContainText('Samostojno');
  await expect(onlyUndated).not.toContainText('Samo Bojan');
  await expect(onlyUndated).toContainText('Naroči kontaktor QA');
  await expect(onlyUndated.locator('.todo-ordering-chip')).toHaveCSS('background-color', 'rgb(255, 184, 120)');
  await page.locator('#todoSortMode').selectOption('manual');
  await expect(board.locator(`[data-task-group-id="${dated.id}"]`)).toContainText('Samostojno');
  await expect(onlyUndated).toContainText('Samo Bojan');
});

test('a visible urgent member marks its group without changing the saved group priority', async ({ page, browser }, info) => {
  const date = '2026-11-20', monday = '2026-11-23', title = 'Skupina za rdečo oznako';
  const red = 'rgb(217, 48, 37)';
  const showMonth = page => page.evaluate(date => {
    state.current = parseDate(date);
    state.calendarBrowseMonth = true;
    setView('calendar');
  }, date);
  await login(page);
  const todos = await seed(page);
  const { result: created } = await api(page, '/api/task-groups', 'POST', { title, date });
  const path = '/api/task-groups/' + created.id;
  const initial = (await api(page, path)).result.group;
  const headSelector = `#todoItems [data-task-group-id="${created.id}"] .task-group-head`;
  const monthSelector = `[data-calendar-group-id="${created.id}"]`;
  expect((await move(page, todos['Samo Bojan'].id, created.id)).status).toBe(200);
  expect((await move(page, todos['Samo Ibro'].id, created.id)).status).toBe(200);
  await reload(page);
  const head = page.locator(headSelector);
  await expect(head).toHaveCSS('border-left-color', red);
  await expect(head).toContainText('Skupina vsebuje nujno opravilo');
  const search = page.locator('#clientSearch');
  await search.fill(title);
  await expect(page.locator(`[data-search-group-id="${created.id}"] .search-task-group-header`)).toHaveCSS('border-left-color', red);
  await page.getByRole('button', { name: 'Zapri iskanje' }).click();
  await showMonth(page);
  const monthStart = page.locator(`.day[data-date="${date}"] ${monthSelector}`);
  await expect(monthStart).toHaveCSS('border-left-color', red);
  await expect(monthStart).toHaveAttribute('aria-label', /^Skupina vsebuje nujno opravilo;/);
  await monthStart.scrollIntoViewIfNeeded();
  const toggle = page.getByRole('button', { name: `Prikaži opravila v skupini: ${title}` });
  await toggle.click();
  const panel = page.getByRole('group', { name: `Opravila v skupini: ${title}`, exact: true });
  const nested = panel.getByRole('button', { name: /Samo Bojan/ });
  for (const card of [monthStart, nested]) {
    await expect(card).toHaveCSS('border-left-color', red);
    expect(await card.evaluate(node => {
      const stripe = getComputedStyle(node, '::before');
      return [stripe.backgroundColor, stripe.height];
    })).toEqual([red, '3px']);
  }
  expect(await panel.getByRole('button', { name: /Samo Ibro/ }).evaluate(node => getComputedStyle(node, '::before').content)).toBe('none');
  await page.screenshot({ path: info.outputPath('month-group-with-urgent-member.png') });
  await page.evaluate(date => openDayTimeline(date), date);
  await expect(page.locator('#dayAllDayItems .task-group-cal')).toHaveCSS('border-left-color', red);
  await page.locator('#closeDayTimeline').click();
  await expect(page.locator('#dayTimelineDialog')).toBeHidden();
  await page.evaluate(() => { state.calendarWorkerIds = ['ibro']; renderMonth(); });
  await expect(monthStart).toBeVisible();
  await expect(monthStart).not.toHaveClass(/\burgent\b/);
  await page.evaluate(() => { state.calendarWorkerIds = null; renderMonth(); });

  const workerContext = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const worker = await workerContext.newPage();
    await login(worker, 'ibro');
    const workerHead = worker.locator(headSelector);
    await expect(workerHead).toBeVisible();
    await expect(workerHead).not.toHaveClass(/\burgent\b/);
    await showMonth(worker);
    await expect(worker.locator(monthSelector)).toBeVisible();
    await expect(worker.locator(monthSelector)).not.toHaveClass(/\burgent\b/);
  } finally { await workerContext.close(); }

  const stored = (await api(page, path)).result.group;
  expect(stored).toMatchObject({ urgent: false, sharedManualBucket: initial.sharedManualBucket });
  expect((await api(page, path, 'PUT', { ...stored, endDate: monday })).status).toBe(200);
  await reload(page);
  await expect(monthStart).toHaveClass(/\bis-span-start\b/);
  const span = page.locator(`.day[data-date="${monday}"] ${monthSelector}`);
  await expect(span).toHaveClass(/\burgent\b/);
  expect(await span.evaluate(node => getComputedStyle(node, '::before').backgroundColor)).toBe(red);
  expect((await move(page, todos['Samo Bojan'].id, '', created.id)).status).toBe(200);
  await reload(page);
  await expect(monthStart).toBeVisible();
  await expect(monthStart).not.toHaveClass(/\burgent\b/);
  const withoutUrgent = (await api(page, path)).result.group;
  expect(withoutUrgent.urgent).toBe(false);
  expect((await api(page, path, 'PUT', { ...withoutUrgent, urgent: true })).status).toBe(200);
  await reload(page);
  await expect(monthStart).toHaveCSS('border-left-color', red);
  await expect(monthStart).toHaveAttribute('aria-label', /^Nujna skupina;/);
});

test('chooser remembers five groups, keeps editor changes and lets the boss choose a group owner', async ({ page, context }) => {
  await login(page);
  const todos = await seed(page);
  const groups = [];
  for (const name of ['Žito', 'Brez', 'Cesta', 'Delo', 'Elektrika', 'Franc']) {
    const res = await api(page, '/api/task-groups', 'POST', { title: name });
    expect(res.status, res.error).toBe(200);
    groups.push(res.result.id);
  }
  const denied = await context.request.post(app.baseUrl + '/api/test-login', { data: { userId: 'ibro', password: TEST_PASSWORD } });
  expect(denied.ok()).toBeTruthy();
  expect((await api(page, '/api/task-groups', 'POST', { title: 'Ne sme uspeti', ownerId: 'bojan' })).status).toBe(403);
  expect((await context.request.post(app.baseUrl + '/api/test-login', { data: { userId: 'bojan', password: TEST_PASSWORD } })).ok()).toBeTruthy();
  await reload(page);
  await page.getByRole('button', { name: 'Uredi opravilo: Samostojno', exact: true }).click();
  await expect(page.locator('#todoGroupEditorButton')).toBeEnabled();
  await page.locator('#todoFormNotes').fill('Neshranjen opis');
  for (const id of [...groups, '']) {
    await page.locator('#todoGroupEditorButton').click();
    const chooser = page.locator('#todoGroupDropDialog');
    await expect(chooser).toBeVisible();
    if (id) {
      await page.locator('#todoGroupDropChoice').selectOption(id);
      await page.locator('#todoGroupDropSave').click();
    } else {
      const recent = chooser.locator('optgroup[label="Nazadnje uporabljene"] option');
      // The current group is omitted; already five used, including it.
      await expect(recent).toHaveText(['Elektrika', 'Delo', 'Cesta', 'Brez']);
      await page.locator('#todoGroupDropSearch').fill('zito');
      await expect(chooser.locator('select option').filter({ hasText: 'Žito' })).toHaveCount(1);
      await page.locator('#todoGroupDropRemove').click();
    }
    await expect(chooser).toBeHidden();
    await expect(page.locator('#todoFormNotes')).toHaveValue('Neshranjen opis');
  }
  await page.locator('#closeTodoDialog').click();
  if (await page.locator('#appConfirmDialog').isVisible()) await page.locator('#appConfirmAccept').click();
  await page.locator('#newTaskGroup').click();
  await page.locator('#taskGroupOwner').selectOption('ibro');
  await page.locator('#taskGroupForm [name="title"]').fill('Ibrova prazna skupina');
  await page.locator('#saveTaskGroup').click();
  await expect(page.locator('#taskGroupDialog')).toBeHidden();
  const snapshot = (await api(page, '/api/task-groups')).result;
  expect(snapshot.taskGroups.find(g => g.title === 'Ibrova prazna skupina')).toMatchObject({ ownerId: 'ibro', eventIds: [] });
  expect(snapshot.taskGroups.find(g => g.id === groups.at(-1)).eventIds).not.toContain(todos.Samostojno.assignmentGroupId);
});

test('moving an open shared task to a dated group keeps unsaved notes and hours on the new day', async ({ page }) => {
  await login(page);
  await seed(page);
  const date = '2026-11-28', title = 'Skupna montaža';
  const { result: group } = await api(page, '/api/task-groups', 'POST', { title: 'Termin montaže', date });
  const created = await api(page, '/api/todos', 'POST', {
    title, status: 'open', date: '2026-11-22', start: '08:30', end: '10:00', assigneeIds: ['bojan', 'ibro']
  });
  expect(created.status).toBe(200);
  await reload(page);
  await page.getByRole('button', { name: 'Uredi opravilo: ' + title, exact: true }).first().click();
  await page.locator('#todoFormNotes').fill('Ne pozabi materiala');
  await page.locator('#todoGroupEditorButton').click();
  await page.locator('#todoGroupDropChoice').selectOption(group.id);
  await page.locator('#todoGroupDropSave').click();
  await expect(page.locator('#todoGroupDropDialog')).toBeHidden();
  await expect(page.locator('#todoFormDate')).toHaveValue(date);
  await expect(page.locator('#todoFormNotes')).toHaveValue('Ne pozabi materiala');
  await page.locator('#saveTodoDialog').click();
  await expect(page.locator('#todoDialog')).toBeHidden();
  const saved = (await api(page, '/api/bootstrap')).result;
  const copies = saved.todos.filter(todo => todo.title === title);
  expect(copies).toHaveLength(2);
  for (const copy of copies) expect(copy).toMatchObject({ date, endDate: date, start: '08:30', end: '10:00', notes: 'Ne pozabi materiala' });
  expect(saved.taskGroups.find(g => g.id === group.id).eventIds).toEqual([copies[0].assignmentGroupId]);
});

test('add from an open group, verify inherited dates and detach by changing the date in the editor', async ({ page }) => {
  const date = '2026-11-25', next = '2026-11-26', separate = '2026-11-27';
  await login(page);
  const todos = await seed(page);
  const { result: created } = await api(page, '/api/task-groups', 'POST', { title: 'Termin preizkus', date });
  await move(page, todos['Samo Ibro'].id, created.id);
  await reload(page);
  await page.evaluate(id => taskGroupUi.open(id), created.id);
  await page.locator('#addTaskGroupMember').click();
  await page.locator('#todoGroupDropSearch').fill('samostojno');
  await page.getByRole('button', { name: 'Izberi opravilo: Samostojno', exact: true }).click();
  await page.locator('#todoGroupDropSave').click();
  await expect(page.locator('#todoGroupDropDialog')).toBeHidden();
  await expect(page.locator('#taskGroupForm [name="title"]')).toHaveValue('Termin preizkus');
  expect((await api(page, '/api/task-groups/' + created.id)).result.group.eventIds).toContain(todos.Samostojno.assignmentGroupId);
  await page.locator('#closeTaskGroup').click();
  const group = (await api(page, '/api/task-groups/' + created.id)).result.group;
  expect((await api(page, '/api/task-groups/' + created.id, 'PUT', { ...group, date: next, endDate: next })).status).toBe(200);
  await reload(page);
  await page.evaluate(date => { state.current = parseDate(date); state.calendarBrowseMonth = true; setView('calendar'); }, next);
  const groupCard = page.locator(`.day[data-date="${next}"] [data-calendar-group-id="${created.id}"]`);
  await expect(groupCard).toBeVisible();
  await expect(page.locator('#calendar .day-todo').filter({ hasText: 'Samostojno' })).toHaveCount(0);
  await expect(page.locator('#calendar .day-todo').filter({ hasText: 'Samo Ibro' })).toHaveCount(0);
  await expect(page.locator('#calendar .day-todo').filter({ hasText: 'Samo Bojan' })).toBeVisible();
  await page.evaluate(date => openDayTimeline(date), next);
  await expect(page.locator('#dayTimelineDialog .day-all-day-item').getByText('Samostojno')).toBeVisible();
  await page.locator('#closeDayTimeline').click();
  const day = page.locator(`#calendar .day[data-date="${next}"]`);
  await day.locator('.month-group-toggle').click();
  const groupEvent = day.locator('.month-group-members button').filter({ hasText: 'Samostojno' });
  await expect(groupEvent).toBeVisible();
  await expect(day.locator('.month-group-members button').filter({ hasText: 'Samo Ibro' })).toBeVisible();
  await expect(day.locator('.month-group-members .day-todo-time-part')).toHaveCount(0);
  await groupEvent.click();
  await expect(page.locator('#todoFormDate')).toHaveValue(next);
  expect(await effectiveDates(page, [todos.Samostojno, todos['Samo Ibro']])).toEqual([next, next]);
  await page.locator('#todoFormDate').fill(separate);
  await page.locator('#todoFormDate').dispatchEvent('change');
  await page.locator('#saveTodoDialog').click();
  await expect(page.locator('#todoDialog')).toBeHidden();
  expect((await api(page, '/api/task-groups/' + created.id)).result.group.eventIds).not.toContain(todos.Samostojno.assignmentGroupId);
  await expect(page.locator(`.day[data-date="${separate}"] .day-todo`).filter({ hasText: 'Samostojno' })).toBeVisible();
});

test('create a new event from an existing group and save membership in the same request', async ({ page }) => {
  const date = '2026-11-25';
  await login(page);
  const { result: group } = await api(page, '/api/task-groups', 'POST', { title: 'Skupina za nov dogodek', date });
  await reload(page);
  await page.evaluate(id => taskGroupUi.open(id), group.id);
  const groupDraft = page.locator('#taskGroupForm [name="description"]');
  await groupDraft.fill('Neshranjen opis skupine');
  const addNew = page.locator('#taskGroupDialog .modal-head').getByRole('button', { name: 'Dodaj nov dogodek v skupino', exact: true });
  await expect(addNew).toHaveText('+');
  await addNew.click();
  const dialog = page.locator('#todoDialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#todoCreateGroupHint')).toHaveText('Nov dogodek v skupini: Skupina za nov dogodek');
  await expect(dialog.locator('#todoCreationTabs')).toBeHidden();
  await expect(dialog.locator('#todoFormDate')).toHaveValue(date);
  await dialog.locator('#todoFormTask').fill('Novi član skupine');
  await dialog.locator('#todoFormAssignees input[value="bojan"]').check();
  const request = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/todos'));
  await dialog.locator('#saveTodoDialog').click();
  const payload = (await request).postDataJSON();
  expect(payload.targetTaskGroupId).toBe(group.id);
  await expect(dialog).toBeHidden();
  await expect(groupDraft).toHaveValue('Neshranjen opis skupine');
  await page.locator('#closeTaskGroup').click();
  const read = await api(page, '/api/todos');
  const event = read.result.todos.find(todo => todo.title === 'Novi član skupine');
  await reload(page);
  expect(await effectiveDates(page, [event])).toEqual([date]);
  const { result } = await api(page, '/api/task-groups/' + group.id);
  expect(result.group.eventIds).toEqual([event.assignmentGroupId]);
  expect(result.group.dateFollowerIds).toEqual([event.assignmentGroupId]);
  const retry = await api(page, '/api/todos', 'POST', payload);
  expect(retry.result.idempotent).toBe(true);
  expect(retry.result.todos.filter(todo => todo.title === event.title)).toHaveLength(1);
  const missing = await api(page, '/api/todos', 'POST', { ...payload, clientMutationId: undefined, targetTaskGroupId: 'missing', title: 'Neveljavna skupina' });
  expect(missing.status).toBe(404);
  expect((await api(page, '/api/todos')).result.todos.some(todo => todo.title === 'Neveljavna skupina')).toBe(false);
});

test('save without closing uses the current group date even when another tab moved the group', async ({ page }) => {
  await login(page);
  const date = '2026-11-25', moved = '2026-11-26';
  const { result } = await api(page, '/api/task-groups', 'POST', { title: 'Skupina na terenu', date });
  const group = result.taskGroups.find(g => g.id === result.id);
  await reload(page);
  await page.evaluate(id => taskGroupUi.open(id), group.id);
  await page.locator('#createTaskGroupTodo').click();
  await page.locator('#todoFormTask').fill('Novi termin');
  await page.locator('#todoFormAssignees input[value="bojan"]').check();
  await expect(page.locator('#todoFormDate')).toHaveValue(date);
  const update = await api(page, '/api/task-groups/' + group.id, 'PUT', { ...group, date: moved, endDate: moved });
  expect(update.status).toBe(200);
  await page.locator('#saveTodoWithoutClosing').click();
  await expect(page.locator('#todoFormDate')).toHaveValue(moved);
  await expect(page.locator('#todoFormEndDate')).toHaveValue(moved);
  await expect(page.locator('#todoFormId')).not.toHaveValue('');
  await page.locator('#todoFormNotes').fill('Dodatna opomba');
  await page.locator('#saveTodoDialog').click();
  await expect(page.locator('#todoDialog')).toBeHidden();
  await expect.poll(async () => (await api(page, '/api/todos')).result.todos
    .filter(t => t.title === 'Novi termin').map(t => [t.date, t.notes])).toEqual([[moved, 'Dodatna opomba']]);
});

test('mobile group member picker shows searchable event rows and confirms the selected task', async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await login(page);
  const todos = await seed(page);
  const source = (await api(page, '/api/task-groups', 'POST', { title: 'Izvorna skupina', date: '2026-12-04' })).result;
  const target = (await api(page, '/api/task-groups', 'POST', { title: 'Ciljna skupina' })).result;
  expect((await move(page, todos.Samostojno.id, source.id)).status).toBe(200);
  expect((await move(page, todos['Samo Bojan'].id, target.id)).status).toBe(200);
  await reload(page);
  await page.evaluate(id => taskGroupUi.open(id), target.id);
  const header = page.locator('#taskGroupDialog .modal-head');
  const addExisting = header.getByRole('button', { name: 'Dodaj obstoječe opravilo v skupino', exact: true });
  await expect(addExisting.locator('svg circle')).toHaveCount(1);
  await expect(header.getByRole('button', { name: 'Dodaj nov dogodek v skupino' })).toBeVisible();
  await expect(header.getByRole('button', { name: 'Zapri skupino' })).toBeInViewport();
  await addExisting.tap();

  const picker = page.locator('#todoGroupDropDialog');
  const results = picker.getByRole('group', { name: 'Zadetki iskanja opravil' });
  const input = picker.getByRole('searchbox', { name: 'Išči opravilo' });
  const save = picker.getByRole('button', { name: 'Dodaj v skupino', exact: true });
  const row = results.getByRole('button', { name: 'Izberi opravilo: Samostojno', exact: true });
  await expect(picker.locator('select:visible')).toHaveCount(0);
  await expect(results).toBeVisible();
  expect(await picker.evaluate(dialog => {
    const box = dialog.getBoundingClientRect();
    return ['#todoGroupDropClose', '#todoGroupDropSearch', '#todoGroupDropResults'].every(selector => {
      const rect = dialog.querySelector(selector).getBoundingClientRect();
      return rect.left >= box.left && rect.right <= box.right && rect.right <= innerWidth;
    });
  })).toBe(true);
  await expect(row.locator('.search-result-date')).toHaveText('4. 12. 2026');
  await expect(row.locator('.day-todo-worker-name')).toHaveText('Bojan');
  await expect(row.locator('.day-todo-worker .avatar')).toBeVisible();
  await expect(results).not.toContainText('Samo Bojan');
  await expect(results).not.toContainText('Ne sodi v skupino');
  await expect(save).toBeDisabled();
  await input.fill('skupine preizkus');
  await expect(row.locator('.search-result-client')).toHaveText('Skupine preizkus');
  await row.tap();
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  await expect(save).toBeEnabled();
  expect((await api(page, '/api/task-groups/' + target.id)).result.group.eventIds).not.toContain(todos.Samostojno.assignmentGroupId);
  await input.fill('brez ustreznih zadetkov');
  await expect(results).toContainText('Ni zadetkov');
  await expect(save).toBeDisabled();
  await input.fill('samostojno');
  await expect(row).toHaveAttribute('aria-pressed', 'false');
  await row.press('Space');
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: info.outputPath('group-member-search-mobile.png') });
  const confirm = page.locator('#appConfirmDialog');
  await save.tap();
  await expect(confirm).toBeVisible();
  await expect(confirm.locator('#appConfirmMessage')).toContainText('iz skupine »Izvorna skupina« v skupino »Ciljna skupina«');
  await confirm.getByRole('button', { name: 'Prekliči', exact: true }).tap();
  await expect(confirm).toBeHidden();
  await expect(picker).toBeVisible();
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  expect((await api(page, '/api/task-groups/' + source.id)).result.group.eventIds).toContain(todos.Samostojno.assignmentGroupId);
  expect((await api(page, '/api/task-groups/' + target.id)).result.group.eventIds).not.toContain(todos.Samostojno.assignmentGroupId);
  await save.tap();
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Prestavi', exact: true }).tap();
  await expect(picker).toBeHidden();
  await expect(page.locator('#taskGroupDialog')).toBeVisible();
  expect((await api(page, '/api/task-groups/' + source.id)).result.group.eventIds).not.toContain(todos.Samostojno.assignmentGroupId);
  expect((await api(page, '/api/task-groups/' + target.id)).result.group.eventIds).toContain(todos.Samostojno.assignmentGroupId);
});

test('search retains the query and separates the group matches from standalone events', async ({ page }) => {
  await login(page);
  const todos = await seed(page);
  const { result: group } = await api(page, '/api/task-groups', 'POST', { title: 'Skupina Samo' });
  expect((await move(page, todos['Samo Ibro'].id, group.id)).status).toBe(200);
  await reload(page);
  const search = page.locator('#clientSearch');
  const panel = page.locator('#searchPanel');
  await search.fill('Samo');
  await expect(panel.locator('.search-task-group-members')).toContainText('Samo Ibro');
  await expect(panel.locator('.search-task-group + .search-section-divider + .result')).toContainText('Samo Bojan');
  for (const [label, worker] of [
    ['Odpri skupino: Skupina Samo', 'Ibro'],
    ['Odpri opravilo: Samo Ibro', 'Ibro'],
    ['Odpri opravilo: Samo Bojan', 'Bojan']
  ]) {
    const row = panel.getByRole('button', { name: label, exact: true });
    await expect(row.locator('.day-todo-worker-name')).toHaveText(worker);
    await expect(row.locator('.day-todo-worker .avatar')).toBeVisible();
  }
  await panel.getByRole('button', { name: 'Odpri opravilo: Samo Ibro' }).click();
  await expect(page.locator('#todoFormTask')).toHaveValue('Samo Ibro');
  await page.locator('#closeTodoDialog').click();
  await expect(search).toHaveValue('Samo');
  await expect(panel.getByRole('button', { name: 'Odpri opravilo: Samo Bojan' })).toBeVisible();
  await panel.getByRole('button', { name: 'Odpri skupino: Skupina Samo' }).click();
  await expect(page.locator('#taskGroupForm [name="title"]')).toHaveValue('Skupina Samo');
  await page.locator('#closeTaskGroup').click();
  await expect(search).toHaveValue('Samo');
});

test('search displays, sorts and filters group members by the same date as the editor', async ({ page }) => {
  await login(page);
  const date = '2026-12-04', movedDate = '2026-12-08', ownDate = '2026-11-26';
  const group = (await api(page, '/api/task-groups', 'POST', { title: 'Skupina z datumom', date })).result;
  const undatedGroup = (await api(page, '/api/task-groups', 'POST', { title: 'Skupina brez termina' })).result;
  const add = async (label, destination, date = '') => {
    const title = 'Termin QA ' + label;
    const created = await api(page, '/api/todos', 'POST', { title, date, status: 'open', assigneeIds: ['bojan'] });
    expect(created.status).toBe(200);
    const task = created.result.todos.find(todo => todo.title === title);
    expect((await move(page, task.id, destination.id)).status).toBe(200);
    return task;
  };
  const inherited = await add('podedovan', group);
  const overridden = await add('prejšnji', group, ownDate);
  const independent = await add('lasten', undatedGroup, ownDate);
  const undated = await add('nedatiran', undatedGroup);
  await reload(page);
  const panel = page.locator('#searchPanel');
  const search = page.locator('#clientSearch');
  const row = todo => panel.getByRole('button', { name: `Odpri opravilo: ${todo.title}`, exact: true });
  const dateLabel = todo => row(todo).locator('strong');
  const memberResults = panel.locator(`[data-search-group-id="${undatedGroup.id}"] .search-task-group-members .search-result-open`);
  await search.fill('Termin QA');
  await expect(dateLabel(inherited)).toHaveText('4. 12. 2026');
  await expect(dateLabel(overridden)).toHaveText('4. 12. 2026');
  await expect(dateLabel(independent)).toHaveText('26. 11. 2026');
  await expect(dateLabel(undated)).toHaveText('Brez datuma');
  await expect(memberResults.first()).toHaveAttribute('aria-label', `Odpri opravilo: ${independent.title}`);
  await row(inherited).click();
  await expect(page.locator('#todoFormDate')).toHaveValue(date);
  await page.locator('#closeTodoDialog').click();

  const hideDated = panel.getByRole('checkbox', { name: 'Skrij dogodke z datumom' });
  await hideDated.check();
  await expect(row(inherited)).toHaveCount(0);
  await expect(row(overridden)).toHaveCount(0);
  await expect(row(independent)).toHaveCount(0);
  await expect(row(undated)).toBeVisible();
  await hideDated.uncheck();

  const before = (await api(page, '/api/task-groups/' + group.id)).result.group;
  expect((await api(page, '/api/task-groups/' + group.id, 'PUT', { ...before, date: movedDate, endDate: movedDate })).status).toBe(200);
  await reload(page);
  await expect(dateLabel(inherited)).toHaveText('8. 12. 2026');
  await expect(dateLabel(overridden)).toHaveText('8. 12. 2026');
  await expect(dateLabel(independent)).toHaveText('26. 11. 2026');
  await row(overridden).click();
  await expect(page.locator('#todoFormDate')).toHaveValue(movedDate);
});

test('dated members keep separate month cards until changing their dates is confirmed in the group editor', async ({ page }) => {
  const firstDate = '2026-11-20', secondDate = '2026-11-27';
  await login(page);
  const todos = await seed(page);
  const { result } = await api(page, '/api/todos', 'POST', {
    title: 'Drug datum v skupini', status: 'open', date: secondDate, assigneeIds: ['bojan']
  });
  const second = result.todos.find(todo => todo.title === 'Drug datum v skupini');
  const { result: group } = await api(page, '/api/task-groups', 'POST', { title: 'Skupina brez datuma' });
  const members = [todos['Samo Ibro'], second, todos.Samostojno];
  for (const todo of members) expect((await move(page, todo.id, group.id)).status).toBe(200);
  await reload(page);
  const openMonth = () => page.evaluate(date => { state.current = parseDate(date); state.calendarBrowseMonth = true; setView('calendar'); }, firstDate);
  await openMonth();
  const firstCard = page.locator(`.day[data-date="${firstDate}"] .day-todo`).filter({ hasText: members[0].title });
  const secondCard = page.locator(`.day[data-date="${secondDate}"] .day-todo`).filter({ hasText: second.title });
  const groupCard = page.locator(`#calendar [data-calendar-group-id="${group.id}"]`);
  await expect(firstCard).toBeVisible();
  await expect(secondCard).toBeVisible();
  await expect(groupCard).toHaveCount(0);
  await expect(page.locator('#calendar .day-todo').filter({ hasText: todos.Samostojno.title })).toHaveCount(0);
  await page.evaluate(() => { state.todoSortMode = 'manual'; setView('todos'); });
  const boardGroup = page.locator(`.task-group-card[data-task-group-id="${group.id}"] .task-group-body`);
  for (const todo of members) await expect(boardGroup.getByText(todo.title, { exact: true })).toBeVisible();
  const savedGroup = (await api(page, '/api/task-groups/' + group.id)).result.group;
  expect(new Set(savedGroup.eventIds)).toEqual(new Set(members.map(todo => todo.assignmentGroupId)));
  const warning = page.locator('#appConfirmDialog');
  await assignGroupDate(page, group, firstDate);
  await expect(warning).toBeVisible();
  await expect(warning.locator('#appConfirmMessage')).toContainText(/datum/i);
  await warning.locator('#appConfirmCancel').click();
  await expect(warning).toBeHidden();
  await expect(page.locator('#taskGroupDialog')).toBeVisible();
  await expect(page.locator('#taskGroupDate')).toHaveValue(firstDate);
  expect((await api(page, '/api/task-groups/' + group.id)).result.group).toEqual(savedGroup);
  expect(await effectiveDates(page, members)).toEqual([firstDate, secondDate, '']);

  await page.locator('#saveTaskGroup').click();
  await expect(warning).toBeVisible();
  await warning.locator('#appConfirmAccept').click();
  await expect(page.locator('#taskGroupDialog')).toBeHidden();
  await reload(page);
  expect(await effectiveDates(page, members)).toEqual([firstDate, firstDate, firstDate]);
  await openMonth();
  await expect(groupCard).toBeVisible();
  await expect(firstCard).toHaveCount(0);
  await expect(secondCard).toHaveCount(0);
});

test('assigning a matching group date needs no confirmation and clearing it preserves member dates', async ({ page }) => {
  const date = '2026-11-20';
  await login(page);
  const todos = await seed(page);
  const members = [todos['Samo Ibro'], todos.Samostojno];
  const { result: group } = await api(page, '/api/task-groups', 'POST', { title: 'Brez spremembe dneva' });
  for (const todo of members) expect((await move(page, todo.id, group.id)).status).toBe(200);
  await reload(page);
  await page.locator('#todoSortMode').selectOption('manual');
  expect(await effectiveDates(page, members)).toEqual([date, '']);
  await assignGroupDate(page, group, date);
  await expect(page.locator('#taskGroupDialog')).toBeHidden();
  await expect(page.locator('#appConfirmDialog')).toBeHidden();
  await reload(page);
  expect(await effectiveDates(page, members)).toEqual([date, date]);

  await page.locator(`.task-group-card[data-task-group-id="${group.id}"] .task-group-edit`).click();
  await page.locator('#clearTaskGroupDate').click();
  await page.locator('#saveTaskGroup').click();
  await expect(page.locator('#taskGroupDialog')).toBeHidden();
  await reload(page);
  const saved = (await api(page, '/api/task-groups/' + group.id)).result.group;
  expect(saved.date).toBeFalsy();
  expect(new Set(saved.eventIds)).toEqual(new Set(members.map(todo => todo.assignmentGroupId)));
  expect(await effectiveDates(page, members)).toEqual([date, date]);

  const body = page.locator(`.task-group-card[data-task-group-id="${group.id}"] .task-group-body`);
  const member = body.getByRole('button', { name: 'Uredi opravilo: Samostojno', exact: true });
  await member.click();
  await page.locator('#todoFormDate').fill('2026-11-27');
  await page.locator('#todoFormDate').dispatchEvent('change');
  await page.locator('#saveTodoDialog').click();
  await expect(page.locator('#todoDialog')).toBeHidden();
  await reload(page);
  await expect(member).toBeVisible();
  expect(await effectiveDates(page, members)).toEqual([date, '2026-11-27']);
});

test('duplicate group names are rejected on creation, rename and atomic create-and-move', async ({ page }) => {
  await login(page);
  const todos = await seed(page);
  const create = (title, ownerId) => api(page, '/api/task-groups', 'POST', { title, ownerId });
  const responses = await Promise.all([create('Žito SK', 'bojan'), create('Z\u030CITO   sk', 'ibro')]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  const original = responses.find(response => response.status === 200).result.id;
  const other = (await create('Druga skupina', 'bojan')).result.id;
  const record = id => api(page, '/api/task-groups/' + id);
  const { result: { group } } = await record(other);
  const rejectedRename = await api(page, '/api/task-groups/' + other, 'PUT', { ...group, title: 'žito sk' });
  expect(rejectedRename.status).toBe(409);
  expect((await record(other)).result.group.title).toBe('Druga skupina');
  const source = todos.Samostojno;
  const rejectedMove = await api(page, '/api/todos/reorder', 'POST', {
    sourceId: source.id, fromGroupId: '', newGroupTitle: '  Žito sk  ', placement: 'after'
  });
  expect(rejectedMove.status).toBe(409);
  expect((await record(original)).result.group.eventIds).toEqual([]);
  expect((await api(page, '/api/task-groups')).result.taskGroups).toHaveLength(2);
});

test('month group opens the attribute form directly and the separate arrow shows clickable members', async ({ page }, info) => {
  const date = '2026-11-20';
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  const todos = await seed(page);
  const { result: group } = await api(page, '/api/task-groups', 'POST', { title: 'Razširljiva skupina', date, start: '10:30', end: '11:30' });
  for (const todo of [todos.Samostojno, todos['Samo Ibro']]) expect((await move(page, todo.id, group.id)).status).toBe(200);
  await reload(page);
  await page.evaluate(date => { state.current = parseDate(date); state.calendarBrowseMonth = true; setView('calendar'); }, date);
  const day = page.locator(`.day[data-date="${date}"]`);
  const card = day.locator(`[data-calendar-group-id="${group.id}"]`);
  const toggle = day.getByRole('button', { name: 'Prikaži opravila v skupini: Razširljiva skupina' });
  const panel = day.locator('.month-group-members');
  await expect(panel).toBeHidden();
  await toggle.tap();
  const expanded = day.getByRole('button', { name: 'Skrij opravila v skupini: Razširljiva skupina' });
  await expect(expanded).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.locator('.task-group-event-link')).toHaveCount(2);
  await expect(page.locator('#taskGroupDialog')).toBeHidden();
  await expect(page.locator('#calendar .day-todo:not(.task-group-event-link)').filter({ hasText: 'Samo Ibro' })).toHaveCount(0);
  const [buttonBox, cardBox, panelBox] = await Promise.all([expanded.boundingBox(), card.boundingBox(), panel.boundingBox()]);
  expect(buttonBox.x + buttonBox.width).toBeGreaterThan(cardBox.x + cardBox.width - 8);
  expect(panelBox.y).toBeGreaterThanOrEqual(cardBox.y + cardBox.height);
  expect(panelBox.x).toBeGreaterThan(cardBox.x);
  await page.screenshot({ path: info.outputPath('month-group-inline-phone.png') });
  await card.click({ position: { x: 12, y: 10 } });
  await expect(page.locator('#taskGroupDialog')).toBeVisible();
  await expect(page.locator('#taskGroupForm [name="title"]')).toHaveValue('Razširljiva skupina');
  await expect(page.locator('#taskGroupDate')).toHaveValue(date);
  await expect(page.locator('#taskGroupQuickTimeStart')).toHaveText('Od 10:30');
  await expect(page.locator('#saveTaskGroup')).toBeVisible();
  await expect(page.locator('#taskGroupDialog .task-group-event-link, #editTaskGroup')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('month-group-direct-editor.png') });
  await page.locator('#closeTaskGroup').click();
  await panel.getByRole('button', { name: /Samo Ibro/ }).tap();
  await expect(page.locator('#todoFormTask')).toHaveValue('Samo Ibro');
  await page.locator('#closeTodoDialog').click();
  await expect(panel).toBeVisible();
  await page.evaluate(() => { state.calendarWorkerIds = ['ibro']; renderMonth(); });
  await expect(panel.locator('.day-todo-title')).toHaveText(['Samo Ibro']);
  await expanded.press('Enter');
  await expect(panel).toBeHidden();
});

test('a calendar group member uses the same stacked card as a standalone task', async ({ page }) => {
  const date = '2026-11-20';
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  const group = (await api(page, '/api/task-groups', 'POST', { title: 'Postavitev kartic QA', date })).result;
  const options = { client: 'Testna stranka', assigneeIds: ['bojan'], status: 'open', date, start: '08:00', end: '09:30' };
  for (const [title, fields] of [['QA znotraj', { targetTaskGroupId: group.id }], ['QA zunaj', {}]]) {
    expect((await api(page, '/api/todos', 'POST', { ...options, ...fields, title })).status).toBe(200);
  }
  await reload(page);
  await page.evaluate(date => { state.current = parseDate(date); state.calendarBrowseMonth = true; setView('calendar'); }, date);
  const day = page.locator(`.day[data-date="${date}"]`);
  await day.getByRole('button', { name: 'Prikaži opravila v skupini: Postavitev kartic QA' }).tap();
  const member = day.locator('.task-group-event-link');
  const outside = day.getByRole('button', { name: /QA zunaj/ });
  await expect(member.locator('.day-todo-title')).toHaveText('QA znotraj');
  const inspectCard = card => card.evaluate(el => {
    const [top, client, title] = Array.from(el.children);
    const [a, b, c] = [top, client, title].map(row => row.getBoundingClientRect());
    return { rows: Array.from(el.children).map(row => row.className), stacked: b.top >= a.bottom && c.top >= b.bottom,
      client: client.textContent, names: Array.from(top.querySelectorAll('.day-todo-worker-name'), node => node.textContent),
      time: top.querySelector('.day-todo-time').textContent, font: getComputedStyle(title).fontSize,
      weight: getComputedStyle(title).fontWeight };
  });
  const [insideStyle, outsideStyle] = await Promise.all([inspectCard(member), inspectCard(outside)]);
  expect(insideStyle).toEqual(outsideStyle);
  expect(insideStyle).toMatchObject({ stacked: true, client: 'Testna stranka', names: ['Bojan'], time: '08:00–09:30' });
  await member.tap();
  await expect(page.locator('#todoFormTask')).toHaveValue('QA znotraj');
});

test('calendar drag highlights a closed group, waits to expand it and accepts a drop inside', async ({ page }) => {
  const date = '2026-11-26', groupDate = '2026-11-27';
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  const event = (await api(page, '/api/todos', 'POST', {
    title: 'QA za spust', status: 'open', assigneeIds: ['bojan'], date
  })).result.todos.find(todo => todo.title === 'QA za spust');
  const group = (await api(page, '/api/task-groups', 'POST', { title: 'Hover QA', date: groupDate })).result;
  await reload(page);
  await page.evaluate(date => { state.current = parseDate(date); state.calendarBrowseMonth = true; setView('calendar'); }, date);
  const card = page.getByRole('button', { name: /QA za spust/ });
  const target = page.locator(`.month-group[data-month-group-id="${group.id}"]`);
  const header = target.locator('.month-group-head');
  const panel = target.locator('.month-group-members');
  await header.scrollIntoViewIfNeeded();
  const point = async element => { const box = await element.boundingBox(); return [box.x + box.width / 2, box.y + box.height / 2]; };
  const moveOn = async element => page.mouse.move(...await point(element));
  const begin = async () => { await moveOn(card); await page.mouse.down(); await moveOn(header); };
  const contents = async () => (await api(page, `/api/task-groups/${group.id}`)).result.group.eventIds;

  await begin();
  await expect(target).toHaveClass(/month-group-hover-pending/);
  await expect(panel).toBeHidden();
  await page.mouse.up();
  expect(await contents()).toEqual([]);
  expect((await api(page, `/api/todos/${event.id}`)).result.todo.date).toBe(date);

  await begin();
  await expect(target).toHaveClass(/month-group-hover-pending/);
  await moveOn(card);
  await expect(target).not.toHaveClass(/month-drag-target/);
  await page.waitForTimeout(650);
  await expect(panel).toBeHidden();
  await page.mouse.up();

  await begin();
  await expect(panel).toBeVisible();
  await expect(target).toHaveClass(/month-drag-target/);
  await expect(target).not.toHaveClass(/month-group-hover-pending/);
  await moveOn(panel);
  await page.mouse.up();
  await expect(panel.getByRole('button', { name: /QA za spust/ })).toBeVisible();
  expect(await contents()).toEqual([event.assignmentGroupId]);
  await expect(target).not.toHaveClass(/month-drag-target/);
});

test('multi-day group can expand again on Monday without duplicating its list', async ({ page }, info) => {
  const date = '2026-11-20';
  await login(page);
  const todo = (await seed(page))['Samo Ibro'];
  const { result: group } = await api(page, '/api/task-groups', 'POST', { title: 'Večdnevna skupina', date, endDate: '2026-11-24' });
  expect((await move(page, todo.id, group.id)).status).toBe(200);
  await reload(page);
  await page.evaluate(date => { state.current = parseDate(date); state.calendarBrowseMonth = true; setView('calendar'); }, date);
  const start = page.locator('.day[data-date="2026-11-20"]');
  const monday = page.locator('.day[data-date="2026-11-23"]');
  const tuesday = page.locator('.day[data-date="2026-11-24"]');
  const open = day => day.getByRole('button', { name: 'Prikaži opravila v skupini: Večdnevna skupina' });
  await open(start).click();
  await expect(start.locator('.month-group-members')).toBeVisible();
  await open(monday).click();
  await expect(start.locator('.month-group-members')).toBeHidden();
  const panel = monday.locator('.month-group-members');
  await expect(panel.getByRole('button', { name: /Samo Ibro/ })).toBeVisible();
  await expect(page.locator('#calendar .month-group-members:not([hidden])')).toHaveCount(1);
  const segment = day => day.locator(`[data-calendar-group-id="${group.id}"]`);
  await expect.poll(async () => Math.abs((await segment(monday).boundingBox()).y - (await segment(tuesday).boundingBox()).y)).toBeLessThan(1);
  expect(await start.evaluate(day => day.scrollLeft)).toBe(0);
  expect(await monday.evaluate(day => day.scrollLeft)).toBe(0);
  await page.screenshot({ path: info.outputPath('month-group-inline-span.png') });
});

async function drag(page, source, target, pointer) {
  // A read-only sync can replace rows before the gesture has even begun.
  await expect(async () => {
    await source.scrollIntoViewIfNeeded({ timeout: 1500 });
    await target.evaluate(el => el.scrollIntoView({ block: 'center' }));
  }).toPass({ timeout: 5000 });
  const a = await source.boundingBox(), b = await target.boundingBox();
  const from = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
  // Aim at the visible left side of the row, away from the raised action tray.
  const to = { x: b.x + Math.min(40, b.width / 3), y: b.y + b.height / 2 };
  if (pointer === 'mouse') {
    await page.mouse.move(from.x, from.y); await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 5 }); await page.mouse.up();
  } else {
    const session = await page.context().newCDPSession(page);
    try {
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
      await expect(page.locator('html')).toHaveClass(/todo-drag-active/);
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] });
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally { await session.detach(); }
  }
}

for (const [worker, width] of [['bojan', 1280], ['ibro', 390]]) {
  test(`month plus creates a group on the clicked day and stays in the calendar (${worker})`, async ({ page }, info) => {
    const date = '2032-04-06';
    const title = 'Skupina iz koledarja';
    await page.setViewportSize({ width, height: 844 });
    await login(page, worker);
    await page.locator('#newTodoButton').click();
    await expect(page.locator('#todoCreationGroup')).toBeHidden();
    await page.locator('#closeTodoDialog').click();
    await expect(page.locator('body')).not.toHaveClass(/\bmodal-open\b/);
    await page.evaluate(date => {
      state.current = parseDate(date);
      state.calendarBrowseMonth = true;
      setView('calendar');
    }, date);
    const day = page.locator(`#calendar .day[data-date="${date}"]`);
    await day.locator('.quick-add').click();
    await expect(page.locator('#todoCreationGroup')).toBeVisible();
    if (worker === 'ibro') {
      await page.locator('#todoCreationTabs [data-create-mode="hours"]').click();
      await expect(page.locator('#todoCreationTabs [data-create-mode="hours"]')).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('#todoCreationGroup')).toBeVisible();
    }
    await page.screenshot({ path: info.outputPath('month-plus-with-group.png') });
    await page.locator('#todoCreationGroup').click();
    await expect(page.locator('#todoDialog')).toBeHidden();
    await expect(page.locator('#taskGroupTitle')).toHaveText('Nova skupina');
    await expect(page.locator('#taskGroupDate')).toHaveValue(date);
    await expect(page.locator('#taskGroupEndDate')).toHaveValue(date);
    await expect(page.locator('#taskGroupQuickTimeStart')).toHaveText('Od ---');
    await expect(page.locator('#taskGroupQuickTimeEnd')).toHaveText('Do ---');
    await page.locator('#taskGroupForm [name="title"]').fill(title);
    await page.locator('#saveTaskGroup').click();
    await expect(page.locator('#taskGroupDialog')).toBeHidden();
    await expect(page.locator('#calendarViewBtn')).toHaveClass(/active/);
    await expect(day.locator('.task-group-cal').filter({ hasText: title })).toBeFocused();
    const { result } = await api(page, '/api/task-groups');
    expect(result.taskGroups.find(group => group.title === title)).toMatchObject({
      date, endDate: date, start: '', end: '', ownerId: worker, eventIds: []
    });
    expect((await api(page, '/api/todos')).result.todos).toEqual([]);
  });
}

test('a sparse month still fills the screen after creating a group as boss', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1080 });
  await login(page);
  const date = '2032-04-30';
  await page.evaluate(date => {
    setWorkContext('admin');
    state.current = parseDate(date);
    state.calendarBrowseMonth = true;
    setView('calendar');
  }, date);
  const day = page.locator(`#calendar .day[data-date="${date}"]`);
  await day.locator('.quick-add').click();
  await page.locator('#todoCreationGroup').click();
  await page.locator('#taskGroupForm [name=title]').fill('Kratek mesec');
  await page.locator('#saveTaskGroup').click();
  await expect(day.locator('.task-group-cal')).toBeFocused();
  await expect(page.locator('body')).not.toHaveClass(/\bmodal-open\b/);
  await expect(page.locator('#calendar > .day')).toHaveCount(42);
  await page.screenshot({path: info.outputPath('month-after-saving-group.png')});
  const layout = await page.locator('#calendar').evaluate(calendar => ({
    bottomGap: innerHeight - calendar.getBoundingClientRect().bottom,
    documentOverflows: document.scrollingElement.scrollHeight > innerHeight + 1
  }));
  expect(layout.bottomGap).toBeLessThanOrEqual(24);
  expect(layout.documentOverflows).toBe(false);
});

test('the group form keeps its actions and fields in the keyboard-sized visual viewport', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.locator('#calendarViewBtn').click();
  await page.locator('#calendar .day.today .quick-add').click();
  await page.locator('#todoCreationGroup').click();
  const title = page.locator('#taskGroupForm [name=title]');
  await title.fill('Vnos s tipkovnico');
  await page.evaluate(() => {
    // Desktop engines do not raise a virtual keyboard. Reproduce the mobile
    // condition: layout size unchanged, visual size reduced and shifted.
    Object.defineProperties(visualViewport, { height: { configurable: true, value: 390 }, offsetTop: { configurable: true, value: 66 } });
    visualViewport.dispatchEvent(new Event('resize'));
    visualViewport.dispatchEvent(new Event('scroll'));
  });
  await page.screenshot({path: info.outputPath('group-form-visual-viewport.png')});
  const layout = await page.locator('#taskGroupDialog').evaluate(dialog => {
    const r = dialog.getBoundingClientRect(), form = dialog.querySelector('form');
    return { top: r.top, bottom: r.bottom, scrollingInside: form.scrollHeight > form.clientHeight };
  });
  expect(layout.top).toBeGreaterThanOrEqual(66);
  expect(layout.bottom).toBeLessThanOrEqual(456);
  expect(layout.scrollingInside).toBe(true);
  const save = page.locator('#saveTaskGroup');
  const action = await save.boundingBox();
  await page.locator('#taskGroupForm').evaluate(form => { form.scrollTop = form.scrollHeight; });
  expect(await save.boundingBox()).toEqual(action);
  await page.locator('#closeTaskGroup').click();
  await expect(page.locator('body')).not.toHaveClass(/\bmodal-open\b/);
});

for (const pointer of ['mouse', 'touch']) test(`${pointer}: drag into and out of a group, preserve priorities, and open a timed group in both calendars`, async ({ page, browserName }, info) => {
  test.skip(pointer === 'touch' && browserName !== 'chromium', 'Trusted touch dispatcher requires Chromium.');
  await page.setViewportSize({ width: pointer === 'touch' ? 390 : 1280, height: 950 });
  await login(page); await seed(page);
  await page.locator('#newTaskGroup').click();
  await page.locator('#taskGroupForm [name="title"]').fill('Nepomembno');
  await page.locator('#taskGroupForm [name="date"]').fill('2026-11-20');
  await page.locator('#taskGroupQuickTimeStart').click();
  await chooseGroupTime(page, 10, 0);
  await chooseGroupTime(page, 11, 30);
  await page.locator('#saveTaskGroup').click();
  await expect(page.locator('#taskGroupDialog')).toBeHidden();
  const group = page.locator('.task-group-card').filter({ hasText: 'Nepomembno' });
  const row = page.locator('.todo-item').filter({ has: page.getByRole('button', { name: 'Uredi opravilo: Samo Ibro', exact: true }) });
  await drag(page, row.locator('.drag-handle'), group.locator('.task-group-toggle'), pointer);
  await expect(group.locator('.task-group-body')).toContainText('Samo Ibro');
  await expect(group.locator('.task-group-toggle')).not.toContainText('Nujna skupina');
  await group.locator('.task-group-toggle').click();
  await expect(group.locator('.task-group-body')).toBeHidden();
  await group.locator('.task-group-toggle').click();
  await expect(page.locator('.task-group-outside')).toBeHidden();
  await page.screenshot({ path: info.outputPath('task-group-board.png') });
  await drag(page, group.locator('.task-group-body .drag-handle'), page.locator('.todo-item').filter({ has: page.getByRole('button', { name: 'Uredi opravilo: Samostojno', exact: true }) }), pointer);
  await expect(group.locator('.task-group-body')).not.toContainText('Samo Ibro');
  await drag(page, row.locator('.drag-handle'), group.locator('.task-group-toggle'), pointer);
  await expect(group.locator('.task-group-body')).toContainText('Samo Ibro');
  await page.evaluate(() => { state.current = parseDate('2026-11-20'); state.calendarBrowseMonth = true; setView('calendar'); });
  const day = page.locator('.day[data-date="2026-11-20"]');
  await expect(day.locator('.day-todo').filter({ hasText: 'Samo Ibro' })).toHaveCount(0);
  await expect(day.locator('.task-group-cal')).toHaveCSS('border-left-color', 'rgb(31, 111, 139)');
  await day.locator('.task-group-cal').click();
  await expect(page.locator('#taskGroupForm [name="title"]')).toHaveValue('Nepomembno');
  await page.locator('#closeTaskGroup').click();
  await day.locator('.month-group-toggle').click();
  const list = day.locator('.month-group-members');
  await expect(list).toContainText('Samo Ibro');
  await expect(list.locator('.day-todo-worker-name')).toHaveText('Ibro');
  await page.screenshot({ path: info.outputPath('task-group-calendar.png') });
  await list.locator('button').click();
  await expect(page.locator('#todoFormTask')).toHaveValue('Samo Ibro');
  await page.locator('#closeTodoDialog').click();
  await expect(list).toBeVisible();
  await page.evaluate(() => openDayTimeline('2026-11-20'));
  await expect(page.locator('.day-timeline-event.task-group-cal .day-resize-handle')).toHaveCount(0);
  await expect(page.locator('.day-timeline-event.task-group-cal')).toHaveCSS('border-left-color', 'rgb(31, 111, 139)');
  await page.locator('.day-timeline-event.task-group-cal').click();
  await expect(page.locator('#taskGroupForm [name="title"]')).toHaveValue('Nepomembno');
  await page.locator('#closeTaskGroup').click();
  await expect(page.locator('#dayTimelineDialog')).toBeVisible();
});

test('group editor reuses date shortcuts and clock; multi-day and all-day clear time only', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.locator('#newTaskGroup').click();
  await page.locator('#taskGroupForm [name="title"]').fill('Termin QA');
  await page.locator('#setTaskGroupDateToday').click();
  const today = await page.evaluate(() => dateKey(new Date()));
  const next = await page.evaluate(today => shiftDateKey(today, 1), today);
  await expect(page.locator('#taskGroupDate')).toHaveValue(today);
  await expect(page.locator('#taskGroupEndDate')).toHaveValue(today);
  await expect(page.locator('#taskGroupDateWeekday')).not.toBeEmpty();
  await page.locator('#advanceTaskGroupDate').click();
  await expect(page.locator('#taskGroupDate')).toHaveValue(next);
  await expect(page.locator('#taskGroupEndDate')).toHaveValue(next);
  await page.locator('#taskGroupQuickTimeStart').click();
  await page.screenshot({ path: info.outputPath('group-clock-mobile.png') });
  await chooseGroupTime(page, 22, 45);
  await chooseGroupTime(page, 23, 15);
  await expect(page.locator('#taskGroupQuickTimeDuration')).toHaveText('Skupaj 30 min');
  await page.locator('#taskGroupQuickTimeEnd').click();
  await page.locator('#taskGroupQuickTimeAllDay').click();
  await expect(page.locator('#taskGroupQuickTimeStart')).toHaveText('Od ---');
  await expect(page.locator('#taskGroupQuickTimeEnd')).toHaveText('Do ---');
  await expect(page.locator('#taskGroupDate')).toHaveValue(next);
  await expect(page.locator('#taskGroupEndDate')).toHaveValue(next);
  await page.locator('#taskGroupQuickTimeStart').click();
  await chooseGroupTime(page, 10, 0);
  await chooseGroupTime(page, 11, 15);
  await expect(page.locator('#setTaskGroupEndDateToday')).toHaveText('Danes');
  await page.locator('#setTaskGroupEndDateToday').click();
  await expect(page.locator('#taskGroupEndDate')).toHaveValue(next);
  await page.locator('#advanceTaskGroupEndDate').click();
  const after = await page.evaluate(next => shiftDateKey(next, 1), next);
  await expect(page.locator('#taskGroupEndDate')).toHaveValue(after);
  await expect(page.locator('#taskGroupQuickTimePicker')).toBeHidden();
  await expect(page.locator('#taskGroupStart')).toHaveValue('');
  await expect(page.locator('#taskGroupEnd')).toHaveValue('');
  await page.locator('#saveTaskGroup').click();
  await expect(page.locator('#taskGroupDialog')).toBeHidden();
  const group = (await api(page, '/api/task-groups')).result.taskGroups.find(item => item.title === 'Termin QA');
  expect(group).toMatchObject({ date: next, endDate: after, start: '', end: '' });
  await page.locator(`.task-group-card[data-task-group-id="${group.id}"] .task-group-edit`).click();
  await page.locator('#clearTaskGroupDate').click();
  await expect(page.locator('#taskGroupDate')).toHaveValue('');
  await expect(page.locator('#taskGroupEndDate')).toHaveValue('');
  await expect(page.locator('#taskGroupQuickTimeStart')).toHaveText('Od ---');
});

test('a group link opens its editable attributes without listing or changing its member tasks', async ({ page }, info) => {
  await login(page);
  const todos = await seed(page);
  const shared = (await api(page, '/api/todos', 'POST', {
    title: 'Skupno popravilo zelo dolgega naziva <QA>', status: 'open',
    assigneeIds: ['bojan', 'ibro'], date: '2026-11-22', endDate: '2026-11-24'
  })).result.todos.find(todo => todo.title.startsWith('Skupno popravilo'));
  const group = (await api(page, '/api/task-groups', 'POST', { title: 'Tabela QA', description: 'Izvirni opis', date: '2026-11-22', endDate: '2026-11-24' })).result;
  for (const item of [todos['Samo Ibro'], shared, todos.Samostojno]) {
    expect((await move(page, item.id, group.id)).status).toBe(200);
  }
  await page.goto(app.baseUrl + '/?group=' + group.id);
  const dialog = page.locator('#taskGroupDialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[name="title"]')).toHaveValue('Tabela QA');
  await expect(dialog.locator('[name="description"]')).toHaveValue('Izvirni opis');
  await expect(dialog.locator('#taskGroupDate')).toHaveValue('2026-11-22');
  await expect(dialog.locator('#taskGroupEndDate')).toHaveValue('2026-11-24');
  await expect(dialog.locator('.task-group-event-link, #taskGroupEvents')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('group-link-direct-editor.png') });
  await dialog.locator('[name="description"]').fill('Popravljen opis');
  await dialog.locator('[name="urgent"]').check();
  await dialog.locator('#saveTaskGroup').click();
  await expect(dialog).toBeHidden();
  const saved = (await api(page, '/api/task-groups/' + group.id)).result.group;
  expect(saved).toMatchObject({ title: 'Tabela QA', description: 'Popravljen opis', date: '2026-11-22', endDate: '2026-11-24', urgent: true });
  expect(new Set(saved.eventIds)).toEqual(new Set([todos['Samo Ibro'], shared, todos.Samostojno].map(todo => todo.assignmentGroupId)));
});

test('shared group rights, stale moves, task completion, Google deep links and dissolve/Undo', async ({ page, browser }) => {
  await login(page);
  const todos = await seed(page);
  const worker = await browser.newPage();
  try {
    await login(worker, 'ibro');
    const first = (await api(page, '/api/task-groups', 'POST', { title: 'Mešana', date: '2026-11-21', endDate: '2026-11-23' })).result;
    const second = (await api(page, '/api/task-groups', 'POST', { title: 'Zasebna' })).result;
    const groupUrl = '/api/task-groups/' + first.id;
    expect((await api(worker, groupUrl)).status).toBe(404);
    expect((await move(page, todos['Ne sodi v skupino'].id, first.id)).status).toBe(403);
    expect((await move(page, 'org:' + first.id, second.id)).status).toBe(403);
    expect((await move(page, todos['Samo Bojan'].id, first.id)).status).toBe(200);
    expect((await move(page, todos['Samo Ibro'].id, first.id)).status).toBe(200);
    await reload(page);
    const parent = page.locator(`.task-group-card[data-task-group-id="${first.id}"]`);
    await expect(parent.locator('.task-group-toggle')).toContainText('Skupina vsebuje nujno opravilo');
    await expect(parent.locator('.task-group-toggle')).not.toContainText('Nujna skupina');
    await expect(parent.locator('.task-group-body .todo-task-title, .task-group-body .todo-summary').first()).toContainText('Samo Bojan');
    expect((await api(page, '/api/todos/reorder', 'POST', {
      sourceId: 'org:' + first.id, targetId: todos.Samostojno.id, placement: 'after'
    })).status).toBe(200);
    await reload(page);
    expect(await parent.evaluate(el => el.previousElementSibling?.querySelector('.todo-summary')?.getAttribute('aria-label'))).toBe('Uredi opravilo: Samostojno');
    expect((await move(page, todos['Samo Ibro'].id, second.id)).status).toBe(409);
    expect((await move(worker, todos['Samo Ibro'].id, second.id, first.id)).status).toBe(404);
    expect((await move(worker, todos['Samo Bojan'].id, '', first.id)).status).toBe(403);
    const group = (await api(worker, groupUrl)).result.group;
    expect(group.eventIds).toEqual([todos['Samo Ibro'].assignmentGroupId]);
    expect((await api(worker, groupUrl, 'PUT', { ...group, title: 'Ibro uredil' })).status).toBe(200);
    expect((await api(page, groupUrl, 'PUT', group)).status).toBe(409);
    await worker.goto(app.baseUrl + '/?group=' + first.id);
    await expect(worker.locator('#taskGroupTitle')).toHaveText('Uredi skupino');
    await expect(worker.locator('#taskGroupForm [name="title"]')).toHaveValue('Ibro uredil');
    await expect(worker.locator('#taskGroupDialog .task-group-event-link')).toHaveCount(0);
    await worker.locator('#deleteTaskGroup').click();
    const warning = worker.locator('#taskGroupDialog .form-validation-error');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('Drugi izvajalci: Bojan');
    await expect(warning).not.toContainText('Samo Bojan');
    await expect(worker.locator('#appConfirmDialog')).toBeHidden();
    expect((await api(page, groupUrl)).result.group.eventIds).toHaveLength(2);
    const openBefore = (await api(page, '/api/todos/' + todos['Samo Ibro'].id)).result.todo;
    expect([openBefore.date, openBefore.endDate]).toEqual(['2026-11-21', '2026-11-23']);
    const done = await api(page, '/api/todos/' + openBefore.id, 'PUT', {
      ...openBefore, status: 'execution', endDate: openBefore.date, start: '10:00', end: '11:00', syncUser: 'ibro'
    });
    expect(done.status, done.error).toBe(200);
    expect((await api(worker, groupUrl)).status).toBe(404);
    const current = (await api(page, groupUrl)).result.group;
    expect(current.eventIds).toEqual([todos['Samo Bojan'].assignmentGroupId]);
    expect((await api(page, groupUrl, 'DELETE', { revision: current.revision })).status).toBe(200);
    await reload(page);
    expect(await effectiveDates(page, [todos['Samo Bojan']])).toEqual(['2026-11-21']);
    const former = (await api(page, '/api/todos/' + todos['Samo Bojan'].id)).result.todo;
    expect(former.endDate).toBe('2026-11-23');
    const journal = (await api(page, '/api/undo-journal')).result;
    const undo = journal.actions.find(item => item.canUndo);
    expect(undo.action).toContain('razpustil skupino');
    expect((await api(page, '/api/undo-journal/' + undo.id, 'POST', { confirm: true })).status).toBe(200);
    await reload(page);
    expect((await api(page, groupUrl)).result.group.eventIds).toEqual(current.eventIds);
  } finally { await worker.close(); }
});

test('themed group form, new group location and searchable headings with matching members only', async ({ page, browser }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  const todos = await seed(page);
  await page.locator('#todoSortMode').selectOption('client');
  await page.locator('#newTaskGroup').click();
  const title = page.locator('#taskGroupForm [name="title"]');
  await expect(title).toHaveCSS('border-radius', '8px');
  await expect(title).toHaveCSS('min-height', '42px');
  await expect(page.locator('#saveTaskGroup')).toHaveText('✓');
  await title.fill('Skupina Nabrano');
  await page.screenshot({ path: info.outputPath('themed-group-form.png') });
  await page.locator('#saveTaskGroup').click();
  const card = page.locator('.task-group-card').filter({ hasText: 'Skupina Nabrano' });
  await expect(page.locator('#taskGroupDialog')).toBeHidden();
  await expect(page.locator('#todoSortMode')).toHaveValue('manual');
  await expect(card.locator('.task-group-head')).toHaveClass(/search-result-highlight/);
  await expect(card.locator('.task-group-toggle')).toBeFocused();
  await expect(card.locator('.task-group-head')).toBeInViewport();
  await reload(page);
  await expect(card.locator('.task-group-head')).toHaveClass(/search-result-highlight/);
  await expect(card.locator('.task-group-toggle')).toBeFocused();
  const id = await card.getAttribute('data-task-group-id');
  expect((await move(page, todos['Samo Ibro'].id, id)).status).toBe(200);
  expect((await move(page, todos['Samo Bojan'].id, id)).status).toBe(200);
  await reload(page);
  const search = page.locator('#clientSearch');
  const groupResult = page.locator('#searchPanel .search-task-group');
  const child = groupResult.locator('.search-task-group-members .result');
  await search.fill('Nabrano');
  await expect(groupResult).toHaveCount(1);
  await expect(child).toHaveCount(0);
  await search.fill('Samo Ibro');
  await expect(groupResult.locator('.search-task-group-header')).toContainText('Skupina Nabrano');
  await expect(child).toHaveCount(1);
  await expect(child.first()).toContainText('Samo Ibro');
  await expect(groupResult).not.toContainText('Samo Bojan');
  const placement = await groupResult.evaluate(group => {
    const head = group.querySelector('.search-task-group-header').getBoundingClientRect();
    const row = group.querySelector('.search-task-group-members .result').getBoundingClientRect();
    return { indented: row.left > head.left + 8, below: row.top >= head.bottom - 1 };
  });
  expect(placement).toEqual({ indented: true, below: true });
  await page.screenshot({ path: info.outputPath('group-search-mobile.png') });
  await groupResult.getByRole('button', { name: 'Pokaži skupino v seznamu: Skupina Nabrano' }).click();
  await expect(search).toBeEmpty();
  await expect(card.locator('.task-group-toggle')).toBeFocused();
  await search.fill('Nabrano');
  await groupResult.getByRole('button', { name: 'Odpri skupino: Skupina Nabrano' }).click();
  await expect(title).toHaveValue('Skupina Nabrano');
  await expect(page.locator('#taskGroupDialog .task-group-event-link')).toHaveCount(0);
  await expect(page.locator('#saveTaskGroup')).toBeVisible();
  await page.locator('#closeTaskGroup').click();

  const worker = await browser.newPage();
  try {
    await login(worker, 'ibro');
    await worker.locator('#clientSearch').fill('Samo');
    const visibleGroup = worker.locator('#searchPanel .search-task-group');
    await expect(visibleGroup).toContainText('Samo Ibro');
    await expect(visibleGroup).not.toContainText('Samo Bojan');
    await worker.locator('#clientSearch').fill('Samo Bojan');
    await expect(worker.locator('#searchPanel .result')).toHaveCount(0);
  } finally { await worker.close(); }
});

for (const pointer of ['mouse', 'touch']) test(`${pointer}: search drag joins a group or reorders a task without changing dates, while click still opens`, async ({ page, browserName }, info) => {
  test.skip(pointer === 'touch' && browserName !== 'chromium', 'Trusted touch dispatcher requires Chromium.');
  await page.setViewportSize({ width: pointer === 'touch' ? 390 : 1280, height: 950 });
  await login(page);
  const todos = await seed(page);
  const sourceId = todos['Samo Ibro'].id;
  const { result: group } = await api(page, '/api/task-groups', 'POST', { title: 'Ciljna mapa' });
  await reload(page);
  await page.locator('#todoSortMode').selectOption('client');
  const search = page.locator('#clientSearch');
  const panel = page.locator('#searchPanel');
  await search.fill('Samo Ibro');
  const result = panel.getByRole('button', { name: 'Odpri opravilo: Samo Ibro' });
  await expect(result).toHaveClass(/search-result-board-drag/);
  if (pointer === 'touch') await result.tap(); else await result.click();
  await expect(page.locator('#todoFormTask')).toHaveValue('Samo Ibro');
  await page.locator('#closeTodoDialog').click();
  await expect(page.locator('#todoDialog')).toBeHidden();
  await expect(page.locator('body')).not.toHaveClass(/modal-open/);
  await expect(search).toHaveValue('Samo Ibro');
  const goal = page.locator(`.task-group-card[data-task-group-id="${group.id}"]`);
  const section = page.locator('#todoItems > .todo-item').filter({ has: page.getByRole('button', { name: 'Uredi opravilo: Samostojno', exact: true }) });
  const touch = pointer === 'touch' ? await page.context().newCDPSession(page) : null;
  let requests = 0;
  page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/api/todos/reorder')) requests++; });
  async function startDrag() {
    let from;
    await expect(async () => {
      await result.scrollIntoViewIfNeeded({ timeout: 1500 });
      from = await result.evaluate(el => {
        const box = el.getBoundingClientRect();
        const point = { x: box.x + 30, y: box.y + Math.min(20, box.height / 2) };
        return el.contains(document.elementFromPoint(point.x, point.y)) ? point : null;
      });
      expect(from).not.toBeNull();
    }).toPass({ timeout: 6000 });
    if (touch) await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
    else { await page.mouse.move(from.x, from.y); await page.mouse.down(); }
    await expect(panel).toHaveClass(/search-board-drag-active/);
    return from;
  }
  async function drop(loc, placement = 'middle') {
    await loc.evaluate(el => el.scrollIntoView({ block: 'center' }));
    const box = await loc.boundingBox();
    const to = { x: box.x + Math.min(40, box.width / 3), y: box.y + (placement === 'before' ? 8 : box.height / 2) };
    const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/todos/reorder'));
    if (touch) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await page.mouse.move(to.x, to.y, { steps: 5 }); await page.mouse.up();
    }
    const received = await response;
    expect(received.ok(), await received.text()).toBe(true);
    await expect(panel).not.toHaveClass(/search-board-drag-active/);
    await expect(page.locator('#todoDialog')).toBeHidden();
    return received.request().postDataJSON();
  }
  try {
    // Touch panning before the hold must not start a write or open the task.
    if (touch) {
      const box = await result.boundingBox();
      const from = { x: box.x + 30, y: box.y + 25 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x, y: from.y - 66 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(panel).not.toHaveClass(/search-board-drag-active/);
      await expect(page.locator('#todoDialog')).toBeHidden();
      expect(requests).toBe(0);
    }
    await startDrag();
    await expect(page.locator('#todoSortMode')).toHaveValue('manual');
    await expect(goal).not.toContainText('Povleci opravilo v skupino.');
    const joined = await drop(goal.locator('.task-group-head'));
    expect(joined).toMatchObject({ sourceId, targetGroupId: group.id, fromGroupId: '' });
    await expect(goal.locator('.task-group-body')).toContainText('Samo Ibro');
    await expect(panel.locator('.search-task-group-members')).toContainText('Samo Ibro');
    await page.screenshot({ path: info.outputPath('search-drag-into-group.png') });
    await startDrag();
    const reordered = await drop(section, 'before');
    expect(reordered).toMatchObject({ sourceId, targetId: todos.Samostojno.id, targetGroupId: '', fromGroupId: group.id, placement: 'before' });
    await expect(goal.locator('.task-group-body')).not.toContainText('Samo Ibro');
    const apiTodo = (await api(page, '/api/todos/' + sourceId)).result.todo;
    for (const k of ['date', 'endDate', 'start', 'end', 'assigneeIds', 'urgent', 'status', 'clientId']) expect(apiTodo[k]).toEqual(todos['Samo Ibro'][k]);
    expect(apiTodo.sharedManualOrder).toBeLessThan((await api(page, '/api/todos/' + todos.Samostojno.id)).result.todo.sharedManualOrder);
    expect(requests).toBe(2);
  } finally { await touch?.detach(); }
});
