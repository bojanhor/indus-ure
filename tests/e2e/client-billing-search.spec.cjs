const { test, expect } = require("@playwright/test");
const { TEST_PASSWORD, startIsolatedTestApp } = require("./test-app.cjs");
let app;
test.beforeAll(async () => { app = await startIsolatedTestApp(); });
test.afterAll(async () => { await app?.stop(); });

async function openFixture(page) {
  await page.goto(app.baseUrl);
  await page.locator("#localTestUser").selectOption("bojan");
  await page.locator("#localTestPassword").fill(TEST_PASSWORD);
  const hydrated = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/bootstrap" && !new URL(response.url()).search);
  await page.locator("#localTestLoginBtn").click();
  await expect(page.locator("#app")).toBeVisible();
  await hydrated;
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => {
    state.clients = Array.from({ length: 250 }, (_, i) => ({ id: `qa-client-${i}`, name: `QA stranka ${i}`, search: `Vzdevek ${i}` }));
    state.todos = Array.from({ length: 600 }, (_, i) => ({
      id: `qa-event-${i}`, clientId: `qa-client-${i % 250}`, client: `QA stranka ${i % 250}`,
      title: `Menjava konektorja in kamere z dolgim podrobnim naslovom, ki mora ostati v celoti viden tudi na telefonu ${i}`,
      notes: "Večvrstični podroben opis izvedenih del in uporabljenega materiala. ".repeat(14),
      status: "execution", done: true, date: "2026-09-14", start: "08:00", end: "09:30",
      syncUser: "ibro", createdBy: "ibro", assigneeIds: ["ibro"], photos: [], driveFiles: []
    }));
    state.entries = []; state.clientBills = [];
    state.showClientPending = true; state.showClientBilled = false;
    state.reportClient = ""; state.reportClientId = "";
    $("reportClient").value = "";
    setView("report"); renderReport();
  });
}

test("billing search builds the directory once, keeps exact matches in overview and restores filtered Back", async ({ page }) => {
  await openFixture(page);
  const measurement = await page.evaluate(() => {
    const original = allClientRecords;
    let builds = 0;
    allClientRecords = function () { if (!clientLookupSnapshot) builds++; return original(); };
    const start = performance.now();
    try { renderReport(); return { ms: performance.now() - start, builds }; }
    finally { allClientRecords = original; }
  });
  expect(measurement.builds).toBe(1);
  expect(measurement.ms).toBeLessThan(1000);
  console.log("600-event billing render:", measurement);
  await page.locator("#reportClient").fill("QA stranka 249");
  await expect(page.locator(".open-client-report")).toHaveCount(1);
  await expect(page.locator("#reportClient")).toBeVisible();
  await expect(page.locator("#reportBackToClients")).toBeHidden();
  await page.locator("#reportClient").press("Enter");
  await expect(page.locator("#clientDetailTitle")).toHaveText("Poročilo: QA stranka 249");
  await page.locator("#reportBackToClients").click();
  await expect(page.locator("#reportClient")).toHaveValue("QA stranka 249");
  await expect(page.locator(".open-client-report")).toHaveCount(1);
  await page.locator("#reportClient").press("Escape");
  await expect(page.locator(".open-client-report")).toHaveCount(250);
  await page.locator("#reportClient").fill("Vzdevek 249");
  await expect(page.locator(".open-client-report")).toHaveCount(1);
});

test("billing filters give search more space and its clear icon only clears the query", async ({ page }, info) => {
  await openFixture(page);
  const search = page.getByRole("searchbox", { name: "Išči stranko" });
  const sort = page.getByLabel("Razvrsti stranke");
  const billed = page.getByRole("checkbox", { name: "Prikaži obračunano" });
  const clear = page.getByRole("button", { name: "Počisti iskanje" });
  expect((await search.boundingBox()).width).toBeGreaterThan((await sort.boundingBox()).width);
  await expect(clear).toBeHidden();
  await sort.selectOption("oldest");
  await billed.check();
  await search.fill("QA stranka 249");
  await expect(page.locator(".open-client-report")).toHaveCount(1);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const [field, icon] = await Promise.all([search.boundingBox(), clear.boundingBox()]);
    expect(icon.x).toBeGreaterThan(field.x);
    expect(icon.x + icon.width).toBeLessThanOrEqual(field.x + field.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBeTruthy();
    await page.screenshot({ path: info.outputPath(`billing-filters-${width}.png`) });
  }
  await clear.click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(sort).toHaveValue("oldest");
  await expect(billed).toBeChecked();
  await expect(page.locator(".open-client-report")).toHaveCount(250);
});

test("saving from the client report pencil keeps the edited row at the same scroll position", async ({ page }) => {
  await openFixture(page);
  const id = await page.evaluate(async () => {
    const clientName = "QA dolg obračun stranke";
    const { client } = await api("/api/clients", { method: "POST", body: JSON.stringify({ name: clientName }) });
    let target;
    for (let i = 0; i < 12; i++) {
      const title = `Preskus položaja ${String(i).padStart(2, "0")}`;
      const { todos } = await api("/api/todos", { method: "POST", body: JSON.stringify({
        client: clientName, clientId: client.clientId, title, status: "execution", done: true,
        date: shiftDateKey(dateKey(new Date()), -12 + i), start: "08:00", end: "09:00", assigneeIds: ["bojan"],
        clientKm: 2, billingKm: 2
      }) });
      if (i === 7) target = todos.find(todo => todo.title === title);
    }
    await loadAll();
    openClientReport(clientName, client.clientId);
    return target.id;
  });
  const button = page.locator(`.client-billing-edit-button[data-todo-id="${id}"]`);
  const row = button.locator("xpath=ancestor::article");
  await button.evaluate(button => button.scrollIntoView({ block: "center" }));
  const offset = await row.evaluate(row => row.getBoundingClientRect().top);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
  await button.click();
  await expect(page.locator("#todoFormTask")).toHaveValue("Preskus položaja 07");
  await page.locator("#todoFormNotes").fill("Posodobljen opis pri preskusu položaja.");
  await page.locator("#saveTodoDialog").click();
  await expect(page.locator("#todoDialog")).toBeHidden();
  await expect(row.getByRole("textbox", { name: "Opis del" })).toHaveValue("Posodobljen opis pri preskusu položaja.");
  await expect.poll(() => row.evaluate((row, top) => Math.abs(row.getBoundingClientRect().top - top), offset)).toBeLessThan(4);
  await expect(page.locator("#clientDetailTitle")).toHaveText("Poročilo: QA dolg obračun stranke");
});

test("search closes on blank panel space, outside clicks and Escape without swallowing results", async ({ page }) => {
  await openFixture(page);
  await page.locator("#clientSearch").fill("Menjava");
  await expect(page.locator("#searchPanel")).toHaveClass(/active/);
  await page.locator("[data-search-filter='completed']").check();
  await expect(page.locator("#searchPanel .result")).toHaveCount(600);
  await expect(page.locator("#clientSearch")).toHaveValue("Menjava");
  await page.locator("#searchPanel").click({ position: { x: 2, y: 2 } });
  await expect(page.locator("#clientSearch")).toHaveValue("");
  await page.locator("#clientSearch").fill("Menjava");
  await expect(page.locator("#searchPanel")).toHaveClass(/active/);
  await page.locator("#clientSearch").press("Escape");
  await expect(page.locator("#searchPanel")).not.toHaveClass(/active/);
  await page.locator("#clientSearch").fill("does-not-exist");
  await page.getByRole("heading", { name: "Obračun strank", exact: true }).click();
  await expect(page.locator("#clientSearch")).toHaveValue("");
  await page.waitForTimeout(180);
  await expect(page.locator("#searchPanel")).not.toHaveClass(/active/);
  await page.locator("#clientSearch").fill("does-not-exist");
  await page.getByRole("button", { name: "Zapri iskanje", exact: true }).click();
  await expect(page.locator("#clientSearch")).toHaveValue("");
});

test("billing title and notes grow and shrink at mobile and desktop widths; edits save through existing endpoint", async ({ page }, testInfo) => {
  await openFixture(page);
  await page.locator("#reportClient").fill("QA stranka 249");
  await expect(page.locator(".open-client-report")).toHaveCount(1);
  await page.locator(".open-client-report").click();
  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const title = page.locator(".client-billing-inline-title").first();
    await expect.poll(() => title.evaluate((field) => field.scrollHeight <= field.clientHeight + 1)).toBe(true);
    const notes = page.locator(".client-billing-inline-description").first();
    await expect.poll(() => notes.evaluate((field) => field.scrollHeight <= field.clientHeight + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`billing-autosize-${width}.png`) });
  }
  let saved;
  await page.route("**/api/todos/qa-event-249/client-billing-fields", async (route) => {
    saved = route.request().postDataJSON();
    const todos = await page.evaluate((title) => state.todos.map((todo) => todo.id === "qa-event-249" ? { ...todo, title } : todo), saved.title);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ todos }) });
  });
  const title = page.locator(".client-billing-inline-title").first();
  const oldHeight = await title.evaluate((field) => field.clientHeight);
  await title.fill("Kratek naslov");
  await expect.poll(() => title.evaluate((field) => field.clientHeight)).toBeLessThanOrEqual(oldHeight);
  await title.press("Enter");
  await expect.poll(() => saved?.title).toBe("Kratek naslov");
  await expect(page.locator(".client-billing-inline-title").first()).toHaveValue("Kratek naslov");
});

test("billing compares read-only recorded hours with billable hours, including groups, zero and locked entries", async ({ page }, testInfo) => {
  await openFixture(page);
  await page.evaluate(() => {
    const make = (id, extra = {}) => ({ id, assignmentGroupId: id, title: id, clientId: "qa-client-0", client: "QA stranka 0", status: "execution", done: true, date: "2026-09-14", start: "08:00", end: "11:00", syncUser: "ibro", createdBy: "ibro", assigneeIds: ["ibro"], clientBillableMinutes: 240, ...extra });
    state.todos = [make("More"), make("Equal", { clientBillableMinutes: null }), make("Zero", { clientBillableMinutes: 0 }),
      make("Shared", { assignmentGroupId: "group", eventClientBillableMinutes: 240 }),
      make("Shared other", { assignmentGroupId: "group", syncUser: "bojan", end: "10:00", eventClientBillableMinutes: 240 }),
      make("Shared trashed", { assignmentGroupId: "group", trashedAt: "2026-09-20" }),
      make("Locked", { clientBillId: "confirmed", clientVehicle: "van", clientKm: 12 }), make("Material", { status: "material" }), make("Note", { status: "note" }), make("Warranty", { warranty: true })];
    state.clientBills = [{ id: "confirmed", status: "confirmed", eventIds: ["Locked"], confirmedAt: new Date().toISOString() }];
    state.showClientBilled = true;
    openClientReport("QA stranka 0", "qa-client-0");
  });
  await expect(page.locator("#reportHoursMode, #reportHoursModeOption")).toHaveCount(0);
  const row = title => page.locator(".client-billing-row").filter({ has: page.locator(`textarea[data-todo-id="${title}"]`) });
  const more = row("More"), equal = row("Equal"), zero = row("Zero"), shared = row("Shared");
  for (const [item, recorded, billed, message] of [[more, "3", "4", "Za obračun je 1 h več."], [equal, "3", "3", ""], [zero, "3", "0", "Za obračun je 3 h manj."], [shared, "5", "4", "Za obračun je 1 h manj."]]) {
    await expect(item.getByRole("textbox", { name: "Vpisane ure", exact: true })).toHaveValue(recorded);
    await expect(item.getByRole("textbox", { name: "Vpisane ure", exact: true })).toHaveAttribute("readonly", "");
    await expect(item.getByRole("textbox", { name: "Za obračun ur", exact: true })).toHaveValue(billed);
    const notice = item.locator(".client-billing-hours-difference");
    if (message) { await expect(notice).toHaveText(message); await expect(item.locator(".client-billing-charges.client-billing-inline-fields")).toHaveClass(/has-hours-difference/); }
    else { await expect(notice).toBeHidden(); await expect(item.locator(".client-billing-charges.client-billing-inline-fields")).not.toHaveClass(/has-hours-difference/); }
  }
  const locked = page.locator(".client-billing-row").filter({ has: page.locator('[data-cancel-client-bill-id="confirmed"]') });
  await expect(locked.locator(".client-billing-inline-fields")).toHaveCount(0);
  await expect(locked.locator('[data-client-billing-inline-field="clientVehicle"]')).toHaveCount(0);
  await expect(locked).toContainText("Kombi · 12 km");
  await expect(locked).toContainText("Vpisane ure: 3 h");
  await expect(locked).toContainText("Za obračun: 4 h");
  for (const name of ["Material", "Note", "Warranty"]) await expect(row(name).locator(".client-billing-worker-hours")).toHaveCount(0);
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const recorded = await more.locator(".client-billing-worker-hours").boundingBox();
    const billed = await more.getByRole("textbox", { name: "Za obračun ur", exact: true }).boundingBox();
    expect(recorded.x).toBeLessThan(billed.x);
    expect(Math.abs(recorded.y - billed.y)).toBeLessThan(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`billing-hours-${width}.png`), fullPage: true });
  }
  // Live feedback does not save or alter the recorded time until the existing
  // change handler is triggered; returning to the stored value sends no write.
  const input = more.getByRole("textbox", { name: "Za obračun ur", exact: true });
  await input.fill("3");
  await expect(more.locator(".client-billing-hours-difference")).toBeHidden();
  await input.fill("4");
  await expect(more.locator(".client-billing-hours-difference")).toHaveText("Za obračun je 1 h več.");
  await expect(more.locator(".client-billing-worker-hours")).toHaveValue("3");
});

test("billing vehicle dropdown moves kilometers between totals without changing mileage and survives refresh", async ({ page }) => {
  await openFixture(page);
  const id = await page.evaluate(async () => {
    const { todos } = await api("/api/todos", { method: "POST", body: JSON.stringify({
      title: "Vehicle integration", client: "QA vehicle client", status: "execution",
      date: "2032-05-11", start: "08:00", end: "09:00", syncUser: "ibro", assigneeIds: ["ibro"],
      clientVehicle: "personal", clientKm: 17, billingKm: 4
    }) });
    const todo = todos.find(item => item.title === "Vehicle integration");
    await loadAll();
    openClientReport(todo.client, todo.clientId);
    return todo.id;
  });
  const vehicle = page.locator(`select[data-client-billing-inline-field="clientVehicle"][data-todo-id="${id}"]`);
  const km = page.locator(`[data-client-billing-inline-field="clientKm"][data-todo-id="${id}"]`);
  const total = name => page.locator("#reportSummary dl > div").filter({ hasText: name }).locator("dd");
  await expect(vehicle.locator("option")).toHaveText(["Osebni avto", "Kombi"]);
  await expect(vehicle).toHaveValue("personal");
  await expect(total("osebni avto")).toHaveText("17 km");
  const saved = page.waitForResponse(response => response.url().endsWith(`/api/todos/${id}/client-billing-fields`) && response.request().method() === "POST");
  await vehicle.selectOption("van");
  expect((await saved).status()).toBe(200);
  await expect(total("osebni avto")).toHaveText("0 km");
  await expect(total("kombi")).toHaveText("17 km");
  await expect(km).toHaveValue("17");
  const stored = await page.evaluate(async id => (await api(`/api/todos/${id}`)).todo, id);
  expect(stored).toMatchObject({ clientVehicle: "van", clientKm: 17, billingKm: 4 });

  await page.reload();
  await expect(page.locator("#app")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.evaluate(async id => {
    await loadAll();
    const todo = state.todos.find(item => item.id === id);
    setView("report");
    openClientReport(todo.client, todo.clientId);
  }, id);
  await expect(vehicle).toHaveValue("van");
  await expect(km).toHaveValue("17");
});

test("billing calculates kilometers on Enter and hours on blur, saving only valid numeric results", async ({ page }) => {
  await openFixture(page);
  const id = await page.evaluate(async () => {
    const { todos } = await api("/api/todos", { method: "POST", body: JSON.stringify({
      title: "Billing calculations", client: "QA calculation client", status: "execution",
      date: "2032-05-12", start: "08:00", end: "09:00", syncUser: "ibro", assigneeIds: ["ibro"],
      clientKm: 18, billingKm: 4
    }) });
    const todo = todos.find(item => item.title === "Billing calculations");
    await loadAll();
    openClientReport(todo.client, todo.clientId);
    return todo.id;
  });
  const row = page.locator(".client-billing-row").filter({ has: page.locator(`[data-todo-id="${id}"]`) });
  const km = row.getByRole("textbox", { name: "Stroški prevoza v kilometrih", exact: true });
  const hours = row.getByRole("textbox", { name: "Za obračun ur", exact: true });
  const isSave = request => request.url().endsWith(`/api/todos/${id}/client-billing-fields`) && request.method() === "POST";
  const writes = [];
  page.on("request", request => { if (isSave(request)) writes.push(request.postDataJSON()); });

  await km.fill("18+44");
  const kmSaved = page.waitForResponse(response => isSave(response.request()));
  await km.press("Enter");
  expect((await kmSaved).status()).toBe(200);
  await expect(km).toHaveValue("62");
  await expect(page.locator("#reportSummary")).toContainText("62 km");

  await hours.fill("1,25*2");
  const hoursSaved = page.waitForResponse(response => isSave(response.request()));
  await hours.blur();
  expect((await hoursSaved).status()).toBe(200);
  await expect(hours).toHaveValue(/^2[.,]5$/);
  await expect(row.locator(".client-billing-worker-hours")).toHaveValue("1");

  await km.fill("62/0");
  await km.press("Enter");
  await expect(km).toHaveAttribute("aria-invalid", "true");
  await expect(km).toHaveValue("62/0");
  await page.locator("#confirmClientBill").click();
  await expect(page.locator("#appNoticeMessage")).toContainText("popravi označeni izračun");
  await expect(page.locator("#appConfirmDialog")).toBeHidden();
  await expect(km).toBeFocused();
  await km.fill("31*2");
  await km.blur();
  await expect(km).toHaveValue("62");
  await expect(km).not.toHaveAttribute("aria-invalid", "true");
  const stored = await page.evaluate(async id => (await api(`/api/todos/${id}`)).todo, id);
  expect(stored).toMatchObject({ clientKm: 62, billingKm: 4, clientBillableMinutes: 150 });
  expect(writes).toEqual([expect.objectContaining({ clientKm: 62 }), expect.objectContaining({ clientBillableHours: 2.5 })]);
});

test("saving billable hours preserves worker time and survives refresh", async ({ page }) => {
  await openFixture(page);
  const id = await page.evaluate(async () => {
    const result = await api("/api/todos", { method: "POST", body: JSON.stringify({ title: "Recorded hours integration", client: "Hours integration", status: "execution", date: "2032-05-10", start: "08:00", end: "11:00", syncUser: "ibro", assigneeIds: ["ibro"] }) });
    const todo = result.todos.find(item => item.title === "Recorded hours integration");
    await loadAll();
    state.showClientPending = true;
    openClientReport(todo.client, todo.clientId);
    return todo.id;
  });
  const row = page.locator(".client-billing-row").filter({ has: page.locator(`[data-todo-id="${id}"]`) });
  await expect(row.locator(".client-billing-worker-hours")).toHaveValue("3");
  const field = row.getByRole("textbox", { name: "Za obračun ur", exact: true });
  const saved = page.waitForResponse(response => response.url().includes(`/api/todos/${id}/client-billing-fields`) && response.request().method() === "POST");
  await field.fill("4");
  await field.press("Enter");
  expect((await saved).status()).toBe(200);
  await expect(row.locator(".client-billing-hours-difference")).toHaveText("Za obračun je 1 h več.");
  const stored = await page.evaluate(async id => (await api(`/api/todos/${id}`)).todo, id);
  expect(stored.start).toBe("08:00"); expect(stored.end).toBe("11:00"); expect(stored.clientBillableMinutes).toBe(240);
  await page.reload();
  await expect(page.locator("#app")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.evaluate(async id => { await loadAll(); const todo = state.todos.find(t => t.id === id); setView("report"); openClientReport(todo.client, todo.clientId); }, id);
  await expect(row.locator(".client-billing-worker-hours")).toHaveValue("3");
  await expect(row.getByRole("textbox", { name: "Za obračun ur", exact: true })).toHaveValue("4");
  await expect(row.locator(".client-billing-hours-difference")).toHaveText("Za obračun je 1 h več.");
});
