const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");
const { uploads } = require("../../outputs/app-config.defaults.json");

test.use({ serviceWorkers: "block" });
let app;
let csrfToken;
test.beforeEach(async ({ page }) => {
  app = await startIsolatedTestApp();
  const login = await page.request.post(app.baseUrl + "/api/test-login", {
    data: { userId: "bojan", password: TEST_PASSWORD }
  });
  expect(login.ok()).toBeTruthy();
  csrfToken = (await login.json()).csrfToken;
  await page.goto(app.baseUrl);
  await expect(page.locator("#app")).toBeVisible();
  await page.waitForLoadState("networkidle");
});
test.afterEach(async () => { await app?.stop(); });

const bytes = Buffer.alloc(2 * 1048576, 32);
bytes.write("%PDF-1.4\n% QA osnutek\n");
bytes.write("\n%%EOF", bytes.length - 6);
const caption = "Shema vezave – končna";
const comment = page => page.locator("#todoFormPhotoList .todo-form-photo-comment");
const share = page => page.locator("#todoFormPhotoList .share-todo-form-photo");

async function newTask(page, title) {
  await page.locator("#newTodoButton").click();
  await page.getByRole("checkbox", { name: "Bojan", exact: true }).check();
  await page.locator("#todoFormTask").fill(title);
  await page.locator("#todoFormClient").fill("QA priloge");
}

async function attachPdf(page, expectedHours) {
  const started = Date.now();
  const uploaded = page.waitForResponse(response =>
    response.request().method() === "POST" && response.url() === app.baseUrl + "/api/todos/pdf");
  await page.locator("#todoFormAttachmentInput").setInputFiles({
    name: "shema.pdf", mimeType: "application/pdf", buffer: bytes
  });
  const response = await uploaded;
  expect(response.ok()).toBeTruthy();
  const { photo } = await response.json();
  expect(photo.uploadId).toBeTruthy();
  const leaseStart = photo.uploadExpiresAt - expectedHours * 3600000;
  expect(leaseStart).toBeGreaterThanOrEqual(started);
  expect(leaseStart).toBeLessThanOrEqual(Date.now());
  await expect(share(page)).toBeVisible();
  await comment(page).fill(caption);
  return photo;
}

test("new task retains a 14-day upload across reloads and asks for a replacement after expiry", async ({ page }) => {
  await newTask(page, "Osnutek z začasno prilogo");
  const photo = await attachPdf(page, 14 * 24);
  await page.evaluate(() => persistTodoCreationDraft());
  await page.reload({ waitUntil: "networkidle" });
  await expect(share(page)).toBeVisible();
  await expect(comment(page)).toHaveValue(caption);
  // Persist the expired lease in both stores without aging out the draft itself.
  const recoveredId = await page.evaluate(async () => {
    const recovered = state.todoDialogPhotos[0];
    recovered.uploadExpiresAt = Date.now() - 1;
    await persistTodoCreationDraft();
    return recovered.uploadId;
  });
  expect(recoveredId).toBe(photo.uploadId);
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator(".reselect-todo-form-photo")).toHaveText("Izberi znova");
  await expect(comment(page)).toHaveValue(caption);
  await expect(share(page)).toBeHidden();
  await page.locator("#saveTodoDialog").click();
  await expect(page.locator("#todoForm .form-validation-error")).toBeVisible();
  await expect(page.locator("#todoDialog")).toBeVisible();
});

test("a missing upload blocks the save and reselecting it preserves the description", async ({ page }) => {
  const title = "Manjkajoča shema";
  await newTask(page, title);
  const photo = await attachPdf(page, 14 * 24);
  const pending = app.baseUrl + "/api/attachments/" + photo.attachmentId + "/pending?uploadId=" + encodeURIComponent(photo.uploadId);
  const removed = await page.request.delete(pending, { headers: { "X-CSRF-Token": csrfToken }, data: {} });
  expect(removed.ok()).toBeTruthy();
  await page.locator("#saveTodoDialog").click();
  await expect(page.locator(".reselect-todo-form-photo")).toBeVisible();
  const picker = page.waitForEvent("filechooser");
  await page.locator(".reselect-todo-form-photo").click();
  await (await picker).setFiles({ name: "shema.pdf", mimeType: "application/pdf", buffer: bytes });
  await expect(share(page)).toBeVisible();
  await expect(comment(page)).toHaveValue(caption);
  await page.locator("#saveTodoDialog").click();
  await expect(page.locator("#todoDialog")).toBeHidden();
  const items = page.locator(".todo-item", { hasText: title });
  await expect(items).toHaveCount(1);
  await items.locator(".edit-todo").click();
  await expect(comment(page)).toHaveValue(caption);
});

test("queued edit restores a lost server upload from the original local file with its caption", async ({ page }) => {
  const title = "Urejanje ob izpadu povezave";
  await newTask(page, title);
  await page.locator("#saveTodoDialog").click();
  const edit = page.locator(".todo-item", { hasText: title }).first().locator(".edit-todo");
  await edit.click();
  await expect(page.locator("#saveTodoDialog")).toBeEnabled();
  const id = await page.locator("#todoFormId").inputValue();
  expect(id).toBeTruthy();
  const photo = await attachPdf(page, uploads.pendingHours);
  const endpoint = app.baseUrl + "/api/todos/" + id;
  // Disconnect the whole browser. Even the lock DELETE cannot reach the
  // server; sync must reclaim this tab's lock without waiting for expiry.
  await page.route(endpoint, async route => {
    if (route.request().method() !== "PUT") return route.continue();
    await page.context().setOffline(true);
    return route.abort("connectionreset");
  });
  await page.locator("#saveTodoDialog").click();
  await expect(page.locator("#todoDialog")).toBeHidden();
  await expect.poll(() => page.evaluate(async id => {
    const op = (await offlineTodoOps()).find(op => op.todoId === id);
    return op?.localFiles?.map(source => ({
      uploadId: source.uploadId, size: source.file.size, name: source.file.name
    }));
  }, id)).toEqual([{ uploadId: photo.uploadId, size: bytes.length, name: "shema.pdf" }]);
  const fileUrl = app.baseUrl + "/api/attachments/" + photo.attachmentId;
  const removed = await page.request.delete(fileUrl + "/pending?uploadId=" + encodeURIComponent(photo.uploadId), {
    headers: { "X-CSRF-Token": csrfToken }, data: {}
  });
  expect(removed.ok()).toBeTruthy();
  expect((await page.request.get(fileUrl)).status()).toBe(404);

  await page.unroute(endpoint);
  const replacement = page.waitForResponse(response =>
    response.request().method() === "POST" && response.url() === app.baseUrl + "/api/todos/pdf");
  await page.context().setOffline(false);
  const restored = (await (await replacement).json()).photo;
  expect(restored.uploadId).not.toBe(photo.uploadId);
  expect(restored.attachmentId).toBe(photo.attachmentId);
  await expect.poll(() => page.evaluate(async id => (await offlineTodoOps()).some(op => op.todoId === id), id),
    { timeout: 15000 }).toBe(false);
  const saved = await page.request.get(endpoint);
  expect(saved.ok()).toBeTruthy();
  expect((await saved.json()).todo.photos).toEqual([
    expect.objectContaining({ attachmentId: photo.attachmentId, comment: caption })
  ]);
  const downloaded = await page.request.get(fileUrl);
  expect(downloaded.ok()).toBeTruthy();
  expect((await downloaded.body()).equals(bytes)).toBeTruthy();
  await page.reload({ waitUntil: "networkidle" });
  await edit.click();
  await expect(comment(page)).toHaveValue(caption);
});
