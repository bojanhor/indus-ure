const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");

const timed = { title: "Meritve motorja", date: "2032-04-29", start: "09:15", end: "10:00" };
const span = { title: "Povezava omar", date: "2032-06-25", endDate: "2032-06-29" };
const group = { title: "Črpalnica", date: "2032-08-27" };
const member = { title: "Preveri varovalko" };
const undated = { title: "Naroči material" };
const day = (page, date) => page.locator('#calendar .day[data-date="' + date + '"]');

let app;
test.use({ serviceWorkers: "block", viewport: { width: 1240, height: 550 } });
test.beforeEach(async ({ page }) => {
  app = await startIsolatedTestApp();
  const login = await page.request.post(app.baseUrl + "/api/test-login", {
    data: { userId: "bojan", password: TEST_PASSWORD }
  });
  expect(login.ok()).toBeTruthy();
  await page.goto(app.baseUrl);
  await expect(page.locator("#app")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.evaluate(async ({ timed, span, group, member, undated }) => {
    const post = (url, body) => api(url, { method: "POST", body: JSON.stringify(body) });
    const target = await post("/api/task-groups", group);
    for (const task of [timed, span, undated, member]) {
      const result = await post("/api/todos", { ...task, status: "open", assigneeIds: ["bojan"] });
      if (task === member) {
        const source = result.todos.find(todo => todo.title === member.title);
        await post("/api/todos/reorder", {
          sourceId: source.id, targetGroupId: target.id, fromGroupId: "", placement: "after"
        });
      }
    }
    await loadAll();
    state.current = parseDate("2031-02-01");
    state.calendarBrowseMonth = true;
    setView("calendar");
  }, { timed, span, group, member, undated });
  await expect(day(page, "2031-02-01")).toBeVisible();
});
test.afterEach(async () => { await app?.stop(); });

async function locate(page, task) {
  const search = page.locator("#clientSearch");
  await search.fill(task.title);
  const open = page.getByRole("button", { name: "Odpri opravilo: " + task.title, exact: true });
  const result = page.locator("#searchPanel .result").filter({ has: open });
  await result.locator(".search-result-locate").click();
  await expect(search).toHaveValue("");
  await expect(page.locator("#searchPanel")).toBeHidden();
  await expect(page.locator("#todoDialog")).toBeHidden();
  await expect(page.locator("#dayTimelineDialog")).toBeHidden();
}

async function expectLocated(target) {
  await expect(target).toHaveClass(/\bsearch-result-highlight\b/);
  await expect(target).toBeInViewport({ ratio: 0.6 });
  // An intersecting rectangle can still be hidden behind the sticky header.
  await expect.poll(() => target.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return el.contains(hit);
  })).toBe(true);
}

test("month magnifier jumps to another month and locates the start of a multi-day event", async ({ page }) => {
  await expect(day(page, timed.date)).toHaveCount(0);
  await locate(page, timed);
  await expectLocated(day(page, timed.date).locator(".day-todo.month-timed").filter({ hasText: timed.title }));
  await expect(page.locator("#todoLayout")).toBeHidden();
  await locate(page, span);
  await expectLocated(day(page, span.date).locator(".day-multiday-event.is-span-start").filter({ hasText: span.title }));
  await expect(page.locator("#todoLayout")).toBeHidden();
});

test("phone: locate a member on the inherited date, expand its group and highlight the member itself", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 720 });
  await locate(page, member);
  const folder = day(page, group.date).locator(".month-group").filter({ hasText: group.title });
  await expectLocated(folder.locator(".month-group-members .task-group-event-link").filter({ hasText: member.title }));
  await expect(folder.locator(".month-group-toggle")).toHaveAttribute("aria-expanded", "true");
  await expect(folder.locator(".month-group-head .search-result-highlight")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("member-highlight.png") });
  await expect(page.locator("#todoLayout")).toBeHidden();
  const stored = await page.evaluate(async title => (await api("/api/todos")).todos.find(t => t.title === title), member.title);
  expect([stored.date, stored.endDate]).toEqual([group.date, group.date]);
});

test("reveal a filtered task or group without widening the calendar or moving a visible week", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(date => {
    state.current = parseDate(date);
    state.calendarWorkerIds = [];
    renderMonth();
  }, group.date);
  const firstDay = page.locator("#calendar .day").first();
  const start = await firstDay.getAttribute("data-date");
  const card = day(page, group.date).locator(".task-group-cal");
  await expect(card).toHaveCount(0);
  await page.locator("#clientSearch").fill(group.title);
  await page.getByRole("button", { name: "Pokaži skupino v koledarju: " + group.title }).click();
  await expectLocated(card);
  await expect(card).toHaveCSS("outline-style", "solid");
  await locate(page, member);
  await expectLocated(day(page, group.date).locator(".task-group-event-link"));
  await expect(firstDay).toHaveAttribute("data-date", start);
  await page.locator("#calendarOrdinaryFilter").uncheck();
  await locate(page, timed);
  await expectLocated(day(page, timed.date).locator(".day-todo.month-timed"));
  await expect(page.locator("#calendarOrdinaryFilter")).not.toBeChecked();
  await expect(page.locator("#calendarWorkerFilter summary")).toHaveText("Nihče");
  await page.evaluate(() => renderMonth());
  await expect(day(page, timed.date).locator(".day-todo.month-timed")).toHaveCount(0);
});

test("undated task falls back to the board; locating a dated task from the board stays there", async ({ page }) => {
  for (const task of [undated, timed]) {
    await locate(page, task);
    await expectLocated(page.locator("#todoItems .todo-item:not([data-todo-ordering-reference])").filter({ hasText: task.title }));
    await expect(page.locator("#todoItems [data-todo-ordering-reference].search-result-highlight")).toHaveCount(0);
    await expect(page.locator("#calendar")).toBeHidden();
  }
});

test("completed results show only the selected entry while the completed filter stays off", async ({ page }) => {
  const selected = { title: "Testiranje pogona", date: "2032-05-04" };
  await page.evaluate(async selected => {
    const post = (url, body) => api(url, { method: "POST", body: JSON.stringify(body) });
    const { client } = await post("/api/clients", { name: "Preizkus iskanja" });
    for (const [index, title] of [selected.title, "Drugi vpis"].entries()) {
      await post("/api/todos", { title, date: selected.date, status: "execution",
        start: index ? "10:00" : "08:00", end: index ? "11:00" : "09:00",
        syncUser: "ibro", assigneeIds: ["ibro"], clientId: client.clientId, client: client.name });
    }
    await loadAll();
  }, selected);
  await page.locator("#clientSearch").fill(selected.title);
  await page.locator('[data-search-filter="completed"]').check();
  await locate(page, selected);
  const result = day(page, selected.date).locator(".day-todo");
  await expectLocated(result);
  await expect(result).toContainText(selected.title);
  await expect(page.locator("#calendarCompletedFilter")).not.toBeChecked();
});
