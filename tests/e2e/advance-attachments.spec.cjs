const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");

test.use({ serviceWorkers: "block" });
let app;
test.beforeAll(async () => { app = await startIsolatedTestApp(); });
test.afterAll(async () => { await app?.stop(); });

test.beforeEach(async ({ page }) => {
  const login = await page.request.post(app.baseUrl + "/api/test-login", {
    data: { userId: "bojan", password: TEST_PASSWORD }
  });
  expect(login.ok()).toBeTruthy();
  await page.goto(app.baseUrl);
  await expect(page.locator("#app")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.locator("#toolsMenu > summary").click();
  await page.locator("#billingMenuBtn").click();
  await page.locator("#billingWorker").selectOption("ibro");
  await page.locator('[data-billing-range-preset="today"]').click();
});

function proof(name) {
  // Above the local PDF thumbnail limit: exercise the streamed upload directly.
  const buffer = Buffer.alloc(1600000, 32);
  buffer.write("%PDF-1.4\n% " + name + "\n");
  buffer.write("\n%%EOF", buffer.length - 6);
  return { name, mimeType: "application/pdf", buffer };
}

async function holdFirstPdf(page, finish) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let count = 0;
  await page.route("**/api/todos/pdf", async route => {
    if (++count !== 1) return route.continue();
    await gate;
    await finish(route);
  });
  return { release, count: () => count };
}

for (const [kind, button, endpoint] of [
  ["advance", "#billingAddAdvance", "/api/advances"],
  ["purchase", "#billingAddPurchase", "/api/personal-purchases"]
]) {
  test(kind + ": proof caption survives failure, retry and real save/reopen", async ({ page }) => {
    const reason = "QA dokazilo – " + kind;
    const file = proof(kind + ".pdf");
    const submitted = [];
    page.on("request", req => {
      if (req.method() === "POST" && req.url() === app.baseUrl + endpoint) submitted.push(req.postDataJSON());
    });
    await page.locator(button).click();
    await expect(page.locator("#advanceWorker")).toHaveValue("ibro");
    await page.locator("#advanceAmount").fill("12,50");
    await page.locator("#advanceReason").fill(reason);
    const row = page.locator("#advancePhotoList .todo-form-photo-row");
    const caption = row.locator(".todo-form-photo-comment");
    const save = page.locator("#saveAdvance");
    const upload = await holdFirstPdf(page, route => route.fulfill({
      status: 422, json: { error: "Prvi prenos dokazila zavrnjen (QA)" }
    }));
    try {
      await page.locator("#advancePdfInput").setInputFiles(file);
      await expect.poll(upload.count).toBe(1);
      await expect(row.locator("progress")).toBeVisible();
      await caption.fill("Prejemek");
      if (await save.isEnabled()) await save.click();
      await expect(page.locator("#advanceDialog")).toBeVisible();
      await caption.fill("Prejemek za material");
      upload.release();
      await expect(row.locator(".todo-form-video-error")).toBeVisible();
      await expect(caption).toHaveValue("Prejemek za material");
      if (await save.isEnabled()) await save.click();
      await expect(page.locator("#advanceDialog")).toBeVisible();
      expect(submitted).toHaveLength(0);
      await caption.fill("Račun za material");
      await row.locator(".retry-todo-form-photo").click();
      await expect.poll(upload.count).toBe(2);
      await expect(row.locator(".advance-photo-preview")).toBeEnabled();
      await expect(row.locator("progress")).toHaveCount(0);
      await expect(caption).toHaveValue("Račun za material");
      await save.click();
      await expect(page.locator("#advanceDialog")).toBeHidden();
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatchObject({ person: "ibro", reason, amount: 12.5 });
      expect(submitted[0].photos).toHaveLength(1);
      const { attachmentId } = submitted[0].photos[0];
      expect(attachmentId).toMatch(/^[a-f0-9]{64}$/);
      const entry = page.locator("#billingDayList .billing-financial-row." + kind, { hasText: reason });
      await entry.locator(".edit-billing-" + kind).click();
      await expect(row).toHaveCount(1);
      await expect(row).toContainText(file.name);
      await expect(caption).toHaveValue("Račun za material");
      const saved = await page.request.get(app.baseUrl + "/api/attachments/" + attachmentId);
      expect(saved.ok()).toBeTruthy();
      expect((await saved.body()).equals(file.buffer)).toBeTruthy();
    } finally { upload.release(); }
  });
}

test("a late advance upload and the rest of its batch cannot enter a new purchase", async ({ page }) => {
  await page.locator("#billingAddAdvance").click();
  const upload = await holdFirstPdf(page, route => route.continue());
  const rows = page.locator("#advancePhotoList .todo-form-photo-row");
  try {
    const started = page.waitForRequest("**/api/todos/pdf");
    await page.locator("#advancePdfInput").setInputFiles([proof("prvo.pdf"), proof("drugo.pdf")]);
    const first = await started;
    await expect(rows).toHaveCount(2);
    await rows.first().locator(".todo-form-photo-comment").fill("Samo za založeni denar");
    await page.locator("#closeAdvanceDialog").click();
    await expect(page.locator("#advanceDialog")).toBeHidden();
    await page.locator("#billingAddPurchase").click();
    await page.locator("#advanceReason").fill("Drug vnos");
    upload.release();
    const response = await first.response();
    if (response) await response.finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(rows).toHaveCount(0);
    await expect(page.locator("#advanceReason")).toHaveValue("Drug vnos");
    expect(upload.count()).toBe(1);
  } finally { upload.release(); }
});
