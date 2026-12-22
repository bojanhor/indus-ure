const { test, expect } = require('@playwright/test');
const { TEST_PASSWORD, startIsolatedTestApp } = require('./test-app.cjs');

const from = '2032-04-13', to = '2032-04-14';
const day = (page, key = to) => page.locator(`#calendar .day[data-date="${key}"]`);
const outside = (page, key) => day(page, key).locator('.day-todo:not(.task-group-cal, .task-group-event-link)');
const titles = rows => rows.locator('.day-todo-title');
const marker = page => page.locator('#calendar :is(.month-order-before, .month-order-after)');
let app;
test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page, context }) => {
  app = await startIsolatedTestApp();
  const login = await context.request.post(app.baseUrl + '/api/test-login', {
    data: { userId: 'bojan', password: TEST_PASSWORD }
  });
  expect(login.ok()).toBe(true);
  await page.goto(app.baseUrl);
  await expect(page.locator('#app')).toBeVisible();
  await page.waitForLoadState('networkidle');
});
test.afterEach(async () => { await app?.stop(); });

async function showMonth(page) {
  await page.evaluate(key => {
    setWorkContext('admin');
    state.current = parseDate(key);
    state.calendarBrowseMonth = true;
    setView('calendar');
  }, from);
  await day(page, from).locator('.day-head').evaluate(head => window.scrollBy(0, head.getBoundingClientRect().top - 175));
}
async function seed(page, count, grouped = false) {
  await page.evaluate(async ({ count, grouped, from, to }) => {
    const post = (url, data) => api(url, { method: 'POST', body: JSON.stringify(data) });
    const group = grouped && await post('/api/task-groups', { title: 'Mapa', date: to });
    const add = (title, date, extra) => post('/api/todos', {
      status: 'open', title, date, endDate: date, assigneeIds: ['bojan'], ...extra
    });
    await add('Prenos', from, { assigneeIds: ['bojan', 'ibro'], start: '10:00', end: '11:30' });
    if (grouped) await add('Zunaj', to);
    for (let i = 0; i < count; i++) await add('Vnos ' + i, to, grouped ? { targetTaskGroupId: group.id } : {});
    await loadAll();
  }, { count, grouped, from, to });
  await showMonth(page);
}
async function refresh(page) {
  await page.reload();
  await expect(page.locator('#app')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await showMonth(page);
}
async function point(item, fraction = 0.5) {
  const box = await item.boundingBox();
  expect(box).toBeTruthy();
  return { x: box.x + box.width / 2, y: box.y + box.height * fraction };
}
async function hover(page, item, fraction) {
  const { x, y } = await point(item, fraction);
  await page.mouse.move(x, y, { steps: 4 });
}
async function start(page, item) {
  await hover(page, item);
  await page.mouse.down();
}
async function drop(page) {
  await expect(marker(page)).toHaveCount(1);
  await page.mouse.up();
  await expect(marker(page)).toHaveCount(0);
  await expect(page.locator('#todoDialog')).toBeHidden();
}

test('dragging down a full destination day scrolls, previews one slot, and saves that exact position', async ({ page }, info) => {
  await seed(page, 20);
  const rows = outside(page), source = outside(page, from);
  const order = await titles(rows).allTextContents();
  expect(order).toHaveLength(20);
  const initialY = await page.evaluate(() => scrollY);
  await start(page, source);
  await hover(page, rows.nth(1), 0.25);
  await expect(rows.nth(1)).toHaveClass(/month-order-before/);
  await page.mouse.move((await point(rows.first())).x, page.viewportSize().height - 10);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(initialY + 150);
  const target = rows.nth(11);
  await expect.poll(async () => (await point(target)).y, { intervals: [30] }).toBeLessThan(510);
  // Stop the edge scroll before measuring the exact insertion slot.
  await page.mouse.move((await point(target)).x, 440);
  await hover(page, target, 0.75);
  await expect(target).toHaveClass(/month-order-after/);
  await expect(rows.nth(1)).not.toHaveClass(/month-order-before/);
  await page.screenshot({ path: info.outputPath('dense-day-drop.png') });
  await drop(page);
  order.splice(12, 0, 'Prenos');
  await expect(titles(rows)).toHaveText(order);
  await expect(source).toHaveCount(0);
  await refresh(page);
  await expect(titles(rows)).toHaveText(order);
  await expect(rows.nth(12).locator('.day-todo-worker-name')).toHaveText(['Bojan', 'Ibro']);
  await expect(rows.nth(12).locator('.day-todo-time')).toHaveText('10:00–11:30');
});

test('the highlighted group, its internal order and the outside insertion line agree after reload', async ({ page }, info) => {
  await seed(page, 3, true);
  const group = day(page).locator('.month-group');
  const members = group.locator('.task-group-event-link');
  const rows = outside(page);
  const background = () => group.evaluate(el => getComputedStyle(el).backgroundColor);
  const plain = await background();
  await start(page, outside(page, from));
  await hover(page, group.locator('.month-group-head'));
  await expect(members).toHaveCount(3);
  const order = await titles(members).allTextContents();
  await hover(page, members.nth(1), 0.25);
  await expect(members.nth(1)).toHaveClass(/month-order-before/);
  await expect(group).toHaveClass(/month-drag-target/);
  await expect.poll(background).not.toBe(plain);
  await page.screenshot({ path: info.outputPath('inside-group-drop.png') });
  await drop(page);
  order.splice(1, 0, 'Prenos');
  await expect(titles(members)).toHaveText(order);
  await expect(group).not.toHaveClass(/month-drag-target/);
  await expect.poll(background).toBe(plain);
  await expect(titles(rows)).toHaveText(['Zunaj']);

  await start(page, members.first());
  await hover(page, members.nth(2), 0.75);
  await expect(members.nth(2)).toHaveClass(/month-order-after/);
  await expect(group).toHaveClass(/month-drag-target/);
  await drop(page);
  order.splice(2, 0, order.shift());
  await expect(titles(members)).toHaveText(order);
  await refresh(page);
  await group.locator('.month-group-toggle[aria-expanded="false"]').click();
  await expect(titles(members)).toHaveText(order);

  await start(page, members.first());
  await hover(page, rows.first(), 0.25);
  await expect(rows.first()).toHaveClass(/month-order-before/);
  await expect(group).not.toHaveClass(/month-drag-target/);
  await expect.poll(background).toBe(plain);
  await drop(page);
  order.shift();
  await expect(titles(members)).toHaveText(order);
  await expect(titles(rows)).toHaveText(['Prenos', 'Zunaj']);
  await refresh(page);
  await expect(titles(rows)).toHaveText(['Prenos', 'Zunaj']);
  await expect(rows.first().locator('.day-todo-time')).toHaveText('10:00–11:30');
  await group.locator('.month-group-toggle[aria-expanded="false"]').click();
  await expect(titles(members)).toHaveText(order);
});

test('the folder edges position a timed event outside; the folder also moves as a single row', async ({ page }) => {
  await seed(page, 2, true);
  const folder = day(page).locator('.month-group');
  const head = folder.locator('.month-group-head');
  const task = outside(page, from);
  const lane = day(page).locator('.day-single-untimed');
  const sequence = () => lane.evaluate(el => Array.from(el.children, row =>
    row.querySelector('.day-todo-title').textContent.trim()));
  await expect(task).toHaveCSS('border-top-width', '4px');
  await expect(task).toHaveCSS('border-left-width', '7px');
  await start(page, task);
  await hover(page, head, .95);
  await expect(folder).not.toHaveClass(/month-drag-target/);
  await expect(head.locator('.day-todo')).toHaveClass(/month-order-after/);
  await hover(page, head, .05);
  await expect(folder).not.toHaveClass(/month-drag-target/);
  await expect(head.locator('.day-todo')).toHaveClass(/month-order-before/);
  await drop(page);
  await expect.poll(sequence).toEqual(['Zunaj', 'Prenos', 'Mapa']);
  await start(page, head.locator('.day-todo'));
  await hover(page, outside(page).first(), 0.25);
  await drop(page);
  await expect.poll(sequence).toEqual(['Mapa', 'Zunaj', 'Prenos']);
  await refresh(page);
  await expect.poll(sequence).toEqual(['Mapa', 'Zunaj', 'Prenos']);
  await folder.locator('.month-group-toggle').click();
  await expect(folder.locator('.task-group-event-link')).toHaveCount(2);
  await expect(outside(page).last().locator('.day-todo-time')).toHaveText('10:00–11:30');
});

test.describe('phone touch', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('a held touch places a shared task between two rows of the adjacent day', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Trusted touch dispatcher requires Chromium.');
    await seed(page, 5);
    await day(page).evaluate(el => { el.closest('.calendar-shell').scrollLeft += el.getBoundingClientRect().left - innerWidth / 2; });
    const source = outside(page, from), rows = outside(page);
    const order = await titles(rows).allTextContents();
    const cdp = await page.context().newCDPSession(page);
    const send = (type, p) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [p] : [] });
    try {
      await send('touchStart', await point(source));
      await expect(source).toHaveClass(/month-dragging/);
      await send('touchMove', await point(rows.nth(2), 0.25));
      await expect(rows.nth(2)).toHaveClass(/month-order-before/);
      await send('touchEnd');
      order.splice(2, 0, 'Prenos');
      await expect(titles(rows)).toHaveText(order);
      await expect(marker(page)).toHaveCount(0);
      await expect(page.locator('#todoDialog')).toBeHidden();
    } finally { await cdp.detach(); }
  });
});
