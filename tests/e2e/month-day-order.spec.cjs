const { test, expect } = require('@playwright/test');
const { TEST_PASSWORD, startIsolatedTestApp } = require('./test-app.cjs');

const date = '2032-04-14', next = '2032-04-15';
let app;
test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page, context }) => {
  app = await startIsolatedTestApp();
  expect((await context.request.post(app.baseUrl + '/api/test-login', { data: { userId: 'bojan', password: TEST_PASSWORD } })).ok()).toBeTruthy();
  await page.goto(app.baseUrl);
  await expect(page.locator('#app')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await page.evaluate(async ({ date, next }) => {
    for (const extra of [{ title: 'Razvrsti A' }, { title: 'Razvrsti B' }, { title: 'Razvrsti C' },
      { title: 'Termin', start: '08:00', end: '09:00' }, { title: 'Pasica', endDate: next }, { title: 'Drug dan', date: next, endDate: next }]) {
      await api('/api/todos', { method: 'POST', body: JSON.stringify({ status: 'open', date, endDate: date, assigneeIds: ['bojan', 'ibro'], ...extra }) });
    }
    await api('/api/task-groups', { method: 'POST', body: JSON.stringify({ title: 'Skupina na isti dan', date, endDate: date }) });
    await loadAll();
    state.current = parseDate(date);
    state.calendarBrowseMonth = true;
    setView('calendar');
  }, { date, next });
});
test.afterEach(async () => { await app?.stop(); });

const day = (page, key = date) => page.locator(`.day[data-date="${key}"]`);
const cards = page => day(page).locator('.day-single-untimed > [data-month-order-id]:not(.month-timed)');
const order = page => cards(page).locator('.day-todo-title').allTextContents();
const schedule = page => page.evaluate(async () => (await api('/api/todos')).todos.map(t => [t.id, t.date, t.endDate, t.start, t.end, t.assigneeIds]).sort());
async function point(locator, yRatio = 0.5) {
  const box = await locator.boundingBox();
  expect(box).toBeTruthy();
  return { x: box.x + box.width / 2, y: box.y + box.height * yRatio };
}
const move = (page, p) => page.mouse.move(p.x, p.y, { steps: 7 });

test('ordinary drag changes the order of untimed tasks in the same day without opening a menu', async ({ page }) => {
  const initial = await order(page), before = await schedule(page);
  expect(initial).toHaveLength(3);
  await expect(page.locator('[data-month-day-options], #monthDayMenu, #monthDayStartOrder, #monthDayOrderStatus')).toHaveCount(0);
  await expect(day(page).locator('.day-head').getByText('⋯', { exact: true })).toHaveCount(0);
  await cards(page).last().scrollIntoViewIfNeeded();

  const timed = day(page).locator('.day-todo').filter({ hasText: 'Termin' });
  await move(page, await point(cards(page).first())); await page.mouse.down();
  await move(page, await point(cards(page).last(), 0.8));
  await expect(cards(page).last()).toHaveClass(/month-order-after/);
  await move(page, await point(timed, 0.8));
  await expect(timed).toHaveClass(/month-order-after/);
  await move(page, await point(cards(page).first())); await page.mouse.up();
  await expect(cards(page).last()).not.toHaveClass(/month-order-after/);
  expect(await order(page)).toEqual(initial);

  await move(page, await point(cards(page).first())); await page.mouse.down();
  await move(page, await point(cards(page).last(), 0.8));
  await expect(cards(page).last()).toHaveClass(/month-order-after/);
  const saved = page.waitForResponse(r => r.url().endsWith('/api/todos/calendar-order') && r.request().method() === 'POST');
  await page.mouse.up();
  expect((await saved).ok()).toBe(true);
  await expect.poll(() => order(page)).toEqual([initial[1], initial[2], initial[0]]);
  expect(await schedule(page)).toEqual(before);
  await expect(page.locator('#todoDialog')).toBeHidden();
  await day(page).locator('.day-head').click();
  await expect(page.locator('#dayTimelineDialog')).toBeVisible();
  await expect(page.locator('#dayTimelineTitle')).toContainText('14. apr');
});

test('direct sorting, keyboard shortcuts, date targets and group drops coexist without a separate mode', async ({ page }, info) => {
  const initial = await order(page), before = await schedule(page);
  expect(initial).toHaveLength(3);
  await day(page).evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center' }));

  const writes = [];
  page.on('request', request => {
    if (['POST', 'PUT'].includes(request.method()) && /\/api\/todos(?:\/|$)/.test(request.url())) writes.push(new URL(request.url()).pathname);
  });
  await move(page, await point(cards(page).last())); await page.mouse.down();
  await move(page, await point(cards(page).first(), 0.2));
  await expect(cards(page).first()).toHaveClass(/month-order-before/);
  await move(page, await point(day(page, next).locator('.day-head')));
  await expect(day(page, next)).toHaveClass(/month-drag-target/);
  await expect(cards(page).first()).not.toHaveClass(/month-order-before/);
  expect(writes).toEqual([]);
  await move(page, await point(cards(page).first(), 0.2));
  await expect(day(page, next)).not.toHaveClass(/month-drag-target/);
  await expect(cards(page).first()).toHaveClass(/month-order-before/);
  await page.screenshot({ path: info.outputPath('monthly-sort-drop.png') });
  await page.mouse.up();
  await expect.poll(() => order(page)).toEqual([initial[2], initial[0], initial[1]]);
  expect(writes).toEqual(['/api/todos/calendar-order']);
  expect(await schedule(page)).toEqual(before);

  await cards(page).first().focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect.poll(() => order(page)).toEqual([initial[0], initial[2], initial[1]]);
  await expect(cards(page).nth(1)).toBeFocused();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => order(page)).toEqual([initial[2], initial[0], initial[1]]);
  await expect(cards(page).first()).toBeFocused();

  const group = day(page).locator('.month-group');
  await move(page, await point(cards(page).nth(1))); await page.mouse.down();
  await move(page, await point(group.locator('.month-group-head')));
  await expect(group).toHaveClass(/month-group-hover-pending/);
  await expect(page.locator('#todoDragActions')).toBeVisible();
  await expect(group.locator('.month-group-members')).toBeVisible();
  await expect(group).toHaveClass(/month-drag-target/);
  await expect(group).not.toHaveClass(/month-group-hover-pending/);
  await page.mouse.up();
  await expect.poll(async () => await cards(page).count()).toBe(2);
  expect(await schedule(page)).toEqual(before);
});

test.describe('phone touch', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 740 } });
  test('slides before holding pan both axes; a held move reorders without enabling a mode', async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    const send = (type, p) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [p] : [] });
    try {
      await expect(day(page).locator('[data-month-day-options]')).toHaveCount(0);
      const initial = await order(page), before = await schedule(page);
      const scroll = () => page.evaluate(() => [document.querySelector('.calendar-shell').scrollLeft, scrollY]);
      const reveal = () => cards(page).first().evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center' }));
      for (const [axis, delta] of [[0, -55], [0, 55], [1, -65], [1, 65]]) {
        await reveal();
        const from = await point(cards(page).first()), previous = await scroll();
        const to = { x: from.x + (axis === 0 ? delta : 0), y: from.y + (axis === 1 ? delta : 0) };
        await send('touchStart', from); await send('touchMove', to); await send('touchEnd');
        const after = await scroll();
        expect(Math.sign(after[axis] - previous[axis])).toBe(-Math.sign(delta));
        await expect(page.locator('#todoDragActions')).toBeHidden();
        expect(await order(page)).toEqual(initial);
      }
      await reveal();
      const from = await point(cards(page).first()), to = await point(cards(page).last(), 0.8);
      await send('touchStart', from);
      await expect(cards(page).first()).toHaveClass(/month-dragging/);
      await send('touchMove', to);
      await expect(cards(page).last()).toHaveClass(/month-order-after/);
      await send('touchEnd');
      await expect.poll(() => order(page)).toEqual([initial[1], initial[2], initial[0]]);
      expect(await schedule(page)).toEqual(before);
      await expect(page.locator('#todoDialog')).toBeHidden();
    } finally { await cdp.detach(); }
  });
});
