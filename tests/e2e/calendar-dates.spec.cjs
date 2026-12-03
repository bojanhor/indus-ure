const { test, expect } = require('@playwright/test');
const { TEST_PASSWORD, startIsolatedTestApp } = require('./test-app.cjs');

test.use({ serviceWorkers: 'block' });
let app;
test.beforeAll(async () => { app = await startIsolatedTestApp(); });
test.afterAll(async () => { await app?.stop(); });
async function openMonth(page, date) {
  await page.evaluate(date => { state.calendarBrowseMonth = true; state.current = parseDate(date); setView('calendar'); render(); }, date);
}
test('ordinary and completed monthly filters work independently and survive a reload', async ({ page }) => {
  await page.evaluate(async () => {
    for (const done of [false, true]) {
      await api('/api/todos', { method: 'POST', body: JSON.stringify({
        title: done ? 'Zaključeno za filter' : 'Navadno za filter', status: done ? 'execution' : 'open',
        assigneeIds: ['bojan'], done, date: '2032-04-09', start: '08:00', end: '09:00', client: 'Stranka za filter'
      }) });
    }
    await loadAll();
  });
  await openMonth(page, '2032-04-09');
  const day = page.locator('#calendar .day[data-date="2032-04-09"]');
  const ordinaryTask = day.locator('.day-todo').filter({ hasText: 'Navadno za filter' });
  const completeTask = day.locator('.day-todo').filter({ hasText: 'Zaključeno za filter' });
  const ordinary = page.locator('#calendarOrdinaryFilter'), completed = page.locator('#calendarCompletedFilter');
  await expect(ordinaryTask).toBeVisible();
  await expect(completeTask).toHaveCount(0);
  await completed.check();
  await expect(ordinaryTask).toBeVisible();
  await expect(completeTask).toBeVisible();
  await ordinary.uncheck();
  await expect(ordinaryTask).toHaveCount(0);
  await expect(completeTask).toBeVisible();
  await page.reload();
  await expect(page.locator('#app')).toBeVisible();
  await openMonth(page, '2032-04-09');
  await expect(ordinary).not.toBeChecked();
  await expect(completed).toBeChecked();
  await expect(ordinaryTask).toHaveCount(0);
  await expect(completeTask).toBeVisible();
  await ordinary.check();
  await completed.uncheck();
});
test.beforeEach(async ({ page, context }) => {
  expect((await context.request.post(app.baseUrl + '/api/test-login', { data: { userId: 'bojan', password: TEST_PASSWORD } })).ok()).toBeTruthy();
  await page.goto(app.baseUrl);
  await expect(page.locator('#app')).toBeVisible();
  await page.waitForLoadState('networkidle');
});

test('monthly calendar labels statutory holidays and six ISO weeks, including adjoining years', async ({ page }, info) => {
  await openMonth(page, '2026-10-01');
  await expect(page.locator('#calendar > .day')).toHaveCount(42);
  await expect(page.locator('#calendar > .calendar-week-number')).toHaveText(['40', '41', '42', '43', '44', '45']);
  const holiday = page.locator('.day[data-date="2026-10-31"] .day-number');
  await expect(holiday).toHaveCSS('color', 'rgb(179, 38, 30)');
  await expect(holiday).toHaveAttribute('title', 'Dan reformacije — dela prost dan');
  await expect(page.locator('.day[data-date="2026-11-01"] .day-number')).toHaveCSS('color', 'rgb(179, 38, 30)');
  await expect(page.locator('.day[data-date="2026-10-25"]')).not.toHaveClass(/is-work-free-holiday/);
  await page.screenshot({ path: info.outputPath('month-holidays-and-weeks-desktop.png') });
  await openMonth(page, '2027-01-01');
  await expect(page.locator('.calendar-week-number').first()).toHaveAttribute('data-week', '2026-W53');
  await expect(page.locator('.calendar-week-number').nth(1)).toHaveAttribute('data-week', '2027-W01');
  await openMonth(page, '2026-04-01');
  for (const date of ['2026-04-05', '2026-04-06', '2026-04-27']) {
    await expect(page.locator(`.day[data-date="${date}"] .day-number`)).toHaveCSS('color', 'rgb(179, 38, 30)');
  }
  await openMonth(page, '2026-05-01');
  await expect(page.locator('.day[data-date="2026-05-24"] .day-number')).toHaveAttribute('title', 'Binkoštna nedelja — dela prost dan');
  // The extra week column must not take a day out of the normal click targets.
  await page.locator('.day[data-date="2026-05-24"] .day-head').click();
  await expect(page.locator('#dayTimelineDialog')).toBeVisible();
  await expect(page.locator('#dayTimelineTitle')).toContainText('24. maj');
});

test('week gutter aligns with all seven days at phone/tablet/desktop sizes', async ({ page }, info) => {
  await openMonth(page, '2026-10-01');
  for (const size of [{ width: 390, height: 844 }, { width: 900, height: 700 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    const normal = await page.evaluate(() => {
      const headers = [...document.querySelectorAll('.weekdays > div')].map(el => el.getBoundingClientRect());
      const cells = [...document.querySelector('#calendar').children];
      return cells.every((el, i) => {
        const box = el.getBoundingClientRect(), header = headers[i % 8];
        const row = cells[Math.floor(i / 8) * 8].getBoundingClientRect();
        return Math.abs(box.left - header.left) < 1 && Math.abs(box.width - header.width) < 1
          && Math.abs(box.top - row.top) < 1 && Math.abs(box.bottom - row.bottom) < 1;
      });
    });
    expect(normal, `aligned week/date columns at ${size.width}px`).toBe(true);
    await page.screenshot({ path: info.outputPath(`month-weeks-aligned-${size.width}.png`) });
  }
});

test('an open tab follows today across months just like a fresh tab, without any server changes', async ({ page, context }) => {
  const firstTime = new Date('2026-11-30T12:00:00+01:00');
  const secondTime = new Date('2026-12-03T12:00:00+01:00');
  await page.clock.setFixedTime(firstTime);
  await page.locator('#calendarViewBtn').click();
  const days = page.locator('#calendar > .day');
  await expect(page.locator('#calendar .day.today')).toHaveAttribute('data-date', '2026-11-30');
  await expect(days.first()).toHaveAttribute('data-date', '2026-11-16');
  const unchanged = await page.evaluate(() => ({ userId: state.user.id, revision: state.syncRevision }));
  await page.route('**/api/sync-state', route => route.fulfill({ json: unchanged }));

  const fresh = await context.newPage();
  try {
    await fresh.clock.setFixedTime(secondTime);
    await fresh.goto(app.baseUrl);
    await expect(fresh.locator('#app')).toBeVisible();
    await fresh.locator('#calendarViewBtn').click();
    const actualWeekKeys = p => p.locator('#calendar > .calendar-week-number').evaluateAll(rows => rows.map(row => row.dataset.week));
    const expectedWeeks = ['2026-W47', '2026-W48', '2026-W49', '2026-W50', '2026-W51', '2026-W52'];
    expect(await actualWeekKeys(fresh)).toEqual(expectedWeeks);

    await page.clock.setFixedTime(secondTime);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(days.nth(17)).toHaveClass(/\btoday\b/);
    await expect(days.last()).toHaveAttribute('data-date', '2026-12-27');
    await expect(page.locator('#monthTitle')).toHaveText('december 2026');
    expect(await actualWeekKeys(page)).toEqual(expectedWeeks);
  } finally { await fresh.close(); }
});

test('opening Calendar starts at today even if the same tab had browsed another month', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T12:00:00+01:00'));
  await page.locator('#calendarViewBtn').click();
  await page.locator('#prevMonth').click();
  const days = page.locator('#calendar > .day');
  await expect(days.first()).toHaveAttribute('data-date', '2026-10-26');
  await expect(page.locator('#monthTitle')).toHaveText('november 2026');
  await page.locator('#todosViewBtn').click();
  await page.locator('#calendarViewBtn').click();
  await expect(days.first()).toHaveAttribute('data-date', '2026-11-16');
  await expect(days.nth(17)).toHaveClass(/\btoday\b/);
  await expect(days.last()).toHaveAttribute('data-date', '2026-12-27');
  await page.locator('#prevMonth').click();
  await page.locator('#calendarViewBtn').click();
  await expect(days.first()).toHaveAttribute('data-date', '2026-11-16');
});

test('today is in week three, weekday labels pin on scroll, and arrows can reach the whole month', async ({ page }, info) => {
  await page.clock.setFixedTime(new Date('2026-11-24T12:00:00+01:00'));
  await openMonth(page, '2026-11-01');
  await page.locator('#todayBtn').click();
  const days = page.locator('#calendar > .day');
  await expect(days).toHaveCount(42);
  await expect(days.first()).toHaveAttribute('data-date', '2026-11-09');
  await expect(days.nth(14)).toHaveAttribute('data-date', '2026-11-23');
  await expect(days.nth(15)).toHaveClass(/\btoday\b/);
  await expect(days.last()).toHaveAttribute('data-date', '2026-12-20');
  await expect(days.last()).toHaveClass(/\bother\b/);
  for (const width of [390, 900, 1440]) {
    await page.setViewportSize({ width, height: 360 });
    await page.evaluate(() => window.scrollTo(0, 10000));
    await expect.poll(() => page.evaluate(() => {
      const title = document.querySelector('.topbar').getBoundingClientRect();
      const header = document.querySelector('#monthWeekdays').getBoundingClientRect();
      return scrollY > 0 && Math.abs(Math.max(0, title.bottom) - header.top) < 2;
    }), { message: `weekday row remains visible at ${width}px` }).toBe(true);
    await page.screenshot({ path: info.outputPath(`sticky-month-weekdays-${width}.png`) });
  }
  await page.locator('#prevMonth').click();
  await page.locator('#nextMonth').click();
  await expect(days.first()).toHaveAttribute('data-date', '2026-10-26');
  await expect(days.first()).toHaveClass(/\bother\b/);
  await expect(days.last()).toHaveClass(/\bother\b/);
  await expect(page.locator('#monthFitToggle')).toHaveCount(0);
});
