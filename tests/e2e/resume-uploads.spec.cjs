const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");

test.use({ serviceWorkers: "block" });
let app;
test.beforeAll(async () => { app = await startIsolatedTestApp(); });
test.afterAll(async () => { await app?.stop(); });

test.beforeEach(async ({ page }) => {
  await page.goto(app.baseUrl);
  await page.locator("#localTestUser").selectOption("bojan");
  await page.locator("#localTestPassword").fill(TEST_PASSWORD);
  await page.locator("#localTestLoginBtn").click();
  await expect(page.locator("#app")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.locator("#newTodoButton").click();
  await page.getByRole("checkbox", { name: "Bojan", exact: true }).check();
  await page.locator("#todoFormClient").fill("QA priloge");
});

test("reconnecting resumes the large PDF from the server offset, preserving focus, caption and bytes", async ({ page }) => {
  const title = "Nadaljevanje velikega PDF";
  await page.locator("#todoFormTask").fill(title);
  const chunk = 4 * 1024 * 1024;
  const bytes = Buffer.alloc(2 * chunk + 12345, 32);
  bytes.write("%PDF-1.4\n% prva stran\n");
  bytes.fill(65, chunk, 2 * chunk);
  bytes.fill(66, 2 * chunk);
  bytes.write("\n%%EOF", bytes.length - 6);
  const range = (start, end) => `bytes ${start}-${end - 1}/${bytes.length}`;
  const requests = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let interrupted = false;
  const checks = [];
  page.on("response", response => {
    if (interrupted && response.request().method() === "GET" && response.url() === requests[0]?.url) {
      checks.push(response);
    }
  });
  // Only the second request is dropped. All other bytes, status checks and
  // the final attachment download go through the isolated test server.
  await page.route("**/api/uploads/pdf/*", async route => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    requests.push({ url: req.url(), range: req.headers()["content-range"] });
    if (requests.length !== 2) return route.continue();
    await gate;
    interrupted = true;
    return route.abort("connectionreset");
  });
  const row = page.locator("#todoFormPhotoList .todo-form-photo-row");
  const caption = row.locator(".todo-form-photo-comment");
  try {
    await page.locator("#todoFormAttachmentInput").setInputFiles({
      name: "velika-shema.pdf", mimeType: "application/pdf", buffer: bytes
    });
    await expect.poll(() => requests.length).toBe(2);
    await expect(row.locator("progress")).toBeVisible();
    await caption.fill("Trifazna shema");
    release();
    await expect(row.locator(".retry-todo-form-photo")).toBeVisible();
    await expect(caption).toBeFocused();
    await caption.press("End");
    await page.keyboard.insertText(" – končna");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(row.locator(".share-todo-form-photo")).toBeVisible({ timeout: 20000 });
    await expect(caption).toBeFocused();
    await expect(caption).toHaveValue("Trifazna shema – končna");
    expect(checks.length).toBeGreaterThan(0);
    expect(await checks[0].json()).toMatchObject({ offset: chunk });
    expect(new Set(requests.map(item => item.url)).size).toBe(1);
    expect(requests.map(item => item.range)).toEqual([
      range(0, chunk), range(chunk, 2 * chunk), range(chunk, 2 * chunk), range(2 * chunk, bytes.length)
    ]);

    const saved = page.waitForRequest(req => req.method() === "POST" && req.url() === app.baseUrl + "/api/todos");
    await page.locator("#saveTodoDialog").click();
    const photos = (await saved).postDataJSON().photos;
    await expect(page.locator("#todoDialog")).toBeHidden();
    expect(photos).toHaveLength(1);
    expect(photos[0].comment).toBe("Trifazna shema – končna");
    await page.locator(".todo-item", { hasText: title }).first().locator(".edit-todo").click();
    await expect(caption).toHaveValue("Trifazna shema – končna");
    const file = await page.request.get(app.baseUrl + "/api/attachments/" + photos[0].attachmentId);
    expect(file.ok()).toBeTruthy();
    expect((await file.body()).equals(bytes)).toBeTruthy();
  } finally { release(); }
});

test("Fotografiraj še eno opens the camera again and keeps the first caption", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#todoFormTask").fill("Zaporedni fotografiji");
  const buffer = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  const source = "data:image/png;base64," + buffer.toString("base64");
  const picture = name => ({ name, buffer, mimeType: "image/png" });
  let count = 0;
  await page.route("**/api/todos/image", route => {
    const id = String(++count);
    return route.fulfill({ status: 201, json: { photo: {
      id, attachmentId: id.repeat(64), name: id + ".png", mimeType: "image/png",
      comment: "", url: source, thumbnailUrl: source
    } } });
  });
  const again = page.locator("#todoCaptureAgain");
  const rows = page.locator("#todoFormPhotoList .todo-form-photo-row");
  await expect(again).toBeHidden();
  await page.locator("#todoFormCameraInput").setInputFiles(picture("1.png"));
  await expect(rows.first().locator(".share-todo-form-photo")).toBeVisible();
  await rows.first().locator(".todo-form-photo-comment").fill("Leva omara");
  const picker = page.waitForEvent("filechooser");
  await again.click();
  const chooser = await picker;
  expect(await chooser.element().getAttribute("id")).toBe("todoFormCameraInput");
  expect(await chooser.element().getAttribute("capture")).toBe("environment");
  await chooser.setFiles(picture("2.png"));
  await expect(rows).toHaveCount(2);
  await expect(rows.last().locator(".share-todo-form-photo")).toBeVisible();
  await expect(rows.last().locator(".todo-form-photo-comment")).toHaveValue("");
  await rows.last().locator(".todo-form-photo-comment").fill("Desna omara");
  await expect(rows.first().locator(".todo-form-photo-comment")).toHaveValue("Leva omara");
  await expect(page.locator("#todoFormAttachmentMenu")).not.toHaveAttribute("open", "");
  expect(count).toBe(2);
});
