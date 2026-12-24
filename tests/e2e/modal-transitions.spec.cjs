const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");

const date = "2032-04-28";
const cell = '#calendar .day[data-date="' + date + '"]';
let app;
test.use({ serviceWorkers: "block", viewport: { width: 390, height: 740 } });
test.beforeEach(async ({ page }) => {
  app = await startIsolatedTestApp();
  const login = await page.request.post(app.baseUrl + "/api/test-login", {
    data: { userId: "bojan", password: TEST_PASSWORD }
  });
  expect(login.ok()).toBeTruthy();
  await page.goto(app.baseUrl);
  await expect(page.locator("#app")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.evaluate(date => {
    state.current = parseDate(date);
    state.calendarBrowseMonth = true;
    setView("calendar");
  }, date);
});
test.afterEach(async () => { await app?.stop(); });

// Simulate history traversal that hasn't completed yet. No elapsed-time
// threshold: the new screen must not depend on history.back() at all.
async function watchSwap(page) {
  await page.evaluate(() => {
    const savedBack = history.back;
    const stats = { back: 0, uncovered: 0, unlocked: 0, length: history.length };
    history.back = () => { stats.back++; };
    const locked = () => document.body.classList.contains("modal-open");
    const observer = new MutationObserver(() => { if (!locked()) stats.unlocked++; });
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    let handle;
    function sample() {
      if (![...document.querySelectorAll("dialog[open]")].some(d => d.getClientRects().length)) stats.uncovered++;
      handle = requestAnimationFrame(sample);
    }
    sample();
    window.stopWatchingSwap = () => {
      observer.disconnect();
      cancelAnimationFrame(handle);
      history.back = savedBack;
      return { ...stats, delta: history.length - stats.length, current: history.state.indusUreModal?.dialogId };
    };
  });
}

async function checkSwap(page, id) {
  await expect(page.locator("#" + id)).toBeVisible({ timeout: 2000 });
  const stats = await page.evaluate(async () => {
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    return window.stopWatchingSwap();
  });
  expect(stats).toMatchObject({ back: 0, uncovered: 0, unlocked: 0, delta: 0, current: id });
  await expect(page.locator("dialog[open]")).toHaveCount(1);
}

for (const target of ["taskGroup", "absence"]) {
  test("month plus swaps directly to " + target + " and Back returns to the calendar", async ({ page }) => {
    await page.locator(cell + " .quick-add").click();
    await expect(page.locator("#todoDialog")).toBeVisible();
    await watchSwap(page);
    await page.locator(target === "taskGroup" ? "#todoCreationGroup" : "#todoCreationAbsence").click();
    await checkSwap(page, target + "Dialog");
    await expect(page.locator("#" + target + "Date")).toHaveValue(date);
    await page.goBack();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(page.locator("body")).not.toHaveClass(/modal-open/);
    await expect(page.locator(cell)).toBeInViewport();
  });
}

test("switch creation tabs in place, keep the draft, and do not leave a pending upload", async ({ page }) => {
  await page.locator(cell + " .quick-add").click();
  await page.locator("#todoFormTask").fill("Osnutek za preskus");
  await watchSwap(page);
  for (const mode of ["hours", "material", "note", "task"]) {
    const tab = page.locator('#todoCreationTabs [data-create-mode="' + mode + '"]');
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
  }
  await checkSwap(page, "todoDialog");
  await expect(page.locator("#todoFormTask")).toHaveValue("Osnutek za preskus");
  await page.evaluate(() => state.todoDialogPhotos.push({ uploading: true, name: "test.jpg" }));
  for (const id of ["todoCreationGroup", "todoCreationAbsence"]) {
    await page.locator("#" + id).click();
    await expect(page.locator("#todoDialog")).toBeVisible();
    await expect(page.locator("#todoDialog .modal-global-notice")).toContainText("prenos prilog");
  }
  await page.evaluate(() => { state.todoDialogPhotos = []; });
  await page.locator("#todoCreationGroup").click();
  await expect(page.locator("#taskGroupDate")).toHaveValue(date);
  await page.locator("#closeTaskGroup").click();
  await page.waitForFunction(() => !document.querySelector("dialog[open]") && !modalHistoryIgnoreNextPopstate);
  await page.locator(cell + " .quick-add").click();
  await expect(page.locator("#todoFormTask")).toHaveValue("Osnutek za preskus");
});

test("daily editor swap keeps the backdrop and Back closes the actual topmost dialog", async ({ page }) => {
  await page.locator(cell + " .day-edit-hint").click();
  await page.locator("#dayAbsenceButton").click();
  await expect(page.locator("#absenceDialog")).toBeVisible();
  await page.goBack();
  await expect(page.locator("#absenceDialog")).toBeHidden();
  await expect(page.locator("#dayTimelineDialog")).toBeVisible();
  await watchSwap(page);
  await page.evaluate(() => openNewTodoFromDayTimeline($("dayTimeline").getBoundingClientRect().top + 100));
  await checkSwap(page, "todoDialog");
  await watchSwap(page);
  await page.locator("#closeTodoDialog").click();
  await checkSwap(page, "dayTimelineDialog");
});

test("a slow draft read gives feedback and cannot open over a later day selection", async ({ page }) => {
  const add = page.locator(cell + " .quick-add");
  await page.evaluate(() => {
    const original = indexedDB.open.bind(indexedDB);
    indexedDB.open = (...args) => {
      const request = original(...args);
      request.addEventListener("success", event => {
        event.stopImmediatePropagation();
        window.finishRead = () => { indexedDB.open = original; request.onsuccess(event); };
      });
      return request;
    };
  });
  await add.click();
  await expect(add).toHaveAttribute("aria-busy", "true");
  await page.locator(cell + " .day-edit-hint").click();
  await expect(page.locator("#dayTimelineDialog")).toBeVisible();
  await page.evaluate(() => window.finishRead());
  await expect(add).not.toHaveAttribute("aria-busy", "true");
  await expect(page.locator("#todoDialog")).toBeHidden();
});
