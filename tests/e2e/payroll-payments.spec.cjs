const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");

const period = "2025-06-15";
const submit = page => page.locator('#paymentForm button[type="submit"]');
const list = page => page.locator("#billingPayments");
const rows = page => list(page).locator(".billing-financial-row.payment, .billing-payment-row");
const eur = amount => amount.toFixed(2).replace(".", ",") + " EUR";

test.use({ serviceWorkers: "block", timezoneId: "Europe/Ljubljana" });
let app, payroll;
test.beforeEach(async ({ page }) => {
  app = await startIsolatedTestApp();
  const login = await page.request.post(app.baseUrl + "/api/test-login", {
    data: { userId: "bojan", password: TEST_PASSWORD }
  });
  expect(login.ok()).toBeTruthy();
  const { csrfToken } = await login.json();
  const post = async (path, data) => {
    const response = await page.request.post(app.baseUrl + path, { headers: { "X-CSRF-Token": csrfToken }, data });
    const result = await response.json();
    expect(response.ok(), result.error).toBeTruthy();
    return result;
  };
  await post("/api/todos", {
    title: "Obračun pred izplačilom", client: "QA stranka", date: period, start: "08:00", end: "12:00",
    status: "execution", syncUser: "ibro", assigneeIds: ["ibro"], billingHourlyRate: 15, workFromHome: true
  });
  ({ payroll } = await post("/api/payrolls", { workerId: "ibro", from: period, to: period }));
  expect(payroll).toMatchObject({ status: "confirmed", remainingAmount: 60 });
  await openPayroll(page);
});
test.afterEach(async () => { await app?.stop(); });

async function openPayroll(page) {
  await page.goto(app.baseUrl);
  await expect(page.locator("#app")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.locator("#toolsMenu > summary").click();
  await page.locator("#billingMenuBtn").click();
  await page.locator("#billingWorker").selectOption("ibro");
  if (await page.locator("#billingFrom").inputValue() !== period) await page.locator("#billingPrevMonth").click();
  await expect(page.locator("#billingFrom")).toHaveValue(period);
  await expect(page.locator("#billingTo")).toHaveValue(period);
  await expect(page.locator("#billingState")).toContainText("Potrjeno");
}

async function startPayment(page, amount, note) {
  await page.locator("#billingAddPayment").click();
  await page.locator("#paymentAmount").fill(String(amount).replace(".", ","));
  await page.locator("#paymentNote").fill(note);
}

async function storedPayroll(page) {
  const response = await page.request.get(app.baseUrl + "/api/payrolls");
  expect(response.ok()).toBeTruthy();
  return (await response.json()).payrolls.find(item => item.id === payroll.id);
}

async function checkPayments(page, count, remaining) {
  await expect(page.locator("#paymentDialog")).toBeHidden();
  await expect(rows(page)).toHaveCount(count);
  await expect(page.locator("#billingSummary .is-payout .billing-summary-value")).toHaveText(eur(remaining));
  const saved = await storedPayroll(page);
  expect(saved.remainingAmount).toBe(remaining);
  expect(saved.payments).toHaveLength(count);
  for (const payment of saved.payments) {
    const remove = page.locator('.delete-billing-payment[data-payment-id="' + payment.id + '"]');
    const row = rows(page).filter({ has: remove });
    await expect(row).toBeVisible();
    await expect(row).toContainText(eur(payment.amount));
    await expect(row).toContainText(payment.note);
    const date = new Date(payment.createdAt);
    const localDate = date.toLocaleDateString("sv-SE", { timeZone: "Europe/Ljubljana" });
    expect(localDate > period).toBe(true);
    await expect(row).toContainText(date.toLocaleDateString("sl-SI", { timeZone: "Europe/Ljubljana" }));
    await expect(remove).toBeVisible();
    await expect(page.locator("#billingDayList")).not.toContainText(payment.note);
  }
  await expect(page.locator("#billingDayList .payment, #billingDayList .delete-billing-payment")).toHaveCount(0);
  return saved;
}

test("later payments appear once on the original payroll and deleting one restores the balance", async ({ page }) => {
  await startPayment(page, 12.5, "Gotovina – prvi del");
  await submit(page).click();
  await checkPayments(page, 1, 47.5);
  await startPayment(page, 15, "Nakazilo – drugi del");
  await submit(page).click();
  await checkPayments(page, 2, 32.5);
  await openPayroll(page);
  await checkPayments(page, 2, 32.5);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(rows(page)).toHaveCount(2);
  for (const row of await rows(page).all()) {
    expect(await row.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  }
  await list(page).screenshot({ path: test.info().outputPath("payments-phone.png") });
  await rows(page).filter({ hasText: "Gotovina – prvi del" }).locator(".delete-billing-payment").click();
  await page.locator("#appConfirmAccept").click();
  const saved = await checkPayments(page, 1, 45);
  expect(saved.payments[0]).toMatchObject({ amount: 15, note: "Nakazilo – drugi del" });
  await expect(list(page)).not.toContainText("Gotovina – prvi del");
});

test("lost payment response retries the same operation; an intentional identical payment is separate", async ({ page }) => {
  const requests = [];
  let release, accepted;
  const hold = new Promise(resolve => { release = resolve; });
  await page.route(app.baseUrl + "/api/payrolls/" + payroll.id + "/payments", async route => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    requests.push(request.postDataJSON());
    if (requests.length !== 1) return route.continue();
    // The real server commits before the user loses the first response.
    accepted = await route.fetch();
    await hold;
    await route.abort("failed");
  });

  const note = "Izplačilo v gotovini";
  await startPayment(page, 10, note);
  try {
    await submit(page).click();
    // A second submit (e.g. Enter) must be guarded as well as a second click.
    await page.locator("#paymentForm").evaluate(form => form.requestSubmit());
    await expect(submit(page)).toBeDisabled();
    await expect.poll(() => accepted?.ok()).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ amount: 10, note, clientMutationId: expect.stringMatching(/\S+/) });
    expect((await storedPayroll(page)).payments).toHaveLength(1);
  } finally { release(); }

  await expect(page.locator("#paymentForm .form-validation-error")).toBeVisible();
  await expect(submit(page)).toBeEnabled();
  await expect(page.locator("#paymentNote")).toHaveValue(note);
  await submit(page).click();
  const retried = await checkPayments(page, 1, 50);
  expect(requests).toHaveLength(2);
  expect(requests[1].clientMutationId).toBe(requests[0].clientMutationId);
  expect(retried.payments[0].id).toBe((await accepted.json()).payroll.payments[0].id);

  await startPayment(page, 10, note);
  await submit(page).click();
  const paid = await checkPayments(page, 2, 40);
  expect(requests).toHaveLength(3);
  expect(requests[2]).toMatchObject({ amount: 10, note, clientMutationId: expect.stringMatching(/\S+/) });
  expect(requests[2].clientMutationId).not.toBe(requests[0].clientMutationId);
  expect(new Set(paid.payments.map(payment => payment.id)).size).toBe(2);
});
