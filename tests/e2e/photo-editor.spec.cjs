const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");

test.use({ serviceWorkers: "block" });
let app;
const title = "Urejanje fotografij omare";
const canvas = page => page.locator("#photoEditorCanvas");
const control = (page, id) => page.locator("#photoEditor" + id);
const items = page => page.evaluate(() => state.photoEditor.scene.items);
const photoRows = page => page.locator("#todoFormPhotoList .todo-form-photo-row");

test.beforeEach(async ({ page }) => {
  app = await startIsolatedTestApp();
  const login = await page.request.post(app.baseUrl + "/api/test-login", {
    data: { userId: "bojan", password: TEST_PASSWORD }
  });
  expect(login.ok()).toBeTruthy();
  await page.goto(app.baseUrl);
  await expect(page.locator("#app")).toBeVisible();
  await page.waitForLoadState("networkidle");
});
test.afterEach(async () => { await app?.stop(); });

async function createTask(page) {
  // Save real inline PNGs via the task API. Editing, reloading and downloading
  // then use the protected server URLs, independent of host image codecs.
  const todo = await page.evaluate(async title => {
    const photos = ["Leva omara", "Desna omara"].map((comment, i) => {
      const c = document.createElement("canvas");
      c.width = i ? 600 : 960;
      c.height = i ? 800 : 720;
      const ctx = c.getContext("2d");
      ctx.fillStyle = i ? "#b9daca" : "#dde7eb";
      ctx.fillRect(0, 0, c.width, c.height);
      return { name: "omara-" + i + ".png", comment, data: c.toDataURL("image/png") };
    });
    const data = await api("/api/todos", { method: "POST", body: JSON.stringify({
      title, client: "QA priloge", status: "open", assigneeIds: ["bojan"], photos
    }) });
    return data.todos.find(todo => todo.title === title);
  }, title);
  expect(todo.photos).toHaveLength(2);
  await openTask(page);
  return todo;
}

async function openTask(page) {
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".todo-item", { hasText: title }).first().locator(".edit-todo").click();
  await expect(page.locator("#saveTodoDialog")).toBeEnabled();
  await expect(photoRows(page)).toHaveCount(2);
}

async function startEditor(page, index = 0) {
  await photoRows(page).nth(index).locator(".edit-todo-form-photo").click();
  await expect(control(page, "Dialog")).toBeVisible();
  await expect(canvas(page)).toBeVisible();
}

async function saveTask(page, id) {
  await control(page, "Save").click();
  await expect(control(page, "Dialog")).toBeHidden();
  await page.locator("#saveTodoDialog").click();
  await expect(page.locator("#todoDialog")).toBeHidden();
  const saved = await page.request.get(app.baseUrl + "/api/todos/" + id);
  expect(saved.ok()).toBeTruthy();
  return (await saved.json()).todo.photos;
}

async function dimensions(page) {
  return canvas(page).evaluate(c => [c.width, c.height]);
}

async function point(page, x, y) {
  const box = await canvas(page).boundingBox();
  return { x: box.x + box.width * x, y: box.y + box.height * y };
}

async function drag(page, from, to) {
  const a = await point(page, ...from), b = await point(page, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 10 });
  await page.mouse.up();
}

async function tap(page, x, y) {
  const p = await point(page, x, y);
  await page.touchscreen.tap(p.x, p.y);
}

async function setCaption(page, text) {
  if (!await control(page, "Caption").isVisible()) await control(page, "CaptionToggle").click();
  await control(page, "Caption").fill(text);
  await control(page, "Caption").blur();
}

async function expectVisibleMarks(page, url) {
  // The untouched fixture is a single solid colour. Count changed pixels in
  // the actual served image, not the selection overlay drawn by the editor.
  const painted = await page.evaluate(async url => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const c = document.createElement("canvas");
    c.width = image.naturalWidth;
    c.height = image.naturalHeight;
    const ctx = c.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const rgba = ctx.getImageData(0, 0, c.width, c.height).data;
    let count = 0;
    for (let i = 4; i < rgba.length; i += 4) {
      if (Math.abs(rgba[i] - rgba[0]) + Math.abs(rgba[i + 1] - rgba[1]) + Math.abs(rgba[i + 2] - rgba[2]) > 75) count++;
    }
    return count;
  }, url);
  expect(painted).toBeGreaterThan(50);
}

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("rotated and cropped text stays visible, selectable and editable at the transformed point", async ({ page }) => {
    const todo = await createTask(page);
    await startEditor(page);
    await control(page, "AddText").tap();
    await tap(page, 0.63, 0.36);
    await control(page, "Text").fill("K1");
    await control(page, "ConfirmPending").tap();
    const [label] = await items(page);
    await control(page, "FinishText").tap();
    await control(page, "More").tap();
    await control(page, "RotateRight").tap();
    await expect.poll(() => dimensions(page)).toEqual([720, 960]);
    await control(page, "More").tap();
    await control(page, "Crop").tap();
    await control(page, "ConfirmPending").tap();
    const [saved] = await saveTask(page, todo.id);
    const { turn, crop, height, source } = saved.imageEdit;
    expect(turn).toBe(1);
    expect(crop.w).toBeLessThan(720);
    expect(crop.h).toBeLessThan(960);
    expect(source.attachmentId).toBe(todo.photos[0].attachmentId);
    await expectVisibleMarks(page, saved.url);
    await openTask(page);
    await startEditor(page);
    await expect.poll(() => dimensions(page)).toEqual([crop.w, crop.h]);
    expect(await items(page)).toEqual([expect.objectContaining({ id: label.id, text: "K1" })]);
    // Clockwise quarter turn in original coordinates, then translate by the crop.
    await tap(page, (height - label.y - crop.x) / crop.w, (label.x - crop.y) / crop.h);
    await control(page, "EditText").tap();
    await expect(control(page, "Text")).toHaveValue("K1");
    await control(page, "Text").fill("K2");
    await control(page, "ConfirmPending").tap();
    const [revised] = await saveTask(page, todo.id);
    expect(revised.imageEdit).toMatchObject({
      source, crop, turn, items: [{ id: label.id, text: "K2" }]
    });
    await expectVisibleMarks(page, revised.url);
  });

  test("double tap zooms and fits; two fingers zoom without adding a stroke", async ({ page, browserName }) => {
    await createTask(page);
    await startEditor(page);
    const width = async () => (await canvas(page).boundingBox()).width;
    const base = await width();
    const p = await point(page, 0.5, 0.5);
    const doubleTap = async () => {
      await page.touchscreen.tap(p.x, p.y);
      await page.touchscreen.tap(p.x, p.y);
    };
    await doubleTap();
    await expect.poll(width).toBeGreaterThan(base * 1.8);
    await doubleTap();
    await expect.poll(width).toBeCloseTo(base, 0);

    // Playwright's cross-browser Touchscreen has tap only. Use Chromium's
    // native multi-pointer input for pinch, including an interrupted stroke.
    if (browserName === "chromium") {
      const touch = await page.context().newCDPSession(page);
      const send = (type, ...touchPoints) => touch.send("Input.dispatchTouchEvent", { type, touchPoints });
      const left = { ...p, id: 1, x: p.x - 45 }, right = { ...p, id: 2, x: p.x + 45 };
      try {
        await send("touchStart", { ...left, x: left.x - 15 });
        await send("touchMove", left);
        await send("touchStart", left, right);
        await send("touchMove", { ...left, x: left.x - 50 }, { ...right, x: right.x + 50 });
        await send("touchEnd");
      } finally { await touch.detach(); }
      await expect.poll(width).toBeGreaterThan(base * 1.5);
    }
    expect(await items(page)).toEqual([]);
    await expect(control(page, "Undo")).toBeDisabled();
    await control(page, "Close").tap();
    await expect(control(page, "Dialog")).toBeHidden();
  });

  test("tap to place, resize and re-edit multiline text on the original after saving the task", async ({ page }) => {
    const todo = await createTask(page);
    const original = todo.photos[0].attachmentId;
    await startEditor(page);
    await control(page, "AddText").tap();
    await tap(page, 0.42, 0.44);
    const text = control(page, "Text");
    await text.fill("Priklop\nČrpalka");
    await control(page, "ConfirmPending").tap();
    await expect(control(page, "EditText")).toBeVisible();
    const [label] = await items(page);
    expect(label).toMatchObject({ type: "text", text: "Priklop\nČrpalka" });
    await control(page, "TextLarger").tap();
    expect((await items(page))[0].size).toBeGreaterThan(label.size);
    await control(page, "EditText").tap();
    await expect(text).toHaveValue(label.text);
    await text.fill("Črpalka\nŠt. 2");
    await control(page, "ConfirmPending").tap();
    await expect.poll(() => items(page)).toEqual([
      expect.objectContaining({ id: label.id, text: "Črpalka\nŠt. 2" })
    ]);
    await control(page, "FinishText").tap();
    await setCaption(page, "Leva – oznaka");
    const [saved, other] = await saveTask(page, todo.id);
    expect(saved.comment).toBe("Leva – oznaka");
    expect(saved.imageEdit.source.attachmentId).toBe(original);
    expect(saved.attachmentId).not.toBe(original);
    expect(saved.thumbnailUrl).toContain(saved.attachmentId + "/thumbnail");
    await expectVisibleMarks(page, saved.thumbnailUrl);
    expect(other.attachmentId).toBe(todo.photos[1].attachmentId);
    await expectVisibleMarks(page, saved.url);

    await openTask(page);
    await expect(photoRows(page).first().locator(".todo-form-photo-comment")).toHaveValue(saved.comment);
    await startEditor(page);
    const [recovered] = await items(page);
    expect(recovered).toMatchObject({ id: label.id, type: "text", text: "Črpalka\nŠt. 2" });
    const [w, h] = await dimensions(page);
    await tap(page, recovered.x / w, recovered.y / h);
    if (!await text.isVisible()) await control(page, "EditText").tap();
    await expect(text).toHaveValue(recovered.text);
    await text.fill("Popravljeno");
    await control(page, "ConfirmPending").tap();
    const [revised] = await saveTask(page, todo.id);
    expect(revised.imageEdit.source.attachmentId).toBe(original);
    expect(revised.attachmentId).not.toBe(saved.attachmentId);
    expect(revised.comment).toBe(saved.comment);
    await openTask(page);
    await startEditor(page);
    expect(await items(page)).toEqual([
      expect.objectContaining({ id: label.id, text: "Popravljeno" })
    ]);
  });
});

test("small phone: edge placement, keyboard space, outline, hold to compare and interrupted save", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  const todo = await createTask(page);
  await startEditor(page);
  await control(page, "AddText").click();
  await canvas(page).click({ position: { x: 8, y: 30 } });
  await expect(control(page, "Text")).toBeFocused();
  await page.setViewportSize({ width: 360, height: 385 });
  const text = "Leva omara – dovod 3 × 25 A\nPreveri sponko PE";
  await control(page, "Text").fill(text);
  await expect(control(page, "ConfirmPending")).toBeInViewport();
  await expect(control(page, "Text")).toBeInViewport();
  await expect.poll(() => control(page, "Shell").evaluate(el => el.clientHeight)).toBeGreaterThan(110);
  await page.screenshot({ path: test.info().outputPath("text-phone.png") });
  await control(page, "ConfirmPending").click();
  expect((await items(page))[0]).toMatchObject({ text, color: "#ffffff", background: false });
  await page.setViewportSize({ width: 360, height: 760 });
  await control(page, "FinishText").click();
  const p = await point(page, .8, .8);
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  await expect(control(page, "Hint")).toHaveText("Izvirnik");
  await page.mouse.up();
  await expect(control(page, "Hint")).toBeHidden();
  await control(page, "Save").click();
  const path = app.baseUrl + "/api/todos/" + todo.id;
  await page.route(path, async route => {
    if (route.request().method() !== "PUT") return route.continue();
    await page.context().setOffline(true);
    await route.abort("connectionreset");
  });
  await page.locator("#saveTodoDialog").click();
  await expect(page.locator("#todoDialog")).toBeHidden();
  await expect.poll(() => page.evaluate(async () => (await offlineTodoOps())[0]?.todo.photos[0].imageEdit?.items[0].text)).toBe(text);
  await page.unroute(path);
  await page.context().setOffline(false);
  await expect.poll(() => page.evaluate(async () => (await offlineTodoOps()).length), { timeout: 15000 }).toBe(0);
  const saved = (await (await page.request.get(path)).json()).todo.photos[0];
  expect(saved.imageEdit.source.attachmentId).toBe(todo.photos[0].attachmentId);
  expect(saved.imageEdit.items[0].text).toBe(text);
  await expectVisibleMarks(page, saved.url);
});

test("desktop tools: draw shapes, erase by touch point, undo, redo, crop, rotate, clear and discard", async ({ page }) => {
  const todo = await createTask(page);
  await startEditor(page);
  const types = () => items(page).then(list => list.map(item => item.type));
  const tools = [["Arrow", "arrow"], ["Circle", "circle"], ["Rect", "rect"], ["Marker", "marker"], ["Draw", "pen"]];
  for (const [i, [name]] of tools.entries()) {
    await control(page, name).click();
    const x = 0.08 + i * 0.18;
    await drag(page, [x, 0.20], [x + 0.12, 0.60]);
    expect(await types()).toEqual(tools.slice(0, i + 1).map(pair => pair[1]));
  }
  await control(page, "Number").click();
  const number = await point(page, 0.3, 0.8);
  await page.mouse.click(number.x, number.y);
  const all = ["arrow", "circle", "rect", "marker", "pen", "number"];
  expect(await types()).toEqual(all);
  await control(page, "Eraser").click();
  await drag(page, [0.83, 0.4], [0.89, 0.4]);
  expect(await types()).toEqual(all.filter(type => type !== "pen"));
  await control(page, "Undo").click();
  expect(await types()).toEqual(all);
  await control(page, "Redo").click();
  expect(await types()).toEqual(all.filter(type => type !== "pen"));

  const [width, height] = await dimensions(page);
  await control(page, "RotateRight").click();
  await expect.poll(() => dimensions(page)).toEqual([height, width]);
  await control(page, "Crop").click();
  await drag(page, [0.05, 0.05], [0.95, 0.95]);
  await control(page, "ConfirmPending").click();
  await expect.poll(async () => (await dimensions(page))[0]).toBeLessThan(height);
  await control(page, "Undo").click();
  await expect.poll(() => dimensions(page)).toEqual([height, width]);
  if (!await control(page, "Clear").isVisible()) await control(page, "More").click();
  await control(page, "Clear").click();
  expect(await types()).toEqual([]);
  await control(page, "Undo").click();
  expect(await types()).toEqual(all.filter(type => type !== "pen"));
  await control(page, "Close").click();
  await expect(control(page, "Discard")).toBeVisible();
  await control(page, "Discard").click();
  await expect(control(page, "Dialog")).toBeHidden();
  await startEditor(page);
  expect(await items(page)).toEqual([]);
  expect(await dimensions(page)).toEqual([width, height]);
  expect(await page.evaluate(() => state.todoDialogPhotos[0].attachmentId)).toBe(todo.photos[0].attachmentId);
});

test("next and previous keep edits and captions separate until the task is saved", async ({ page }) => {
  const todo = await createTask(page);
  await startEditor(page);
  await control(page, "Arrow").click();
  await drag(page, [0.2, 0.3], [0.7, 0.6]);
  await setCaption(page, "Leva – dovod");
  await control(page, "Next").click();
  await expect.poll(() => dimensions(page)).toEqual([600, 800]);
  expect(await items(page)).toEqual([]);
  await control(page, "Rect").click();
  await drag(page, [0.25, 0.2], [0.7, 0.75]);
  await setCaption(page, "Desna – izhod");
  await control(page, "Prev").click();
  await expect.poll(() => dimensions(page)).toEqual([960, 720]);
  expect(await items(page)).toEqual([expect.objectContaining({ type: "arrow" })]);
  const before = await page.request.get(app.baseUrl + "/api/todos/" + todo.id);
  expect((await before.json()).todo.photos.map(photo => photo.comment)).toEqual(["Leva omara", "Desna omara"]);
  const saved = await saveTask(page, todo.id);
  expect(saved.map(photo => photo.comment)).toEqual(["Leva – dovod", "Desna – izhod"]);
  expect(saved.map(photo => photo.imageEdit.source.attachmentId)).toEqual(todo.photos.map(photo => photo.attachmentId));
  for (const photo of saved) await expectVisibleMarks(page, photo.url);
  await openTask(page);
  await startEditor(page, 1);
  expect(await items(page)).toEqual([expect.objectContaining({ type: "rect" })]);
});
