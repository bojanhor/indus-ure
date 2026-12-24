const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");

let app;
test.beforeAll(async () => { app = await startIsolatedTestApp(); });
test.afterAll(async () => { await app?.stop(); });

async function setHours(page, start, end) {
  // The visible picker updates these hidden controls. A partial interval
  // cannot be entered through the dial, which also suggests an end time.
  for (const [selector, value] of [["#todoFormStart", start], ["#todoFormEnd", end]]) {
    await page.locator(selector).evaluate((input, value) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
  }
}

function trackCreates(page) {
  const mutations = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/todos") mutations.push(request.url());
  });
  return mutations;
}

for (const userId of ["bojan", "ibro"]) {
  for (const width of [390, 1280]) {
    test(`${userId}: brez stranke ostane urejevalnik odprt (${width}px)`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      try {
        await page.goto(app.baseUrl);
        await page.locator("#localTestUser").selectOption(userId);
        await page.locator("#localTestPassword").fill(TEST_PASSWORD);
        await page.locator("#localTestLoginBtn").click();
        await expect(page.locator("#app")).toBeVisible();
        if (userId === "bojan") {
          await page.locator("#activeWorkContext").click();
          await page.locator('[data-work-context="worker:bojan"]').click();
        }
        await page.locator("#writeHoursButton").click();
        await expect(page.locator("#todoDialog")).toBeVisible();
        await page.locator("#todoFormTask").fill("Vpis brez stranke");
        const mutations = trackCreates(page);
        // A missing client must be reported first, even if both times are missing.
        for (const [start, end] of [["08:00", "09:00"], ["", ""]]) {
          await setHours(page, start, end);
          await page.locator("#saveTodoDialog").click();
          await expect(page.locator("#todoDialog")).toBeVisible();
          await expect(page.locator("#todoForm")).toContainText("Za vpis ur izberi stranko.");
          await expect(page.locator("#todoFormClient")).toBeFocused();
          await expect(page.locator("#appConfirmDialog")).toBeHidden();
          expect(mutations).toEqual([]);
        }
        await page.screenshot({ path: test.info().outputPath("missing-client.png") });
      } finally {
        await context.close();
      }
    });
  }
}

test("incomplete hours with a client stay unsaved and focus the visible time picker", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(app.baseUrl);
  await page.locator("#localTestUser").selectOption("ibro");
  await page.locator("#localTestPassword").fill(TEST_PASSWORD);
  await page.locator("#localTestLoginBtn").click();
  await expect(page.locator("#app")).toBeVisible();
  await page.locator("#writeHoursButton").click();
  await page.locator("#todoFormClient").fill("QA stranka");
  await page.locator("#todoFormTask").fill("Vpis brez popolne ure");
  const mutations = trackCreates(page);
  const error = page.locator("#todoForm .form-validation-error");
  for (const [start, target] of [["", "#todoFormQuickTimeStart"], ["08:00", "#todoFormQuickTimeEnd"]]) {
    await setHours(page, start, "");
    await page.locator("#saveTodoDialog").click();
    await expect(page.locator("#todoDialog")).toBeVisible();
    await expect(error).toBeVisible();
    await expect(error).toHaveText("Vnesi obe uri: od in do.");
    const button = page.locator(target);
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute("aria-invalid", "true");
    await expect(button).toHaveAttribute("aria-describedby", /todoForm-validation-error/);
    await expect(button).toBeFocused();
    await expect(page.locator("#todoFormClient")).toHaveValue("QA stranka");
    await expect(page.locator("#todoFormStart")).toHaveValue(start);
    await expect(page.locator("#todoFormEnd")).toHaveValue("");
    await expect(page.locator("#appConfirmDialog")).toBeHidden();
    await expect(page.locator("#dayTimelineDialog")).toBeHidden();
    expect(mutations).toEqual([]);
  }
  // Correct the incomplete entry without leaving the form.
  await page.locator("#todoFormQuickTimeEnd").click();
  await page.locator('#todoFormQuickTimeDial [data-time-picker-hour="10"]').click();
  await page.locator('#todoFormQuickTimeDial [data-time-picker-minute="0"]').click();
  await expect(error).toBeHidden();
  await page.locator("#todoFormBillingKm").fill("5");
  await page.locator("#todoFormClientKm").fill("5");
  const saved = page.waitForResponse(response => response.request().method() === "POST"
    && new URL(response.url()).pathname === "/api/todos");
  await page.locator("#saveTodoDialog").click();
  const response = await saved;
  expect(response.ok()).toBeTruthy();
  const data = await response.json();
  expect(data.todos.filter(item => item.title === "Vpis brez popolne ure")).toEqual([
    expect.objectContaining({ start: "08:00", end: "10:00", hoursNeedsReview: false })
  ]);
  expect(mutations).toHaveLength(1);
});
