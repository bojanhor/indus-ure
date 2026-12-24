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
});

async function addPhotos(page, advance = false) {
  // Use different local photographs independently of the server image codecs.
  await page.evaluate(isAdvance => {
    const canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 1200;
    const ctx = canvas.getContext("2d");
    const photos = ["Leva omara", "Desna omara"].map((comment, i) => {
      ctx.fillStyle = i ? "#6d8e82" : "#255d7a";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return { id: "qa-" + i, name: i + ".jpg", comment, mimeType: "image/jpeg", data: canvas.toDataURL("image/jpeg") };
    });
    if (isAdvance) {
      state.advancePhotos = photos;
      renderAdvancePhotos();
    } else {
      state.todoDialogPhotos = photos;
      renderTodoFormPhotos();
    }
  }, advance);
}

test("phone preview edits only the displayed caption, navigates and persists through save", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.locator("#newTodoButton").click();
  await page.getByRole("checkbox", { name: "Bojan", exact: true }).check();
  await page.locator("#todoFormTask").fill("Opis v predogledu QA");
  await page.locator("#todoFormClient").fill("Omare QA");
  await addPhotos(page);
  const row = page.locator("#todoFormPhotoList .todo-form-attachment-preview");
  const fields = page.locator("#todoFormPhotoList .todo-form-photo-comment");
  await row.first().click();
  const preview = page.locator("#attachmentPreviewDialog");
  const caption = page.locator("#attachmentPreviewComment");
  await expect(caption).toHaveValue("Leva omara");
  await expect(caption).toBeEditable();
  await expect(caption).not.toBeFocused();
  await expect(caption).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#attachmentPreviewImage")).toBeInViewport({ ratio: 1 });
  await preview.screenshot({ path: test.info().outputPath("caption-phone.png") });
  await caption.fill("Leva omara – zgoraj");
  await caption.press("ArrowRight");
  await expect(page.locator("#attachmentPreviewPosition")).toHaveText("1/2");
  await page.locator("#attachmentPreviewNext").click();
  await expect(caption).toHaveValue("Desna omara");
  await expect(page.locator("#attachmentPreviewPrevious")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(caption).toHaveValue("Leva omara – zgoraj");
  await page.keyboard.press("ArrowRight");
  await expect(caption).toHaveValue("Desna omara");
  await caption.fill("Desna omara – spodaj");
  await caption.press("Enter");
  await expect(preview).toBeVisible();
  await page.locator("#attachmentPreviewPrevious").click();
  await expect(caption).toHaveValue("Leva omara – zgoraj");
  await page.getByRole("button", { name: "Zapri predogled" }).click();
  await expect(fields.first()).toHaveValue("Leva omara – zgoraj");
  await expect(fields.last()).toHaveValue("Desna omara – spodaj");
  await page.locator("#saveTodoDialog").click();
  const task = page.locator(".todo-item", { hasText: "Opis v predogledu QA" }).first();
  await task.locator(".edit-todo").click();
  await expect(fields.first()).toHaveValue("Leva omara – zgoraj");
  await expect(fields.last()).toHaveValue("Desna omara – spodaj");
});

test("locked and detached photos cannot change a draft, even with matching IDs", async ({ page }) => {
  await page.locator("#newTodoButton").click();
  await addPhotos(page);
  const caption = page.locator("#attachmentPreviewComment");
  const close = page.getByRole("button", { name: "Zapri predogled" });
  const field = page.locator("#todoFormPhotoList .todo-form-photo-comment").first();
  await page.evaluate(() => openAttachmentPreview({ ...state.todoDialogPhotos[0], comment: "Iz poročila" }));
  await expect(caption).toHaveValue("Iz poročila");
  await expect(caption).not.toBeEditable();
  await close.click();
  await page.evaluate(() => setTodoFormClientBillingLock({ id: "locked", settlementEdit: { clientLocked: true, fields: [] } }));
  await expect(field).toBeDisabled();
  await page.locator("#todoFormPhotoList .todo-form-attachment-preview").first().click();
  await expect(caption).toHaveValue("Leva omara");
  await expect(caption).not.toBeEditable();
  await expect(page.locator("#attachmentPreviewEdit")).toBeHidden();
  await close.click();
  await expect(field).toHaveValue("Leva omara");
});

test("advance preview uses only the financial proof's caption", async ({ page }) => {
  await page.locator("#toolsMenu > summary").click();
  await page.locator("#billingMenuBtn").click();
  await page.locator("#billingWorker").selectOption("ibro");
  await page.locator('[data-billing-range-preset="today"]').click();
  await page.locator("#billingAddAdvance").click();
  await addPhotos(page, true);
  await page.locator("#advancePhotoList .advance-photo-preview").last().click();
  const caption = page.locator("#attachmentPreviewComment");
  await expect(caption).toHaveValue("Desna omara");
  await expect(page.locator("#attachmentPreviewEdit")).toBeHidden();
  await caption.fill("Dokazilo za nakup");
  await page.getByRole("button", { name: "Zapri predogled" }).click();
  const fields = page.locator("#advancePhotoList .todo-form-photo-comment");
  await expect(fields.first()).toHaveValue("Leva omara");
  await expect(fields.last()).toHaveValue("Dokazilo za nakup");
  expect(await page.evaluate(() => state.advancePhotos[1].comment)).toBe("Dokazilo za nakup");
});
