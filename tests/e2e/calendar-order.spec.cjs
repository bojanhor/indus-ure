const { test, expect } = require('@playwright/test');
const { TEST_PASSWORD, startIsolatedTestApp } = require('./test-app.cjs');
test.use({ serviceWorkers: 'block', hasTouch: true });
let app;
test.beforeEach(async () => { app = await startIsolatedTestApp(); });
test.afterEach(async () => { await app?.stop(); });

test('multi-day bars repeat profiles and title every Monday, including the last day and clipped months', async ({ page }, info) => {
  await page.goto(app.baseUrl);
  await page.locator('#localTestUser').selectOption('bojan');
  await page.locator('#localTestPassword').fill(TEST_PASSWORD);
  await page.locator('#localTestLoginBtn').click();
  await expect(page.locator('#app')).toBeVisible();
  await page.evaluate(async () => {
    const client = 'Preizkus stranke za pasico';
    for (const [title, date, endDate, assigneeIds, urgent = false] of [
      ['QA Saturday to Monday', '2026-11-21', '2026-11-23', ['ibro'], true],
      ['QA Sunday to Tuesday', '2026-11-22', '2026-11-24', ['bojan', 'ibro']],
      ['QA Previous month', '2026-10-29', '2026-11-23', ['bojan', 'ibro']]
    ]) await api('/api/todos', { method: 'POST', body: JSON.stringify({ title, status: 'open', date, endDate, assigneeIds, urgent, client }) });
    for (const todo of [
      { title: 'QA Urgent all day', urgent: true },
      { title: 'QA Urgent timed', urgent: true, start: '08:00', end: '09:00' },
      { title: 'QA Regular all day' }
    ]) await api('/api/todos', { method: 'POST', body: JSON.stringify({ status: 'open', date: '2026-11-23', assigneeIds: ['ibro'], client, ...todo }) });
    await loadAll(); setWorkContext('admin'); setView('calendar');
    state.calendarWorkerIds = null; state.calendarBrowseMonth = true; state.current = parseDate('2026-11-23'); renderMonth();
  });
  for (const context of ['admin', 'worker:ibro']) {
    await page.evaluate(context => setWorkContext(context), context);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const segment = (date, title) => page.locator(`.day[data-date="${date}"] .day-multiday-event`).and(page.getByRole('button', { name: new RegExp(title) }));
      for (const [title, dates, names] of [
        ['QA Saturday to Monday', ['2026-11-21', '2026-11-23'], ['Ibro']],
        ['QA Sunday to Tuesday', ['2026-11-22', '2026-11-23'], ['Bojan', 'Ibro']],
        ['QA Previous month', ['2026-10-29', '2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23'], ['Bojan', 'Ibro']]
      ]) for (const date of dates) {
        const bar = segment(date, title);
        await expect(bar.locator('.day-multiday-event-title')).toHaveText(title);
        await expect(bar.locator('.day-todo-worker-name')).toHaveText(names);
        await expect(bar.locator('.avatar')).toHaveCount(names.length);
      }
      await expect(segment('2026-11-22', 'QA Saturday to Monday')).toBeEmpty();
      await expect(segment('2026-11-24', 'QA Sunday to Tuesday')).toBeEmpty();
      // The urgent strip stays visible on blank continuations and when the
      // span wraps to the next week, without replacing the status colour.
      const start = segment('2026-11-21', 'QA Saturday to Monday');
      await expect(start).toHaveCSS('border-left-width', '4px');
      const singleDay = title => page.locator('.day[data-date="2026-11-23"] .day-todo').filter({ hasText: title });
      const regularCard = singleDay('QA Regular all day');
      const labeledSpan = segment('2026-11-23', 'QA Saturday to Monday');
      await expect(labeledSpan.locator('.day-multiday-event-client')).toHaveText('Preizkus stranke za pasico');
      const compareTypography = await Promise.all([regularCard, labeledSpan].map(card => card.evaluate(el => {
        const [workers, client, title] = ['.day-todo-topline', '.day-todo-client', '.day-todo-title']
          .map(selector => el.querySelector(selector));
        const [workersRect, clientRect, titleRect] = [workers, client, title].map(row => row.getBoundingClientRect());
        return { stacked: workersRect.bottom <= clientRect.top && clientRect.bottom <= titleRect.top,
          fontSize: getComputedStyle(title).fontSize, clientWeight: getComputedStyle(client).fontWeight };
      })));
      expect(compareTypography[0].stacked).toBe(true);
      expect(compareTypography[1]).toEqual(compareTypography[0]);
      for (const [dates, title] of [
        [['2026-11-21', '2026-11-22'], 'QA Saturday to Monday'],
        [['2026-11-23', '2026-11-24'], 'QA Sunday to Tuesday']
      ]) {
        const boxes = () => Promise.all(dates.map(date => segment(date, title).boundingBox()));
        await expect.poll(async () => {
          const [left, right] = await boxes();
          return Math.max(Math.abs(left.y - right.y), Math.abs(left.height - right.height));
        }).toBeLessThan(1);
      }
      const urgentSingles = [singleDay('QA Urgent all day'), singleDay('QA Urgent timed')];
      const urgentSegments = ['2026-11-21', '2026-11-22', '2026-11-23'].map(date => segment(date, 'QA Saturday to Monday'));
      for (const urgent of [...urgentSegments, ...urgentSingles]) {
        await expect(urgent).toHaveAttribute('aria-label', /^Nujno opravilo;/);
        await expect(urgent).toHaveCSS('background-color', 'rgb(225, 225, 225)');
        expect(await urgent.evaluate(el => {
          const strip = getComputedStyle(el, '::before');
          return [strip.backgroundColor, strip.height];
        })).toEqual(['rgb(217, 48, 37)', '3px']);
      }
      for (const urgent of urgentSingles) {
        await expect(urgent).toHaveCSS('border-left-width', '4px');
        await expect(urgent).toHaveCSS('border-left-color', 'rgb(217, 48, 37)');
      }
      for (const regular of [segment('2026-11-23', 'QA Sunday to Tuesday'), singleDay('QA Regular all day')]) {
        expect(await regular.evaluate(el => getComputedStyle(el, '::before').content)).toBe('none');
      }
      const monday = segment('2026-11-23', 'QA Saturday to Monday');
      await expect(monday).toHaveClass(/is-span-end/);
      await monday.scrollIntoViewIfNeeded();
      await expect(monday).toBeVisible();
      await page.screenshot({ path: info.outputPath(`monday-${context.replace(':', '-')}-${width}.png`) });
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => setWorkContext('admin'));
  const before = await page.evaluate(() => state.todos.filter(t => t.title.startsWith('QA ')).map(t => ({ id: t.id, date: t.date, endDate: t.endDate })));
  await page.locator('.day[data-date="2026-11-23"] .day-multiday-event-title').filter({ hasText: 'QA Saturday to Monday' }).click();
  await expect(page.locator('#todoFormTask')).toHaveValue('QA Saturday to Monday');
  await page.locator('#closeTodoDialog').click();
  await expect(page.locator('#todoDialog')).toBeHidden();
  const after = await page.evaluate(() => state.todos.filter(t => t.title.startsWith('QA ')).map(t => ({ id: t.id, date: t.date, endDate: t.endDate })));
  expect(after).toEqual(before);
});

for (const pointer of ['mouse', 'touch']) test(`${pointer}: no ordering dragpads, saved order and shorter spans retained, cards still open`, async ({ page, browserName }, info) => {
  test.skip(pointer === 'touch' && browserName !== 'chromium', 'Trusted touch dispatcher requires Chromium.');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(app.baseUrl);
  await page.locator('#localTestUser').selectOption('bojan');
  await page.locator('#localTestPassword').fill(TEST_PASSWORD);
  await page.locator('#localTestLoginBtn').click();
  await expect(page.locator('#app')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await page.locator('#calendarViewBtn').click(); // First open selects the actual current month.
  const date = '2026-10-20';
  await page.evaluate(async date => {
    for (const [title, endDate] of [['QA A', date], ['QA B', date], ['QA Short', '2026-10-21'], ['QA Long', '2026-10-24']]) {
      await api('/api/todos', { method: 'POST', body: JSON.stringify({ title, status: 'open', date, endDate, assigneeIds: ['bojan', 'ibro'] }) });
    }
    const todos = (await api('/api/todos')).todos;
    await api('/api/todos/calendar-order', { method: 'POST', body: JSON.stringify({ sourceId: todos.find(t => t.title === 'QA B').id, targetId: todos.find(t => t.title === 'QA A').id, placement: 'before' }) });
    applyBootstrapSnapshot(await api('/api/bootstrap'));
    state.current = parseDate(date); state.calendarBrowseMonth = true; setView('calendar');
  }, date);
  const day = page.locator(`.day[data-date="${date}"]`);
  await expect(page.locator('.calendar-order-handle')).toHaveCount(0);
  await expect(day.locator('.day-single-untimed .day-todo').first()).toContainText('QA B');
  await expect(day.locator('.day-multiday-event').nth(0)).toContainText('QA Short');
  await expect(day.locator('.day-multiday-event').nth(1)).toContainText('QA Long');
  await page.screenshot({ path: info.outputPath('month-without-dragpads.png') });
  await page.evaluate(date => openDayTimeline(date), date);
  const cards = page.locator('.day-all-day-item');
  await expect(cards).toHaveCount(4);
  await expect(cards.first()).toContainText('QA B');
  await expect(page.locator('.calendar-order-handle')).toHaveCount(0);
  if (pointer === 'touch') await cards.first().tap(); else await cards.first().click();
  await expect(page.locator('#todoDialog')).toBeVisible();
  await expect(page.locator('#todoFormTask')).toHaveValue('QA B');
  await expect(page.locator('#todoCreationAbsence')).toBeHidden();
  await page.locator('#closeTodoDialog').click();
  await expect(page.locator('#dayTimelineDialog')).toBeVisible();
  await expect(page.locator('#saveDayTimeline')).toBeEnabled();
  await page.screenshot({ path: info.outputPath('day-without-dragpads.png') });
  await page.locator('#saveDayTimeline').click();
  await expect(page.locator('#dayTimelineDialog')).toBeHidden();
});
