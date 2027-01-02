const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");

test.use({ serviceWorkers: "block" });
let app;
test.beforeAll(async () => { app = await startIsolatedTestApp(); });
test.afterAll(async () => { await app?.stop(); });

async function newTask(page, title) {
  await page.goto(app.baseUrl);
  await page.locator("#localTestUser").selectOption("bojan");
  await page.locator("#localTestPassword").fill(TEST_PASSWORD);
  await page.locator("#localTestLoginBtn").click();
  await expect(page.locator("#app")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.locator("#newTodoButton").click();
  await page.getByRole("checkbox", { name: "Bojan", exact: true }).check();
  await page.locator("#todoFormTask").fill(title);
  await page.locator("#todoFormClient").fill("QA priloge");
  return page.locator("#todoFormPhotoList .todo-form-photo-row");
}

test("Docs and Sheets remain external links after saving and reopening a task", async ({ page, context }) => {
  const title = "Zunanji povezavi do dokumenta in preglednice";
  const urls = [
    "https://docs.google.com/document/d/qa_document_123/edit?usp=sharing",
    "https://docs.google.com/spreadsheets/d/qa_sheet_123/edit#gid=42"
  ];
  const requests = [];
  await context.route(/^https:\/\/docs\.google\.com\//, route => {
    requests.push(route.request().url());
    return route.fulfill({ contentType: "text/html", body: "<title>Local test destination</title>" });
  });
  await newTask(page, title);
  await expect(page.locator("[data-create-drive]")).toHaveCount(0);
  for (const url of urls) {
    await page.locator("#todoFormAttachmentMenu summary").click();
    await page.locator("#showTodoDriveLink").click();
    await page.locator("#todoFormDriveLink").fill(url);
    await page.locator("#addTodoDriveLink").click();
  }
  await page.locator("#saveTodoDialog").click();
  await expect(page.locator("#todoDialog")).toBeHidden();
  await page.locator(".todo-item", { hasText: title }).first().locator(".edit-todo").click();
  const restricted = page.locator("#todoFormDriveFileList [data-google-login-required]");
  await expect(restricted).toHaveCount(2);
  for (const button of await restricted.all()) {
    await button.click();
    await expect(page.locator("#todoDialog .modal-global-notice")).toContainText("v Ure prijavi z Googlom");
  }
  await expect(page.locator("#todoFormDriveFileList a")).toHaveCount(0);
  expect(context.pages()).toHaveLength(1);
  expect(requests).toEqual([]);
  await page.locator("#saveTodoDialog").click();
  await expect(page.locator("#todoDialog")).toBeHidden();

  // Only simulate the server session indicator; no real OAuth or Drive request.
  await page.route(/\/api\/(me|bootstrap)(\?|$)/, async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, googleSignedIn: true } });
  });
  await page.reload();
  await page.locator(".todo-item", { hasText: title }).first().locator(".edit-todo").click();
  const links = page.locator("#todoFormDriveFileList a");
  await expect(links).toHaveCount(2);
  expect(requests).toEqual([]);
  for (const [i, url] of urls.entries()) {
    await expect(links.nth(i)).toHaveAttribute("href", url);
    const [opened] = await Promise.all([context.waitForEvent("page"), links.nth(i).click()]);
    await expect(opened).toHaveTitle("Local test destination");
    await opened.close();
  }
  expect(requests).toHaveLength(2);
});

// Hold the response, not the UI, so typing can race with a real upload completion.
async function holdFirst(page, kind, respond) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let requests = 0;
  await page.route("**/api/todos/" + kind, async route => {
    const attempt = ++requests;
    if (attempt === 1) await gate;
    await respond(route, attempt);
  });
  return { release, count: () => requests };
}

const png = {
  name: "omara.png",
  mimeType: "image/png",
  buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64")
};
const video = { name: "zagon.mp4", mimeType: "video/mp4", buffer: Buffer.from("test video") };
const rejectUpload = route => route.fulfill({ status: 503, json: { error: "Prenos prekinjen (QA)" } });
function acceptUpload(route, file, token) {
  const url = "data:" + file.mimeType + ";base64," + file.buffer.toString("base64");
  return route.fulfill({ status: 201, json: { photo: {
    id: "server-" + token, attachmentId: token.repeat(64), name: file.name,
    mimeType: file.mimeType, comment: "", url, thumbnailUrl: file === png ? url : ""
  } } });
}

test("PDF comment survives an upload failure, retry and real save/reopen", async ({ page }) => {
  const title = "PDF s pripisom med prenosom";
  const row = await newTask(page, title);
  const input = row.locator(".todo-form-photo-comment");
  const upload = await holdFirst(page, "pdf", (route, attempt) => attempt === 1 ? rejectUpload(route) : route.continue());
  const bytes = Buffer.alloc(2 * 1048576, 32);
  bytes.write("%PDF-1.4\n");
  bytes.write("\n%%EOF", bytes.length - 6);
  const submitted = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url() === app.baseUrl + "/api/todos") submitted.push(request.postDataJSON());
  });
  try {
    await page.locator("#todoFormAttachmentInput").setInputFiles({ name: "shema.pdf", mimeType: "application/pdf", buffer: bytes });
    await expect.poll(upload.count).toBe(1);
    await expect(row.locator("progress")).toBeVisible();
    await input.fill("Shema vezave");
    upload.release();
    await expect(row.locator(".todo-form-video-error")).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("Shema vezave");
    await page.locator("#saveTodoDialog").click();
    await expect(page.locator("#todoForm .form-validation-error")).toBeVisible();
    await expect(page.locator("#todoDialog")).toBeVisible();
    expect(submitted).toHaveLength(0);
    await input.fill("Shema vezave – končna");
    await row.locator(".retry-todo-form-photo").click();
    await expect.poll(upload.count).toBe(2);
    await expect(row.locator(".share-todo-form-photo")).toBeVisible();
    await expect(input).toHaveValue("Shema vezave – končna");
    await expect(page.locator("#todoForm .form-validation-error")).toBeHidden();
    await page.locator("#saveTodoDialog").click();
    await expect(page.locator("#todoDialog")).toBeHidden();
    await page.locator(".todo-item", { hasText: title }).first().locator(".edit-todo").click();
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("shema.pdf");
    await expect(input).toHaveValue("Shema vezave – končna");
    expect(submitted).toHaveLength(1);
    expect(submitted[0].photos).toHaveLength(1);
    expect(submitted[0].photos[0].comment).toBe("Shema vezave – končna");
  } finally { upload.release(); }
});

test("phone: local photo preview and queued video captions survive delayed responses and retry", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const rows = await newTask(page, "Fotografija in posnetek");
  const image = await holdFirst(page, "image", route => acceptUpload(route, png, "a"));
  const clip = await holdFirst(page, "video", (route, attempt) => attempt === 1 ? rejectUpload(route) : acceptUpload(route, video, "b"));
  try {
    await page.locator("#todoFormAttachmentInput").setInputFiles([png, video]);
    await expect.poll(image.count).toBe(1);
    await expect(rows).toHaveCount(2);
    const picture = rows.first().locator("img");
    await expect(picture).toBeVisible();
    await expect.poll(() => picture.evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    const photoComment = rows.first().locator(".todo-form-photo-comment");
    const videoComment = rows.last().locator(".todo-form-photo-comment");
    await photoComment.fill("Pred zagonom");
    await videoComment.fill("Zagon");
    image.release();
    await expect(rows.first().locator(".edit-todo-form-photo")).toBeVisible();
    await expect(photoComment).toHaveValue("Pred zagonom");
    await expect(videoComment).toBeFocused();
    await expect.poll(clip.count).toBe(1);
    await videoComment.press("End");
    await page.keyboard.insertText(" pogona");
    clip.release();
    await expect(rows.last().locator(".todo-form-video-error")).toBeVisible();
    await expect(videoComment).toBeFocused();
    await expect(videoComment).toHaveValue("Zagon pogona");
    await rows.last().locator(".retry-todo-form-photo").click();
    await expect(rows.last().locator(".share-todo-form-photo")).toBeVisible();
    await expect(videoComment).toHaveValue("Zagon pogona");
    expect(image.count()).toBe(1);
    expect(clip.count()).toBe(2);
  } finally {
    image.release();
    clip.release();
  }
});

test("a rejected photo keeps its thumbnail, focus and caption through retry", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const row = await newTask(page, "Slika na terenu");
  const image = await holdFirst(page, "image", (route, attempt) => attempt === 1 ? rejectUpload(route) : acceptUpload(route, png, "c"));
  const caption = row.locator("input");
  try {
    await page.locator("#todoFormCameraInput").setInputFiles(png);
    await expect.poll(image.count).toBe(1);
    await caption.fill("Leva omara");
    const source = await row.locator("img").getAttribute("src");
    expect(source).toMatch(/^blob:/);
    image.release();
    await expect(row.locator(".todo-form-video-error")).toBeVisible();
    await expect(row.locator("img")).toHaveAttribute("src", source);
    await expect.poll(() => row.locator("img").evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    await expect(caption).toBeFocused();
    expect(await row.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBeTruthy();
    await row.screenshot({ path: test.info().outputPath("photo-retry-mobile.png") });
    await caption.press("End");
    await page.keyboard.insertText(" – zgoraj");
    await row.locator(".retry-todo-form-photo").click();
    await expect(row.locator(".edit-todo-form-photo")).toBeVisible();
    await expect(caption).toHaveValue("Leva omara – zgoraj");
    expect(image.count()).toBe(2);
  } finally { image.release(); }
});

test("rejected update keeps pending PDF and description in the existing editor until saved", async ({ page }) => {
  const title = "Dopolnitev načrta";
  const row = await newTask(page, title);
  const save = page.locator("#saveTodoDialog");
  await save.click();
  const edit = page.locator(".todo-item", { hasText: title }).first().locator(".edit-todo");
  await edit.click();
  await expect(save).toBeEnabled();
  const deleted = [];
  page.on("request", req => {
    if (req.method() === "DELETE" && new URL(req.url()).pathname.endsWith("/pending")) deleted.push(req.url());
  });
  const bytes = Buffer.alloc(1600000, 32);
  bytes.write("%PDF-1.4\n");
  bytes.write("\n%%EOF", bytes.length - 6);
  await page.locator("#todoFormAttachmentInput").setInputFiles({ name: "nov.pdf", mimeType: "application/pdf", buffer: bytes });
  await expect(row.locator(".share-todo-form-photo")).toBeVisible();
  await row.locator("input").fill("Popravek mer");
  let first = true;
  await page.route("**/api/todos/*", route => {
    if (!first || route.request().method() !== "PUT") return route.continue();
    first = false;
    return route.fulfill({ status: 400, json: { error: "Preizkus zavrnitve" } });
  });
  await save.click();
  await expect(page.locator("#todoForm .form-validation-error")).toContainText("Preizkus zavrnitve");
  await expect(row.locator("input")).toHaveValue("Popravek mer");
  await save.click();
  await expect(page.locator("#todoDialog")).toBeHidden();
  await edit.click();
  await expect(row.locator("input")).toHaveValue("Popravek mer");
  expect(deleted).toEqual([]);
});

test("recovered creation draft lets the user reselect a failed file without losing its caption", async ({ page }) => {
  const row = await newTask(page, "Obnova osnutka s prilogo");
  await page.route("**/api/todos/image", rejectUpload, { times: 1 });
  await page.locator("#todoFormAttachmentInput").setInputFiles(png);
  await expect(row.locator(".retry-todo-form-photo")).toBeVisible();
  await row.locator(".todo-form-photo-comment").fill("Razdelilna omara");
  await expect.poll(() => page.evaluate(() => {
    const record = Object.entries(localStorage).find(([key]) => key.startsWith("indus-ure-creation-draft:"));
    return record?.[1] || "";
  })).toContain("Razdelilna omara");
  await page.reload({ waitUntil: "networkidle" });
  await expect(row.locator(".todo-form-photo-comment")).toHaveValue("Razdelilna omara");
  await page.route("**/api/todos/image", route => acceptUpload(route, png, "b"));
  const choose = page.waitForEvent("filechooser");
  await row.locator(".reselect-todo-form-photo").click();
  await (await choose).setFiles(png);
  await expect(row.locator(".edit-todo-form-photo")).toBeVisible();
  await expect(row.locator(".todo-form-photo-comment")).toHaveValue("Razdelilna omara");
  await expect(row).toHaveCount(1);
});

test("one failed photo does not stop the rest and an offline JPEG keeps its caption", async ({ page }) => {
  const rows = await newTask(page, "Dve fotografiji na terenu");
  const upload = await holdFirst(page, "image", (route, attempt) => attempt === 1 ? rejectUpload(route) : route.abort());
  try {
    await page.locator("#todoFormAttachmentInput").setInputFiles([png, { ...png, name: "ozicenje.png" }]);
    await rows.last().locator("input").fill("Ožičenje");
    // The second image starts offline. A dropped in-flight transfer now
    // retries automatically instead of silently switching to a local JPEG.
    await page.evaluate(() => Object.defineProperty(navigator, "onLine", { value: false, configurable: true }));
    upload.release();
    await expect(rows.first().locator(".retry-todo-form-photo")).toBeVisible();
    await expect(rows.last()).toContainText("Slika je pripravljena v napravi");
    await rows.first().locator(".remove-todo-form-photo").click();
    await expect(rows).toHaveCount(1);
    await expect(rows.locator("input")).toHaveValue("Ožičenje");
    await expect(rows.locator("img")).toHaveAttribute("src", /^data:image\/jpeg;base64,/);
    expect(upload.count()).toBe(1);
  } finally { upload.release(); }
});

test("closing a slow batch cannot attach its remaining files to another task", async ({ page }) => {
  const rows = await newTask(page, "Prvotna naloga");
  const image = await holdFirst(page, "image", (route, attempt) => acceptUpload(route, png, attempt === 1 ? "c" : "d"));
  try {
    const request = page.waitForRequest("**/api/todos/image");
    await page.locator("#todoFormAttachmentInput").setInputFiles([png, { ...png, name: "druga.png" }]);
    const first = await request;
    await expect(rows).toHaveCount(2);
    await rows.first().locator(".todo-form-photo-comment").fill("Stari obrazec");
    await page.locator("#closeTodoDialog").click();
    await expect(page.locator("#todoDialog")).toBeHidden();
    await page.locator("#newTodoButton").click();
    await page.locator("#todoFormTask").fill("Druga naloga");
    image.release();
    // Closing may also explicitly abort the first XHR.
    const response = await first.response();
    if (response) await response.finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(rows).toHaveCount(0);
    await expect(page.locator("#todoFormTask")).toHaveValue("Druga naloga");
    expect(image.count()).toBe(1);
  } finally { image.release(); }
});
