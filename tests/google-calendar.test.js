const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  GOOGLE_DRIVE_SCOPE_VERSION,
  buildCalendarIcs,
  cleanTodo,
  cleanTodoDriveFiles,
  videoMimeType,
  createSession,
  normalizeDb,
  sessionForToken,
  validateTodo
} = require("../outputs/server");

const serverPath = path.join(__dirname, "../outputs/server.js");
const htmlPath = path.join(__dirname, "../outputs/index.html");

test("stara dvosmerna Calendar/Sheets integracija ostane izključena; nova je ločen modul", () => {
  const source = fs.readFileSync(serverPath, "utf8");
  assert.doesNotMatch(source, /async function syncGoogleForUser/);
  assert.doesNotMatch(source, /syncClientsWithSheets/);
  assert.doesNotMatch(source, /GOOGLE_SHEETS_ID/);
  assert.match(source, /Google Calendar sinhronizacija je bila odstranjena/);
  assert.match(source, /function buildCalendarIcs/);
  assert.match(source, /GOOGLE_GMAIL_COMPOSE_SCOPE/);
  assert.match(source, /gmail\.compose/);
});

test("stari Calendar OAuth token se odstrani, starejši Drive token pa ostane veljaven za priponke", () => {
  const database = {
    users: {
      bojan: { id: "bojan", email: "bojan@indus.si", google: { tokens: { refresh_token: "old" }, calendarId: "old-calendar", scopeVersion: 2 } }
    },
    entries: [], todos: [], debts: [], clients: []
  };
  normalizeDb(database);
  assert.equal(database.users.bojan.google.tokens, null);
  assert.equal(database.users.bojan.google.driveScopeVersion, 0);

  const driveDatabase = {
    users: {
      bojan: { id: "bojan", email: "bojan@indus.si", google: { tokens: { refresh_token: "drive" }, connectedAt: "2026-07-18", driveScopeVersion: GOOGLE_DRIVE_SCOPE_VERSION } }
    },
    entries: [], todos: [], debts: [], clients: []
  };
  normalizeDb(driveDatabase);
  assert.equal(driveDatabase.users.bojan.google.tokens.refresh_token, "drive");

  const legacyDriveDatabase = {
    users: {
      bojan: { id: "bojan", email: "bojan@indus.si", google: { tokens: { refresh_token: "legacy-drive" }, connectedAt: "2026-07-18", driveScopeVersion: 0 } }
    },
    entries: [], todos: [], debts: [], clients: []
  };
  normalizeDb(legacyDriveDatabase);
  assert.equal(legacyDriveDatabase.users.bojan.google.tokens.refresh_token, "legacy-drive");
  assert.equal(legacyDriveDatabase.users.bojan.google.driveScopeVersion, 0);
});

test("ICS ostane samo za branje in ne zahteva Google Calendar", () => {
  const ics = buildCalendarIcs({
    entries: [],
    todos: [{ id: "a", assignmentGroupId: "a", title: "Servis", date: "2026-07-20", start: "08:00", end: "09:00", status: "open", syncUser: "ibro", client: "Jerin", createdByName: "Ibro" }]
  }, { userId: "ibro", combined: false });
  assert.match(ics, /BEGIN:VCALENDAR/);
  assert.match(ics, /TODO: Servis/);
  assert.doesNotMatch(ics, /googleapis/i);
});

test("ICS uporablja !! za nujna opravila in skupine, brez besede NUJNO", () => {
  const date = "2026-11-27";
  const ics = buildCalendarIcs({
    users: { ibro: { id: "ibro", name: "Ibro", role: "worker" } },
    entries: [],
    todos: [{ id: "a", assignmentGroupId: "a", title: "Servis", date, urgent: true, status: "open", syncUser: "ibro" }],
    taskGroups: [{ id: "g", title: "Preizkus", date, urgent: true, ownerId: "ibro" }]
  }, { userId: "ibro", combined: false });
  assert.match(ics, /^SUMMARY:!! TODO: Servis\r?$/m);
  assert.match(ics, /^SUMMARY:!! Skupina: Preizkus\r?$/m);
  assert.doesNotMatch(ics, /NUJNO/i);
});

test("uvoženi dogodki niso v ICS koledarju", () => {
  const ics = buildCalendarIcs({
    entries: [],
    todos: [{ id: "imported", assignmentGroupId: "imported", title: "Zunanji dogodek", date: "2026-07-20", start: "08:00", end: "09:00", status: "open", imported: true, syncUser: "ibro" }]
  }, { userId: "ibro", combined: false });
  assert.doesNotMatch(ics, /Zunanji dogodek/);
});
test("koledar planiranja ne objavi vpisov ur, tudi če še niso obračunani", () => {
  const ics = buildCalendarIcs({
    users: { ibro: { name: "Ibro" }, maja: { name: "Maja" } },
    entries: [],
    todos: [
      { id: "a", assignmentGroupId: "shared", title: "Montaža", date: "2026-07-20", start: "08:00", end: "09:00", status: "execution", syncUser: "ibro", archivedAt: "2026-07-21T12:00:00.000Z" },
      { id: "b", assignmentGroupId: "shared", title: "Montaža", date: "2026-07-20", start: "08:00", end: "09:00", status: "execution", syncUser: "maja", archivedAt: "" }
    ]
  }, { combined: true });
  assert.doesNotMatch(ics, /TODO: Montaža/);
});
test("Google group entries include only the viewer's entitled titles and direct links", () => {
  const { calendarPlans } = require("../outputs/google-planning-calendar");
  const groups = require("../outputs/task-groups");
  const users = {
    bojan: { id: "bojan", role: "boss", email: "bojan@example.com" },
    ibro: { id: "ibro", role: "worker", email: "ibro@example.com" },
    other: { id: "other", role: "worker", email: "other@example.com" }
  };
  const db = { users, taskGroups: [
    { id: "g", title: "Poljubna skupina", ownerId: "bojan", date: "2026-11-21", endDate: "2026-11-23" },
    { id: "empty", title: "Zasebna", ownerId: "bojan", date: "2026-11-22" }
  ], taskGroupMembers: [{ id: "a", groupId: "g" }, { id: "b", groupId: "g" }, { id: "c", groupId: "g" }],
  todos: [
    { id: "a1", assignmentGroupId: "a", title: "Ibrovo opravilo", status: "open", syncUser: "ibro", date: "2026-11-20" },
    { id: "b1", assignmentGroupId: "b", title: "Bojanovo opravilo", status: "open", syncUser: "bojan", date: "2026-11-20" },
    { id: "c1", assignmentGroupId: "c", title: "Vpis ur", status: "execution", syncUser: "ibro" }
  ] };
  const plans = calendarPlans(db, "https://example.com", {});
  const body = key => Object.values(plans.find(plan => plan.key === key).events);
  const workerGroup = body("worker:ibro").find(event => event.summary === "Skupina: Poljubna skupina");
  assert.equal(workerGroup.end.date, "2026-11-24");
  assert.match(workerGroup.description, /Ibrovo opravilo: https:\/\/example\.com\/\?todo=a1/);
  assert.match(workerGroup.description, /\?group=g/);
  assert.doesNotMatch(workerGroup.description, /Bojanovo|Vpis ur|todo=b1/);
  assert.equal(body("worker:other").length, 0);
  assert.equal(body("worker:ibro").some(event => event.summary.includes("Zasebna")), false);
  assert.ok(body("combined").find(event => event.summary === "Skupina: Poljubna skupina").description.includes("?todo=b1"));
  assert.equal(groups.visible(db, users.other).length, 0);
  groups.prune(db);
  assert.deepEqual(db.taskGroupMembers.map(item => item.id), ["a", "b"]);
  assert.throws(() => groups.clean({ title: "Bad", date: "2026-11-21", endDate: "2026-11-23", start: "07:00", end: "08:30" }));
});

test("dated groups override even legacy independent plans, never financial records", () => {
  const g = require("../outputs/task-groups");
  const { calendarPlans } = require("../outputs/google-planning-calendar");
  const worker = { id: "w", role: "worker", email: "worker@example.com" };
  const group = { id: "g", title: "Skupina", ownerId: "w", date: "2026-11-20", endDate: "2026-11-20" };
  const todos = [
    { id: "undated", title: "Brez datuma" },
    { id: "equal", title: "Enak termin", date: "2026-11-20", start: "08:00", end: "09:00" },
    { id: "own", title: "Svoj termin", date: "2026-11-23" },
    { id: "hours", title: "Vpis ur", status: "execution" }
  ].map(todo => ({ status: "open", syncUser: worker.id, ...todo }));
  const db = { users: { w: worker }, taskGroups: [group], todos, taskGroupMembers: todos.map(todo => ({ id: todo.id, groupId: "g" })) };
  db.taskGroupMembers.find(member => member.id === "own").inheritDate = false;
  Object.assign(group, { date: "2026-11-25", endDate: "2026-11-27" });
  const [undated, equal, own, hours] = g.calendarTodos(db);
  assert.deepEqual([undated.date, undated.endDate], ["2026-11-25", "2026-11-27"]);
  assert.deepEqual([equal.date, equal.endDate, equal.start], ["2026-11-25", "2026-11-25", "08:00"]);
  assert.deepEqual([own.date, own.endDate], ["2026-11-25", "2026-11-27"]);
  assert.equal(todos[2].date, "2026-11-23", "reading a legacy schedule does not rewrite it");
  assert.equal(hours, todos[3]);
  assert.equal(db.todos[0].date, undefined);
  assert.deepEqual(g.visible(db, worker)[0].dateFollowerIds, ["undated", "equal", "own"]);
  const events = Object.values(calendarPlans(db, "https://example.com", {}).find(plan => plan.key === "worker:w").events);
  assert.equal(events.find(event => event.summary === "Brez datuma").end.date, "2026-11-28");
  assert.equal(events.find(event => event.summary === "Svoj termin").start.date, "2026-11-25");
  assert.equal(events.some(event => event.summary === "Vpis ur"), false);
  g.updateMembershipDate(db, todos[1], { ...todos[1], title: "Spremenjeno" });
  assert.ok(db.taskGroupMembers.some(member => member.id === "equal"));
  g.updateMembershipDate(db, todos[1], todos[1], true);
  assert.equal(db.taskGroupMembers.some(member => member.id === "equal"), false);
  g.updateMembershipDate(db, todos[2], { ...todos[2], date: group.date, endDate: group.endDate }, true);
  assert.ok(db.taskGroupMembers.some(member => member.id === "own"));
  Object.assign(group, { date: "", endDate: "" });
  g.updateMembershipDate(db, todos[2], { ...todos[2], date: "2026-11-30" }, true);
  assert.ok(db.taskGroupMembers.some(member => member.id === "own"));
  assert.deepEqual(g.visible(db, worker)[0].dateFollowerIds, []);
});

test("zunanje povezave dovolijo samo Google Dokumente in Preglednice", () => {
  const id = "1_z_1I_wX8-VR0K9rXj7BHRFwc--00Ul5";
  const sheetId = "1wsPGlRaN2M7biJK4zq3KnLSYRXzJX6S1";
  const files = cleanTodoDriveFiles([
    { url: `https://docs.google.com/document/d/${id}/edit`, name: "Dokument" },
    { url: `https://docs.google.com/spreadsheets/d/${sheetId}/edit`, name: "Preglednica" },
    { kind: "video", url: `https://drive.google.com/file/d/${sheetId}/view`, name: "Video" },
    { url: "https://example.com/foreign", name: "Neveljavno" }
  ]);
  assert.equal(files.length, 2);
  assert.equal(files[0].kind, "document");
  assert.equal(files[1].kind, "spreadsheet");
});
test("vpis opravila normalizira prvo zaÄŤetnico naslova, opisa in materiala", () => {
  const todo = cleanTodo({ title: "servis omare", notes: "pregled varovalk", material: "rele in kabel" });
  assert.deepEqual({ title: todo.title, notes: todo.notes, material: todo.material }, {
    title: "Servis omare",
    notes: "Pregled varovalk",
    material: "Rele in kabel"
  });
});

test("video sprejme tudi datoteko brez MIME vrste", () => {
  assert.equal(videoMimeType("", "teren.MP4"), "video/mp4");
  assert.equal(videoMimeType("application/octet-stream", "teren.mov"), "video/quicktime");
  assert.equal(videoMimeType("video/webm", "teren.bin"), "video/webm");
  assert.equal(videoMimeType("", "teren.txt"), "");
});

test("zaključeno opravilo se brez datuma in ur zavrne", () => {
  assert.equal(validateTodo({ title: "Delo", client: "Testna stranka", status: "execution", date: "", start: "", end: "" }), "Za zaključeno opravilo vnesi datum ter uro od in do.");
  assert.equal(validateTodo({ title: "Delo", client: "Testna stranka", status: "execution", date: "2026-07-20", start: "08:00", end: "09:00" }), "");
});

test("večdnevno opravilo ohrani datum do, starejša opravila pa se varno obravnavajo kot enodnevna", () => {
  const todo = cleanTodo({ title: "Montaža", status: "open", date: "2026-07-20", endDate: "2026-07-23" });
  assert.equal(todo.endDate, "2026-07-23");
  assert.equal(validateTodo(todo), "");
  assert.equal(
    validateTodo({ title: "Ure", client: "Testna stranka", status: "execution", date: "2026-07-20", endDate: "2026-07-23", start: "08:00", end: "12:00" }),
    "Opravilo z uro je lahko samo za en dan. Za večdnevno opravilo pusti uri prazni."
  );

  const database = { users: {}, entries: [], todos: [{ id: "legacy", title: "Staro", date: "2026-07-20", status: "open" }], debts: [], clients: [] };
  normalizeDb(database);
  assert.equal(database.todos[0].endDate, "2026-07-20");

  const ics = buildCalendarIcs({
    entries: [],
    todos: [{ id: "span", assignmentGroupId: "span", title: "Več dni", date: "2026-07-20", endDate: "2026-07-23", status: "open", syncUser: "ibro" }]
  }, { userId: "ibro", combined: false });
  assert.match(ics, /DTSTART;VALUE=DATE:20260720/);
  assert.match(ics, /DTEND;VALUE=DATE:20260724/);
});

test("seja ima ločen HttpOnly token ter CSRF vrednost v strežniški bazi", () => {
  const db = { sessions: {} };
  const token = createSession(db, "bojan", 1000);
  assert.equal(token.length, 64);
  const session = sessionForToken(db, token, 1001);
  assert.equal(session.userId, "bojan");
  assert.ok(session.csrfToken.length >= 32);
});

test("PWA ne hrani API ali zasebnih prilog v service-worker predpomnilniku", () => {
  const worker = fs.readFileSync(path.join(__dirname, "../outputs/service-worker.js"), "utf8");
  const html = fs.readFileSync(htmlPath, "utf8");
  assert.match(worker, /url\.pathname\.startsWith\("\/api\/"\)/);
  assert.match(worker, /url\.pathname === "\/calendar\.ics"/);
  assert.match(worker, /url\.pathname === "\/fakture"/);
  assert.match(worker, /url\.pathname\.startsWith\("\/fakture\/"\)/);
  assert.match(html, /indexedDB\.open\(offlineTodoDbName, offlineDbVersion\)/);
  assert.match(html, /sessionExpiresAt/);
  assert.match(html, /navigator\.serviceWorker\.register\("\/service-worker\.js"\)/);
});

test("browser ZIP backup izrecno izključi OAuth in strežniške skrivnosti", () => {
  const source = fs.readFileSync(serverPath, "utf8");
  assert.match(source, /indus-ure-browser-backup-v1/);
  assert.match(source, /"OAuth tokens", "server secrets"/);
  assert.match(source, /\/api\/backup\/restore/);
  assert.match(source, /x-indus-restore-confirm/);
});
test("Drive status preveri veljavnost avtorizacije in UI ponudi ponovno povezavo", () => {
  const source = fs.readFileSync(serverPath, "utf8");
  const html = fs.readFileSync(htmlPath, "utf8");
  assert.match(source, /async function googleDriveConnectionStatus/);
  assert.match(source, /drive\.about\.get/);
  assert.match(source, /google_drive_reconnect_required/);
  assert.match(html, /id="driveConnectionBanner"/);
  assert.match(html, /refreshGoogleDriveConnectionStatus/);
  assert.match(html, /error\.code = String\(data\?\.code \|\| ""\)/);
});
