const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");

test.use({ serviceWorkers: "block" });

test("worker's overlapping jobs count separately in payroll preview and confirmation", async ({ request, page }) => {
  const app = await startIsolatedTestApp();
  try {
    const date = "2025-06-15";
    const jobs = [
      { title: "Montaža omare", client: "QA stranka A", start: "08:00", end: "12:00" },
      { title: "Nadzor zagona", client: "QA stranka B", start: "11:00", end: "14:00" }
    ];
    // Keep the worker's HTTP session separate from the boss's browser cookies.
    const login = (api, userId) => api.post(app.baseUrl + "/api/test-login", {
      data: { userId, password: TEST_PASSWORD }
    });
    const worker = await login(request, "ibro");
    expect(worker.ok()).toBeTruthy();
    const { csrfToken } = await worker.json();
    const expectedLines = [];
    for (const [index, job] of jobs.entries()) {
      const response = await request.post(app.baseUrl + "/api/todos", {
        headers: { "X-CSRF-Token": csrfToken },
        data: { ...job, date, status: "execution", syncUser: "ibro", assigneeIds: ["ibro"] }
      });
      const result = await response.json();
      expect(response.ok(), result.error).toBeTruthy();
      const entry = result.todos.find(todo => todo.title === job.title);
      expect(entry).toMatchObject({ ...job, date, syncUser: "ibro" });
      expectedLines.push(expect.objectContaining({ ...job, date, todoId: entry.id, minutes: index ? 180 : 240 }));
    }

    expect((await login(page.request, "bojan")).ok()).toBeTruthy();
    await page.goto(app.baseUrl);
    await expect(page.locator("#app")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.locator("#toolsMenu > summary").click();
    await page.locator("#billingMenuBtn").click();
    await page.locator("#billingWorker").selectOption("ibro");
    for (const selector of ["#billingFrom", "#billingTo"]) {
      await page.locator(selector).fill(date);
      await page.locator(selector).blur();
    }
    const checkHours = async () => {
      const hours = page.locator("#billingSummary .billing-summary-row").filter({ hasText: /^Ure/ });
      await expect(hours.locator(".billing-summary-formula")).toHaveText("7 h");
      await expect(page.locator("#billingDayList")).toContainText("Delo: 7 h po");
      await expect(page.locator("#billingDayList .billing-gap-alert")).toHaveCount(0);
      await expect(page.locator(".billing-screen")).not.toContainText(/prekriv/i);
      await expect(page.locator("#appNotice")).not.toContainText(/prekriv/i);
    };
    await checkHours();
    await expect(page.locator("#billingConfirm")).toBeEnabled();
    await page.locator("#billingConfirm").click();
    await expect(page.locator("#appConfirmMessage")).toContainText("Potrdim obračun delavca?");
    await expect(page.locator("#appConfirmMessage")).not.toContainText(/prekriv/i);
    const confirmation = page.waitForResponse(response =>
      response.request().method() === "POST" && response.url() === app.baseUrl + "/api/payrolls");
    await page.locator("#appConfirmAccept").click();
    const response = await confirmation;
    const result = await response.json();
    expect(response.ok(), result.error).toBeTruthy();
    expect(result.payroll).toMatchObject({
      workerId: "ibro", status: "confirmed", from: date, to: date, minutes: 420, hours: 7
    });
    expect(result.payroll.lines).toHaveLength(2);
    expect(result.payroll.lines).toEqual(expect.arrayContaining(expectedLines));
    await expect(page.locator("#billingState")).toContainText("Potrjeno");
    await expect(page.locator("#billingConfirm")).toBeHidden();
    await checkHours();
  } finally {
    await app.stop();
  }
});
