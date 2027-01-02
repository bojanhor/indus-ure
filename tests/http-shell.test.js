const assert = require("node:assert/strict");
const http = require("node:http");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const lanAuth = require("../outputs/lan-auth");

test("LAN authentication trusts only exact proxy IPv4 subnet and rejects cross-site login", async () => {
  const req = (peer, ip) => ({ socket: { remoteAddress: peer }, headers: { "x-real-ip": ip } });
  assert.equal(lanAuth.lanAddress(req("::ffff:127.0.0.1", "::ffff:192.168.50.24")), "192.168.50.24");
  for (const ip of ["198.51.100.1", "192.168.51.1", "192.168.50.evil", "192.168.50.999", "192.168.50.1, 8.8.8.8", ""]) {
    assert.equal(lanAuth.lanAddress(req("127.0.0.1", ip)), "");
  }
  assert.equal(lanAuth.lanAddress(req("192.168.50.4", "192.168.50.2")), "");
  assert.equal(lanAuth.lanAddress(req("127.0.0.1", "192.168.50.2"), "192.168."), "");
  const login = { socket: {}, headers: { host: "ure.indus.si", origin: "https://ure.indus.si", "x-forwarded-proto": "https", "content-type": "application/json" } };
  assert.equal(lanAuth.sameOriginLogin(login), true);
  assert.equal(lanAuth.sameOriginLogin({ ...login, headers: { ...login.headers, origin: "https://evil.test" } }), false);
  assert.equal(lanAuth.sameOriginLogin({ ...login, headers: { ...login.headers, "sec-fetch-site": "cross-site" } }), false);
  assert.equal(lanAuth.sameOriginLogin({ ...login, headers: { ...login.headers, "content-type": "application/x-www-form-urlencoded" } }), false);
  const password = "QA-ločeno-geslo-2026";
  const hash = await lanAuth.hash(password);
  assert.equal(await lanAuth.verify(password, hash), true);
  assert.equal(await lanAuth.verify("napačno", hash), false);
  assert.equal(await lanAuth.verify(password, ""), false);
  assert.equal(await lanAuth.verify(password, "legacy-unhashed"), false);
  assert.notEqual(await lanAuth.hash(password), hash);
  await assert.rejects(lanAuth.hash("short"));
  await assert.rejects(lanAuth.hash("x".repeat(129)));
});

test("LAN password attempts are limited by real client and account without blocking every LAN user", () => {
  const limiter = lanAuth.createLimiter();
  for (let n = 0; n < 6; n++) limiter.fail("192.168.50.2", "qa@example.test", 1000);
  assert.equal(limiter.allowed("192.168.50.2", "other@example.test", 1001), false);
  assert.equal(limiter.allowed("192.168.50.3", "qa@example.test", 1001), false);
  assert.equal(limiter.allowed("192.168.50.3", "other@example.test", 1001), true);
  assert.equal(limiter.allowed("192.168.50.2", "qa@example.test", 601001), true);
});

test("personal LAN passwords: role checks, sessions, disabled users, rotation, sanitization and public denial", { timeout: 45000 }, async () => {
  const { startIsolatedTestApp, TEST_PASSWORD } = require("./e2e/test-app.cjs");
  const app = await startIsolatedTestApp({ authMode: "lan" });
  const port = Number(new URL(app.baseUrl).port);
  const lan = { "X-Real-IP": "192.168.50.30", "Content-Type": "application/json" };
  const call = (route, body, headers = lan, method = "POST") => request(port, route, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  try {
    const boss = await call("/api/test-login", { userId: "bojan", password: TEST_PASSWORD });
    const bossHeaders = { ...lan, Cookie: boss.headers["set-cookie"][0], "X-CSRF-Token": JSON.parse(boss.body).csrfToken };
    const password = "QA-osebno-geslo-2026";
    const worker = JSON.parse((await call("/api/workers", { name: "LAN QA", email: "lan-qa@example.test" }, bossHeaders)).body).worker;
    const route = `/api/workers/${worker.id}/lan-password`;
    assert.equal((await call(route, { password }, { ...lan, Cookie: bossHeaders.Cookie }, "PUT")).status, 403);
    assert.equal((await call(route, { password: "short" }, bossHeaders, "PUT")).status, 400);
    const configured = await call(route, { password }, bossHeaders, "PUT");
    assert.equal(configured.status, 200, configured.body);
    assert.equal(JSON.parse(configured.body).worker.lanPasswordConfigured, true);
    assert.ok(!configured.body.includes("scrypt-v1$"));
    const credential = { email: " LAN-QA@EXAMPLE.TEST ", password };
    assert.equal((await call("/api/auth/lan-login", credential, { ...lan, "X-Real-IP": "198.51.100.3" })).status, 404);
    assert.equal((await call("/api/auth/lan-login", credential, { ...lan, Origin: "https://evil.test" })).status, 403);
    for (const data of [{ ...credential, password: TEST_PASSWORD }, { ...credential, email: "unknown@example.test" }, { ...credential, password: "wrong" }]) {
      assert.equal((await call("/api/auth/lan-login", data)).status, 401);
    }
    const login = await call("/api/auth/lan-login", credential);
    assert.equal(login.status, 200, login.body);
    const workerHeaders = { ...lan, Cookie: login.headers["set-cookie"][0], "X-CSRF-Token": JSON.parse(login.body).csrfToken };
    assert.equal((await call(route, { password }, workerHeaders, "PUT")).status, 403);
    const lanMe = await call("/api/me", undefined, workerHeaders, "GET");
    assert.equal(lanMe.status, 200);
    assert.equal(JSON.parse(lanMe.body).googleSignedIn, false);
    const changed = "Drugo-QA-osebno-geslo";
    assert.equal((await call(route, { password: changed }, bossHeaders, "PUT")).status, 200);
    assert.equal((await call("/api/me", undefined, workerHeaders, "GET")).status, 401);
    assert.equal((await call("/api/auth/lan-login", credential)).status, 401);
    const newLogin = await call("/api/auth/lan-login", { ...credential, password: changed });
    assert.equal(newLogin.status, 200);
    assert.equal((await call(route, { disable: true }, bossHeaders, "PUT")).status, 200);
    assert.equal((await call("/api/auth/lan-login", { ...credential, password: changed })).status, 401);
    assert.equal((await call("/api/me", undefined, { ...lan, Cookie: newLogin.headers["set-cookie"][0] }, "GET")).status, 401);
    assert.equal((await call(route, { password }, bossHeaders, "PUT")).status, 200);
    const removed = await call(`/api/workers/${worker.id}`, { ...worker, active: false, dailyReport: { emailEnabled: false } }, bossHeaders, "PUT");
    assert.equal(removed.status, 200, removed.body);
    assert.equal((await call("/api/auth/lan-login", credential)).status, 401);
    const opts = await call("/api/auth/options", undefined, { "X-Real-IP": "198.51.100.4" }, "GET");
    assert.deepEqual(JSON.parse(opts.body), { google: true, password: false, test: false, support: false });
    const { browserBackupState, restoredBrowserState } = require("../outputs/server");
    const { sanitize } = require("../scripts/backup-indus-ure");
    const secret = "qa-private-lan-credential-sentinel";
    const db = { users: { bojan: { id: "bojan", role: "boss", lanPasswordHash: secret, email: "qa@example.test" } } };
    assert.ok(!JSON.stringify(browserBackupState(db)).includes(secret));
    assert.ok(!JSON.stringify(sanitize(db)).includes(secret));
    assert.equal(restoredBrowserState(db, { snapshot: { users: { bojan: { lanPasswordHash: "attacker" } } } }).users.bojan.lanPasswordHash, secret);
    for (let n = 0; n < 6; n++) assert.equal((await call("/api/auth/lan-login", { email: "limit@example.test", password: "invalid" }, { ...lan, "X-Real-IP": "192.168.50.40" })).status, 401);
    assert.equal((await call("/api/auth/lan-login", { email: "limit@example.test", password: "invalid" }, { ...lan, "X-Real-IP": "192.168.50.40" })).status, 429);
  } finally { await app.stop(); }
});
const { renderAppShell } = require("../outputs/app-shell");
const { readServerSource } = require("./module-source.cjs");

async function readAppHtml() {
  return renderAppShell(await fs.readFile(path.join(__dirname, "..", "outputs", "index.html"), "utf8"));
}

test("Postgres store singleton is initialized before database startup", async () => {
  const storageSource = await fs.readFile(path.join(__dirname, "..", "outputs", "storage.js"), "utf8");
  assert.match(storageSource, /let pgStore = null;/);
  assert.ok(storageSource.indexOf("let pgStore = null;") < storageSource.indexOf("async function ensurePostgresDb("));
});

test("opravilo sprejme do 40 prilog v obrazcu in na strežniku", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(html, /const maxTodoAttachments = appConfig\.uploads\.maxAttachments;/);
  assert.match(html, /target\.limit - target\.photos\.length/);
  assert.match(server, /const MAX_TODO_ATTACHMENTS = 200;/);
  const attachments = await fs.readFile(path.join(__dirname, "..", "outputs", "attachment-model.js"), "utf8");
  assert.match(server, /require\("\.\/attachment-model"\)\.createAttachmentModel/);
  assert.match(attachments, /filter\(Boolean\)\.slice\(0, MAX_TODO_ATTACHMENTS\)/);
});

test("nepooblaščena Google prijava ima splošno zavrnitev in trajni zapis", async () => {
  const [server, store] = await Promise.all([
    readServerSource(),
    fs.readFile(path.join(__dirname, "..", "outputs", "postgres-store.js"), "utf8")
  ]);
  assert.match(server, /async function recordDeniedGoogleLogin\(email(?:,\s*req\s*=\s*null)?\)/);
  assert.match(server, /sendText\(res, 403, "Dostop je zavrnjen\.", "text\/plain"\)/);
  assert.match(server, /insert into indus_access_attempts/);
  assert.match(store, /create table if not exists indus_access_attempts/);
});

test("front-end naročila in foto urejevalnik ohranita dogovorjeni mobilni prikaz", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(html, /function todoOrderingSort\(a, b\) \{[\s\S]*?orderedDifference/);
  assert.match(html, /ordered-confirmed/);
  assert.match(html, /photo-editor-main-tools/);
  assert.match(html, /#photoEditorDialog \{ inset: 0; width: 100vw;/);
  assert.match(html, /id="photoEditorRotateLeft"/);
  assert.match(html, /id="photoEditorRotateRight"/);
  assert.match(html, /function rotatePhotoEditor\(direction\) \{/);
  assert.match(html, /change\(sceneTools\.rotate\(editor\.scene, direction\)\)/);
  assert.match(html, /data, imageEdit: scene, thumbnailData, thumbnailUrl: ""/);
  assert.match(html, /function attachmentLabel\(photo\) \{[\s\S]*?return "Fotografija";/);
  assert.match(html, /id="photoEditorTitle">Uredi fotografijo</);
  assert.doesNotMatch(html, /\$\("photoEditorTitle"\)\.textContent = `Uredi:/);
  assert.match(html, /photoEditorPendingActions/);
  assert.match(html, /function confirmPending\(\)/);
  assert.match(html, /function cancelPending\(\)/);
  assert.match(html, /gesture = \{ mode: "pinch", \.\.\.pinch\(\) \}/);
  assert.doesNotMatch(html, /id="photoEditorPan"/);
  assert.match(html, /function queueAttachmentPreviewGesture\(preview, next\)/);
  assert.match(html, /setAttachmentPreviewZoom\(preview\.zoom \* ratio, gesture\.lastCenter\)/);
  assert.match(html, /zoom\(next\.span \/ g\.span, g\.center, next\.center\)/);
  assert.match(html, /lostpointercapture/);
  assert.doesNotMatch(html, /photoEditorCropActions|photoEditorApplyCrop|photoEditorCancelCrop/);
  assert.match(html, /todoFormFooterActions/);
  assert.match(html, /id="todoFormAttachmentMenu"/);
  assert.match(html, /id="todoFormAttachmentInput"/);
  assert.match(html, /function postUploadPart\(upload, path, start, end, onProgress/);
  assert.match(html, /postUploadPart\(upload, upload\.path \|\| "\/api\/todos\/" \+ kind/);
  assert.match(html, /URL\.createObjectURL\(file\)/);
  assert.match(html, /retry-todo-form-photo/);
  assert.match(html, /attachmentThumbnailSource\(photo\)/);
  assert.match(html, /function scheduleTodoFormPhotoPreviews\(\)/);
  assert.match(html, /loading="lazy" decoding="async"/);
  assert.match(html, /function setTodoDialogOpening\(opening\)/);
  assert.match(html, /showEditorModal\(\$\("todoDialog"\), previous\);[\s\S]{0,700}setTodoDialogOpening\(true\);[\s\S]{0,700}await acquireTodoEditLockForDialog\(todo\.id\)/);
  assert.match(html, /id="todoFormCameraInput"[^>]*capture="environment"/);
  assert.match(html, /id="todoFormVideoInput"[^>]*accept="video\/\*"/);
  assert.match(html, /id="showTodoDriveLink"/);
  assert.match(html, /\.modal-head \{[\s\S]*?position: sticky;/);
  assert.match(html, /todo-form-activity-history/);
  assert.match(html, /function autosizeTodoNarrativeFields\(\)/);
  assert.match(html, /function dayTimelineDragAutoScrollVelocity\(clientY\)/);
  assert.match(html, /todoTextOrderMarker/);
  assert.match(html, /<details class="work-context-menu hidden" id="workContextControl"/);
  assert.match(html, /id="activeWorkContext"/);
  assert.match(html, /id="activeWorkContextIcon"/);
  assert.match(html, /id="workContextOptions"/);
  assert.match(html, /function renderWorkContextOptions\(contexts\)/);
  assert.match(html, /work-context-option/);
  assert.match(html, /\\u265B/);
  assert.doesNotMatch(html, /<select class="work-context-select"/);
  assert.match(html, /overscroll-behavior-y: none/);
  assert.match(html, /function panMonthTodoPointerGesture\(drag, event\)/);
  assert.match(html, /id="toolsMenuNotificationsCount"/);
  assert.match(html, /todoSortModes = \["manual", "manual_undated", "client", "date", "order", "completed", "open", "in_progress", "imported"\]/);
  assert.match(html, /function isImportedTodo\(todo\)/);
  assert.match(html, /state\.todoSortMode === "imported" \? isImportedTodo\(todo\) : !isImportedTodo\(todo\)/);
  assert.match(html, /id="todoImportedOption" value="imported" hidden disabled/);
  assert.match(html, /function syncImportedTodoFilter\(\) \{[\s\S]*?state\.todos\.some\(\(todo\) => isImportedTodo\(todo\)\)/);
  assert.match(html, /!isImportedTodo\(todo\) && \(includeArchived \|\| !todo\.archivedAt\)/);
  assert.match(html, /@media \(min-width: 1600px\)[\s\S]*?width: min\(100%, 1540px\)/);
  assert.match(html, /function closeWorkContextMenu\(\)/);
  assert.match(html, /closeWorkContextMenu\(\);/);
  assert.match(html, /todoSectionCollapseStorageKey/);
  assert.match(html, /todo-order-section-toggle/);
  assert.match(html, /#todoFormNotes,[\s\S]*?#todoFormMaterial \{[\s\S]*?overflow-y: hidden;/);
  assert.match(html, /function autosizeTodoNarrativeFields\(\) \{[\s\S]*?field\.style\.height = "0px";[\s\S]*?field\.scrollHeight/);
  assert.match(html, /autosizeTodoNarrativeFieldsAfterLayout\(\);/);
  assert.match(html, /id="serverStatusBtn"/);
  assert.match(html, /id="serverStatusDialog"/);
  assert.match(html, /todo-card-badges/);
  assert.match(html, /todo-card-header/);
  assert.match(html, /todo-ordering-chip/);
  assert.match(html, /\.todo-card-badges \.todo-chip \{\s*min-height: 38px;/);
  assert.match(html, /\.todo-title-row \.todo-tools \{[\s\S]*?flex-direction: column;/);
  assert.match(html, /\.main,\s*\.sidebar \{ padding: 8px; \}/);
  assert.match(html, /\.todo-title-row \.todo-client-name \{[\s\S]*?flex: 1 1 0;/);
  assert.doesNotMatch(html, /serverStatusPanel/);
  assert.match(server, /async function receiveLocalTodoImage\(input = \{\}\)/);
  assert.match(server, /TODO_IMAGE_DISPLAY_MAX_SIDE = config\(\)\.uploads\.imageDisplayMaxSide/);
  assert.match(server, /TODO_IMAGE_THUMBNAIL_MAX_SIDE = config\(\)\.uploads\.imageThumbnailMaxSide/);
  assert.match(server, /url\.pathname === "\/api\/todos\/image" && req\.method === "POST"/);
  assert.match(server, /\["thumbnail", inputPath, `\$\{outputPath\}\[Q=\$\{quality\},strip\]`, String\(maxSide\)\]/);
});

test("oznaka spremembe je zasebna po prejemniku, vidna v vseh pogledih in nastane le ob shranjeni kljukici", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(server, /function recordTodoChangeNotices\(db, todos, actor, fields/);
  assert.match(server, /function clearTodoChangeNoticesForUser\(db, todo, user\)/);
  assert.match(server, /if \(updatedOpenedTodo\) clearTodoChangeNoticesForUser\(db, updatedOpenedTodo, user\);/);
  assert.match(server, /changeNotice: todoChangeNoticeForUser\(todo, user\)/);
  assert.match(server, /changeNoticesByUser: cleanTodoChangeNotices\(todo\.changeNotices, db\.users\)/);
  assert.match(server, /todoChangeNoticeMatch/);
  assert.match(server, /requestedRecipientId/);
  assert.match(server, /requestedRecipientId !== user\.id && user\.role !== "boss"/);
  assert.match(server, /const notifyOthers = body\.notifyOthers === true;/);
  assert.match(server, /const notificationFields = todoChangeNoticeFields\(previousTodo, updatedOpenedTodo \|\| todo, \{ assignmentsChanged \}\);/);
  assert.match(server, /notifyOthers[\s\S]{0,250}\? recordTodoChangeNotices\([\s\S]*?notificationFields\.length \? notificationFields : \["manual"\],\s*"manual"/);
  assert.match(server, /if \(kind !== "manual"\) return \[\];/);
  assert.match(html, /Opozori druge o spremembi/);
  assert.match(html, /id="todoFormNotifyOthers" type="checkbox"/);
  assert.match(html, /notifyOthers: Boolean\(existing && !isHoursEntry && \$\("todoFormNotifyOthers"\)\.checked\)/);
  assert.match(server, /TIME_ENTRY_TODO_STATUSES\.has\(String\(todo\.status \|\| ""\)\)/);
  assert.match(server, /Vpisov ur ni mogoče označevati za pregled/);
  assert.match(html, /timeEntryStatusIds\.has\(todoStatus\(todo\?\.status\)\.id\)\) return null/);
  assert.doesNotMatch(html, /showNotice\("Opozorilo o spremembi je poslano drugim udeležencem\."\)/);
  assert.match(html, /notice\.kind === "manual"[\s\S]*?je označil dogodek za pregled/);
  assert.match(html, /function todoChangeNoticeLabel\(todo\)/);
  assert.match(html, /function todoChangeNoticeRecipientId\(\)/);
  assert.match(html, /function todoChangeNoticeCanBeAcknowledged\(todo\)/);
  assert.match(html, /function clearTodoChangeNoticeAfterOpen\(todo\)/);
  assert.match(html, /recipientQuery/);
  assert.match(html, /todo-change-ack/);
  assert.match(html, /todoChangeNoticeLabel\(todo\).*?· PREBRANO/);
  assert.match(html, /if \(editing && todoChangeNoticeCanBeAcknowledged\(todo\)\) \{\s*void clearTodoChangeNoticeAfterOpen\(todo\)/);
  assert.match(html, /todo-item[\s\S]*?has-change-notice/);
  assert.match(html, /day-todo[\s\S]*?has-change-notice/);
  assert.match(html, /day-timeline-event[\s\S]*?has-change-notice/);
  const serviceWorker = await fs.readFile(path.join(__dirname, "..", "outputs", "service-worker.js"), "utf8");
  assert.match(serviceWorker, /indus-ure-shell-v13/);
});

test("prehod iz novega dogodka v vpis ur ohrani odprt obrazec", async () => {
  const html = await readAppHtml();
  const tabs = html.slice(html.indexOf('function installTaskCreationBindings1()'), html.indexOf('function installTaskDialogBindings1()'));
  assert.match(tabs, /draft\._skipPersistedDraft = true;[\s\S]*?openStandaloneHoursDialog/);
  assert.doesNotMatch(tabs, /\$\("todoDialog"\)\.close\(\)/);
});

test("disketa shrani nov ali obstoječi vpis brez zapiranja modala", async () => {
  const html = await readAppHtml();
  assert.match(html, /id="saveTodoWithoutClosing" type="button" title="Shrani brez zapiranja"/);
  assert.match(html, /async function saveTodoFromDialog\(\{ closeAfterSave = true, handover = false \} = \{\}\)/);
  assert.match(html, /async function keepTodoDialogOpenAfterSave\(data, todo, wasCreating\)/);
  assert.match(html, /submitTodoDialog\(\{ closeAfterSave: false \}\);/);
  assert.match(html, /const backgroundSave = Boolean\(closeAfterSave && !photosChanged && !state\.todoHoursSourceId && !targetTaskGroupId && \$\("todoDialog"\)\.open\);[\s\S]*?if \(closeAfterSave\) \{\s*if \(!backgroundSave\) \$\("todoDialog"\)\.close\(\);/);
});

test("ročni filter loči in omogoča razvrščanje nujnih opravil", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(html, /function todoManualCategory\(todo\) \{\s*if \(todo\?\.urgent\) return "urgent";/);
  assert.match(html, /if \(manualOrderingStatusIds\.has\(todo\?\.status\)\) return "ordering";/);
  assert.match(html, /const positions = \{ urgent: 0, ordering: 1, unsorted: 2, sorted: 3 \}/);
  assert.match(html, /if \(isManualTodoMode\(\)\) \{\s*return list\.filter\(\(todo\) => !todo\.done && !timeEntryStatusIds\.has\(todo\.status\) && \(state\.todoSortMode !== "manual_undated" \|\| !todo\.date\)\)\.sort\(todoManualCategorySort\);/);
  assert.match(html, /urgent: \["Nujno", "Nujna opravila"\]/);
  assert.match(html, /const collapsible = bucket === "ordering";/);
  assert.match(html, /function appendTodoOrderSection\(items, bucket, itemCount = 0\)/);
  assert.match(html, /section\.dataset\.todoSection = bucket;/);
  assert.match(html, /function todoManualDisplayEntries\(todos\) \{/);
  assert.match(html, /orderingReference: true/);
  assert.match(html, /hiddenCountSuffix/);
  assert.match(html, /manualCategoryCounts/);
  assert.match(html, /function todoManualOrderDomain\(todo\) \{/);
  assert.match(html, /return Boolean\(todoManualOrderDomain\(todo\)\);/);
  assert.match(html, /todoManualOrderDomain\(source\) === todoManualOrderDomain\(target\)/);
  assert.match(server, /function applySharedManualTodoOrder\(db, user, input = \{\}\)/);
  assert.match(server, /sharedManualBucket/);
});

test("zahtevek za dopolnitev uporabnika jasno vodi od pošiljanja do potrditve", async () => {
  const html = await readAppHtml();
  assert.match(html, /id="completionRequestSubmit"/);
  assert.match(html, /function setCompletionRequestSending\(sending\)/);
  assert.match(html, /Pošiljam zahtevek po e-pošti\. Počakaj na potrditev/);
  assert.match(html, /E-pošta je uspešno predana Gmailu/);
  assert.match(html, /completion-request-status\.pending/);
});

test("večdnevno opravilo ima ločen datum do in se prikaže skozi cel razpon", async () => {
  const html = await readAppHtml();
  assert.match(html, /id="todoFormEndDate"/);
  assert.match(html, /id="setTodoFormEndDateToday" type="button">Danes<\/button>/);
  assert.match(html, /id="advanceTodoFormEndDate"/);
  assert.match(html, /function todoEndDate\(todo\)/);
  assert.match(html, /function todoOccursOnDate\(todo, date\)/);
  assert.match(html, /todoOccursOnDate\(todo, key\)/);
  assert.match(html, /endDate: \$\("todoFormEndDate"\)\.value/);
  assert.match(html, /function syncTodoFormEndDate/);
});

test("obračunsko obdobje samodejno sledi novemu dnevu, ročna izbira pa ostane ločena po delavcu", async () => {
  const html = await readAppHtml();
  assert.match(html, /billingRangeSelections: \{\}/);
  assert.match(html, /function billingRangeSelectionForWorker\(workerId\)/);
  assert.match(html, /function billingTodayKey\(now = new Date\(\)\)/);
  assert.match(html, /function billingDateBefore\(key\)/);
  assert.match(html, /function billingMaximumSelectableDate\(now = new Date\(\)\)/);
  assert.match(html, /data-billing-range-preset="current-month"/);
  assert.match(html, /data-billing-range-preset="previous-month"/);
  assert.match(html, /data-billing-range-preset="today"/);
  assert.match(html, /data-billing-range-preset="yesterday"/);
  assert.match(html, /data-billing-range-preset="open-to-yesterday"/);
  assert.match(html, /function billingAvailableEntryDates\(workerId, now = new Date\(\)\)/);
  assert.match(html, /function billingFallbackEntryDate\(workerId, targetDate, now = new Date\(\)\)/);
  assert.match(html, /function applyBillingQuickRange\(preset, now = new Date\(\)\)/);
  assert.match(html, /document\.querySelectorAll\("\[data-billing-range-preset\]"\)/);
  assert.match(html, /openCoversNewestRange/);
  assert.match(html, /function staleOpenBillingPayroll\(workerId\)/);
  assert.match(html, /billingStaleDraftNotice/);
  assert.match(html, /function lockedBillingFinancialIds\(workerId, field\)/);
  assert.match(html, /const from = previous \? billingDateAfter\(previous\.to\)/);
  assert.match(html, /Do včeraj ni odprtih dni za obračun\./);
  assert.match(html, /saveBillingRangeSelection\(billingWorkerId\(\), \{ from: \$\("billingFrom"\)\.value, to: \$\("billingTo"\)\.value \}\);/);
  assert.match(html, /saveBillingRangeSelection\(state\.billingWorkerId, \{ from: button\.dataset\.from, to: button\.dataset\.to \}\);/);
});
test("obnovitev seje ohrani pogled, preverjanje v ozadju pa ne preusmeri uporabnika", async () => {
  const html = await readAppHtml();
  assert.match(html, /const sessionRecoveryUiStateKey = "indus-ure-session-return"/);
  assert.match(html, /function rememberSessionRecoveryUiState\(\)/);
  assert.match(html, /function restoreSessionRecoveryUiState\(\)/);
  assert.match(html, /rememberSessionRecoveryUiState\(\);[\s\S]*?location\.replace\(data\.url\)/);
  assert.match(html, /function recoverBackgroundSession\(\)/);
  assert.match(html, /await refreshSessionSecurityContext\(\);/);
  assert.match(html, /state\.backgroundSessionLoginRequired = true/);
  assert.match(html, /if \(response\.status === 401\) \{\s*await recoverBackgroundSession\(\);/);
  assert.match(html, /state\.backgroundSessionLoginRequired \|\| document\.visibilityState/);
  assert.match(html, /const restoredSessionUi = restoreSessionRecoveryUiState\(\);/);
});
test("poročilo stranke odpre isti vpis s klikom na naslov ali zeleni povzetek", async () => {
  const html = await readAppHtml();
  assert.match(html, /client-billing-title-trigger/);
  assert.match(html, /client-billing-charges-trigger/);
  assert.match(html, /open-report-todo/);
  assert.match(html, /closest\("\.open-report-todo"\)[\s\S]*?reportTodos\(\)\.map\(\(item\) => item\.id\)[\s\S]*?openTodoDialog\(todo, \{ reportNavigationIds: navigationIds \}\)/);
  assert.doesNotMatch(html, />Odpri vpis</);
});
test("client report uses billable hours only and compares recorded hours without editing them", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.doesNotMatch(html, /id="reportHoursMode(?:Option)?"/);
  assert.match(html, /id="todoFormQuickTimeDuration"/);
  assert.match(html, /function todoTimePickerDurationLabel\(\)/);
  assert.match(html, /function reportClientSortMode\(value = state\.reportClientSort\)/);
  assert.match(html, /state\.reportClientSort = reportClientSortMode\(\$\("reportClientSort"\)\.value\)/);
  assert.match(html, /function reportOverviewSnapshot\(\)/);
  assert.match(html, /function restoreReportOverviewSnapshot\(snapshot = \{\}\)/);
  assert.match(html, /history\.pushState\(reportOverviewHistoryState\(snapshot\), "", location\.href\)/);
  assert.match(html, /currentReportState\?\.kind === "overview"[\s\S]*?history\.replaceState\(reportOverviewHistoryState\(snapshot\), "", location\.href\)/);
  assert.match(html, /history\.back\(\);/);
  assert.match(html, /return \{ hoursMode: "client_billable", \.\.\.Object\.fromEntries/);
  assert.match(html, /Vpisane ure \(h\)/);
  assert.match(html, /class="client-billing-worker-hours" type="text" readonly/);
  assert.match(html, /function reportHoursDifferenceText\(/);
  assert.match(html, /has-hours-difference/);
  assert.doesNotMatch(html, /reportHoursMode\(\)/);
  assert.doesNotMatch(server, /buildClientReportPdf\(db, report, attachments, body\.exportOptions\)/);
  assert.equal((server.match(/buildClientReportPdf\(db, report, attachments, \{ \.\.\.clientReportExportOptions\(body\.exportOptions\), hoursMode: "client_billable", heading: "" \}\)/g) || []).length, 3);
  assert.match(server, /function clientReportExportOptions\(input = \{\}\) \{[\s\S]*?hoursMode/);
  assert.match(server, /options\.hoursMode === "worker_time"/);
  assert.match(server, /options\.hoursMode === "client_billable"/);
});
test("client billing filter, back navigation confirmation and scoped late mail are present", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(html, /id="reportShowPending"/);
  assert.match(html, /id="reportShowBilled"/);
  assert.match(html, /clientBillingFilterStorageKey/);
  assert.match(html, /function reportTodoMatchesClientBillingFilter\(todo\)/);
  assert.match(html, /function clearClientReportSelection\([\s\S]*?setView\("report"\)/);
  assert.match(html, /function confirmLoggedInHistoryExit\(\)/);
  assert.match(html, /reportHistoryStateKey/);
  assert.match(html, /function openClientReport\(client, clientId = "", \{ fromHistory = false, returnSnapshot = null \} = \{\}\)/);
  assert.match(html, /id="reportNewEntry"/);
  assert.match(html, /const settlementNotice = directAmount === 0/);
  assert.match(html, /skrit iz seznama/);
  assert.match(html, /if \(!await showAppConfirm\(settlementNotice\)\) return;/);
  assert.match(html, /Potrjeni vnosi bodo odstranjeni s seznama/);
  assert.match(html, /id="previousReportTodo"/);
  assert.match(html, /function navigateReportTodo\(offset\)/);
  assert.match(server, /function shouldQueueLateTimeEntryReport\(/);
  assert.match(server, /editorWorkContext/);
});
test("dnevni pregled varno vleče enodnevno opravilo brez ure v 15-minutno časovnico", async () => {
  const html = await readAppHtml();
  assert.match(html, /function beginDayAllDayPointerDrag\(event, todo, movableToTimeline\)/);
  assert.match(html, /const movable = movableToTimeline && !state\.dayTimelineSaving/);
  assert.match(html, /if \(!movable\) return;\s*interaction\.holdTimer = setTimeout/);
  assert.match(html, /touchHoldRequired = event\.pointerType === "touch"/);
  assert.match(html, /setTimeout\(\(\) => \{[\s\S]*?\}, 400\)/);
  assert.match(html, /function dayAllDayDropTarget\(clientY\)/);
  assert.match(html, /if \(clientY < timelineRect\.top \|\| clientY > timelineRect\.bottom\) return null;/);
  assert.match(html, /Math\.floor\([^\n]*\/ 15\) \* 15/);
  assert.match(html, /Spusti: \$\{dayTimelineTime\(target\.startMinute\)\}/);
  assert.match(html, /saveDayTimelineDraft\(interaction\.todo, dayTimelineTime\(target\.startMinute\), dayTimelineTime\(target\.endMinute\), state\.dayTimelineDate\)/);
  assert.match(html, /const movableToTimeline = !todo\._absence && !todo\._taskGroup && !todoIsMultiDayCalendarSpan\(todo\)/);
  assert.match(html, /\.day-timeline-event\.is-drop-preview/);
});
test("večdnevno opravilo dobi povezani mesečni trak in varne kontrole vnosa", async () => {
  const html = await readAppHtml();
  assert.match(html, /function todoIsMultiDayCalendarSpan\(todo\)/);
  assert.match(html, /function monthMultiDayLayout\(todos, gridStart, dayCount = 42\)/);
  assert.match(html, /function appendMonthMultiDayLanes\(day, key, weekIndex, layout\)/);
  assert.match(html, /day-multiday-event-title/);
  assert.match(html, /is-span-continuation/);
  assert.match(html, /const startsNewWeek = parseDate\(key\)\?\.getDay\(\) === 1/);
  assert.match(html, /if \(actualStart \|\| startsNewWeek\)/);
  assert.match(html, /!multiDayLayout\.todoIds\.has\(todo\.id\)/);
  assert.match(html, /function syncTodoFormDateRangeControls\(\)/);
  assert.match(html, /field\.disabled = multiDay \|\| isMaterialEntry;/);
  assert.match(html, /const endDateLocked = Boolean\(lockedToOneDay && date\);[\s\S]*?endDate\.disabled = endDateLocked;/);
  assert.match(html, /function todoPointerDragScrollBounds\(\)/);
  assert.match(html, /hasDropTarget: false/);
  assert.match(html, /if \(!active \|\| !hasDropTarget\) return;/);
  assert.match(html, /function todoTailDropZoneAtPoint\(clientX, clientY\)/);
  assert.match(html, /todoTailDropZoneAtPoint\(clientX, clientY\)/);
  assert.match(html, /min-height: 40px/);
});
test("obrazci, obnova pogleda in tarifa pri vpisu ur imajo varne uporabniške kontrole", async () => {
  const html = await readAppHtml();
  assert.match(html, /event\.target !== dialog \|\| !dialog\.open \|\| todoDialogSaveInFlight \|\| state\.dayTimelineSaving/);
  assert.match(html, /dialog\.close\(\);/);
  assert.match(html, /window\.addEventListener\("pagehide", \(\) => \{\s*persistTodoCreationDraft\(\)\.catch\(\(\) => \{\}\);\s*rememberSessionRecoveryUiState\(\);/);
  assert.match(html, /Zavezanec za DDV \(76\.a\)/);
  assert.match(html, /const isTimeEntry = Boolean\(state\.todoHoursSourceId \|\| state\.todoStandaloneHours/);
  assert.match(html, /hourlyRate\.value = workerDefaultHourlyRate\(assignees\[0\]\)/);
});
test("client billing supports bulk selection and safe client reassignment", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(html, /id="selectAllClientBill"/);
  assert.match(html, /id="clearClientBillSelection"/);
  assert.match(html, /id="bulkChangeReportClient"/);
  assert.match(html, /id="reportClientTransfer"/);
  assert.match(html, /id="bulkClientTarget"/);
  assert.match(html, /data-client-bill-event-id/);
  assert.match(html, /function setClientBillSelectionForCurrentReport\(selectAll\)/);
  assert.match(html, /function saveBulkClientFromDialog\(\)/);
  assert.match(html, /id="todoFormClientBillingLock"/);
  assert.match(html, /function setTodoFormClientBillingLock\(todo = \{\}\)/);
  assert.match(server, /url\.pathname === "\/api\/todos\/bulk-client"/);
  assert.match(server, /confirmedClientBillByEvent\(db\)/);
  assert.match(server, /function clientBillEditLockMessage\(bill\)/);
  assert.match(server, /Podatki stranke in skupni podatki so zaklenjeni/);
  assert.match(server, /Šef lahko v urejevalniku popravi še neobračunane podatke delavca/);
  assert.match(server, /todoAssignmentEditLockConflict\(db, todos\[0\], user\)/);
  assert.match(server, /clientContactIds: \[\],[\s\S]*?clientContacts: \[\]/);
  assert.match(server, /pruneUnusedAdHocClients\(db\)/);
  assert.match(server, /paketno zamenjal stranko pri izbranih dogodkih/);
});
test("imenik strank podpira več stabilnih kontaktov in varno brisanje", async () => {
  const html = await readAppHtml();
  assert.match(html, /id="clientEditContacts"/);
  assert.match(html, /id="addClientEditContact"/);
  assert.match(html, /function clientEditContactDrafts\(/);
  assert.match(html, /contacts\.length > 1 && contacts\.some\(\(contact\) => !contact\.name\)/);
  assert.match(html, /function clientContactRecords\(/);
  assert.match(html, /function clientSearchFields\(/);
  assert.match(html, /function deleteClientFromDialog\(\)/);
  assert.match(html, /\/api\/clients\/\$\{encodeURIComponent\(clientId\)\}/);
  assert.match(html, /function canDeleteClient\(\)[\s\S]*?state\.user\?\.role === "boss"/);
});
test("AJPES iskalnik polni le osnutek lokalne stranke, brez prikaza notranjega ID-ja med zadetki", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(html, /id="ajpesSearch"/);
  assert.match(html, /id="ajpesResults"/);
  assert.match(html, /function searchAjpesClients\(\)/);
  assert.match(html, /function applyAjpesClientDraft\(draft = \{\}\)/);
  assert.match(html, /newClientRegistryNumber/);
  assert.match(html, /clientDirectoryRow\(client, \{ showInternalId: !query \}\)/);
  assert.doesNotMatch(html, /Tajnica jo lahko pozneje dopolni/);
  assert.match(server, /url\.pathname === "\/api\/ajpes\/search"/);
  assert.match(server, /OPSI_PRS_RESOURCE_ID/);
  assert.match(server, /searchAjpesPublicRegister/);
});

test("mese\u010dni in dnevni pogled ohranita berljivost nujnih in zaklju\u010denih dogodkov", async () => {
  const html = await readAppHtml();
  assert.match(html, /\.day-todo\.done\.todo-status-execution/);
  assert.match(html, /\.day-todo\.urgent/);
  assert.match(html, /\.day-multiday-event\.urgent\.is-span-start/);
  assert.match(html, /const urgency = taskUrgencyLabel\(todo\)/);
  assert.match(html, /urgency \? 'urgent' : ''/);
  assert.match(html, /\.task-group-cal\.todo-status-color:not\(\.urgent\)/);
  assert.match(html, /function dayTimelineResizeModeAtPointer\(/);
  assert.match(html, /const handle = event\.target\?\.closest\?\.\("\.day-resize-handle"\)/);
  assert.match(html, /handle && eventElement\.contains\(handle\) && event\.clientX >= bounds\.left \+ bounds\.width \/ 2/);
  assert.match(html, /const touchHoldRequired = event\.pointerType === "touch" \|\| mode === "move"/);
  assert.doesNotMatch(html, /\.day-timeline-event[^{}]*\{[^{}]*cursor: grab/);
  assert.doesNotMatch(html, /Zgoraj\/dol spremeni uro/);
  assert.match(html, /\.todo-status-material \{ --todo-bg: #4eb54b;/);
  assert.match(html, /function syncClientBillSelection\(lines, selection\) \{[\s\S]*?const pending = lines\.filter\(\(line\) => !line\.clientBill\);[\s\S]*?state\.clientBillSelectedEventIds = new Set\(availableEventIds\);/);
  assert.doesNotMatch(html, /id="todoFormMaterialAmount"/);
  assert.doesNotMatch(html, /id="todoFormExternalDelivery"/);
  assert.match(html, /id="todoFormEndDateField"[\s\S]*?endDateField\.classList\.toggle\('hidden', isTimeEntry \|\| isMaterialEntry\)/);
  assert.match(html, /day-todo-topline[\s\S]*?day-todo-settlements[\s\S]*?width: 15px;/);
  assert.doesNotMatch(html, /\.day-todo\.has-settlements \{ padding-bottom:/);
});

function request(port, pathname, { method = "GET", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    // Each fixture has a short-lived server. Do not borrow pooled sockets
    // which may have reached its keep-alive deadline during password hashing.
    const request = http.request({ host: "127.0.0.1", port, path: pathname, method, headers, agent: false }, (response) => {
      let responseBody = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { responseBody += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: responseBody }));
    });
    request.on("error", reject);
    if (body) request.write(body);
    request.end();
  });
}

test("HTML shell has a strict nonce CSP and PWA endpoints", { timeout: 15_000 }, async () => {
  const port = 18200 + Math.floor(Math.random() * 700);
  const dataDir = path.join(os.tmpdir(), `indus-ure-http-test-${process.pid}-${Date.now()}`);
  const child = spawn(process.execPath, ["outputs/server.js"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, NODE_ENV: "development" },
    stdio: ["ignore", "ignore", "ignore"]
  });
  try {
    let health = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        health = await request(port, "/api/health");
        if (health.status === 200) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(health?.status, 200);
    const page = await request(port, "/");
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"] || "", /script-src 'self' 'nonce-/);
    assert.doesNotMatch(page.headers["content-security-policy"] || "", /unsafe-inline/);
    const nonce = /<script nonce="([^"]+)"/.exec(page.body)?.[1];
    assert.ok(nonce);
    assert.equal((page.body.match(/function createTimeEntryEditor\(/g) || []).length, 1);
    assert.doesNotMatch(page.body, /@indus-module:/);
    assert.equal((await request(port, "/editor/time-entry.js")).status, 404);
    assert.equal((await request(port, "/storage.js")).status, 404);
    const head = await request(port, "/", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.equal(Number(head.headers["content-length"]), Buffer.byteLength(page.body));
    const escapedNonce = nonce.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(page.body, new RegExp(`<style nonce="${escapedNonce}"`));
    const worker = await request(port, "/service-worker.js");
    assert.equal(worker.status, 200);
    assert.equal(worker.headers["cache-control"], "no-cache");
  } finally {
    child.kill("SIGTERM");
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
test("lokalna testna instanca omogoča ločeno prijavo samo v testnem načinu", { timeout: 15_000 }, async () => {
  const port = 18900 + Math.floor(Math.random() * 700);
  const dataDir = path.join(os.tmpdir(), `indus-ure-test-login-${process.pid}-${Date.now()}`);
  const password = "test-only-local-password-123";
  const child = spawn(process.execPath, ["outputs/server.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      NODE_ENV: "test",
      INDUS_URE_TEST_MODE: "true",
      TEST_LOCAL_LOGIN_PASSWORD: password
    },
    stdio: ["ignore", "ignore", "ignore"]
  });
  try {
    let health = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        health = await request(port, "/api/health");
        if (health.status === 200) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(health?.status, 200);
    const mode = await request(port, "/api/test-mode");
    assert.deepEqual(JSON.parse(mode.body), { enabled: true, localNetwork: "192.168.50.0/24" });
    const denied = await request(port, "/api/test-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "bojan", password: "wrong-password" })
    });
    assert.equal(denied.status, 401);
    const login = await request(port, "/api/test-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "bojan", password })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers["set-cookie"]?.[0];
    assert.match(cookie || "", /indus-ure-session=/);
    const me = await request(port, "/api/me", { headers: { Cookie: cookie } });
    assert.equal(me.status, 200);
    assert.equal(JSON.parse(me.body).user.id, "bojan");
    const users = await request(port, "/api/users", { headers: { Cookie: cookie } });
    assert.equal(users.status, 200);
    assert.ok(JSON.parse(users.body).users.some((user) => user.id === "bojan"));
    assert.ok(JSON.parse(users.body).users.some((user) => user.id === "ibro"));
    const bootstrap = await request(port, "/api/bootstrap", { headers: { Cookie: cookie } });
    assert.equal(bootstrap.status, 200, bootstrap.body);
    const bootstrapData = JSON.parse(bootstrap.body);
    assert.equal(bootstrapData.user.id, "bojan");
    assert.ok(Array.isArray(bootstrapData.users));
    assert.ok(Array.isArray(bootstrapData.todos));
    assert.ok(Array.isArray(bootstrapData.entries));
    assert.ok(Array.isArray(bootstrapData.clients));
    assert.ok(Array.isArray(bootstrapData.workers));
    assert.ok(Array.isArray(bootstrapData.payrolls));
    assert.ok(Array.isArray(bootstrapData.clientBills));

    const missingTodoLock = await request(port, "/api/todos/missing-id/lock", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        "X-CSRF-Token": JSON.parse(login.body).csrfToken
      },
      body: JSON.stringify({ lockToken: "" })
    });
    assert.equal(missingTodoLock.status, 404, missingTodoLock.body);
    assert.equal(JSON.parse(missingTodoLock.body).code, "todo_not_found");
    const bossTodoHeaders = {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": JSON.parse(login.body).csrfToken
    };
    const workersBefore = await request(port, "/api/workers", { headers: bossTodoHeaders });
    assert.equal(workersBefore.status, 200, workersBefore.body);
    const createdWorkerResponse = await request(port, "/api/workers", {
      method: "POST",
      headers: bossTodoHeaders,
      body: JSON.stringify({ name: "Maja brez Google prijave", email: "", employmentType: "contractor" })
    });
    assert.equal(createdWorkerResponse.status, 201, createdWorkerResponse.body);
    const createdWorker = JSON.parse(createdWorkerResponse.body).worker;
    assert.ok(createdWorker?.id);
    assert.equal(createdWorker.email, "");
    assert.equal(createdWorker.employmentType, "contractor");
    assert.deepEqual(createdWorker.timeEntryForIds, [createdWorker.id]);
    assert.equal(createdWorker.dailyReport.emailEnabled, true);
    assert.equal(createdWorker.dailyReport.includeZeroHours, false);
    assert.match(createdWorker.dailyReport.recipientEmail, /@/);
    const permissionUpdate = await request(port, `/api/workers/${encodeURIComponent("ibro")}`, {
      method: "PUT",
      headers: bossTodoHeaders,
      body: JSON.stringify({
        name: "Ibro",
        email: "ibrahim.etemaj04@gmail.com",
        active: true,
        employmentType: "contractor",
        timeEntryForIds: ["ibro", createdWorker.id],
        dailyReport: {
          emailEnabled: true,
          recipientEmail: "porocila@example.test",
          includeZeroHours: true
        }
      })
    });
    assert.equal(permissionUpdate.status, 200, permissionUpdate.body);
    assert.deepEqual(JSON.parse(permissionUpdate.body).worker.dailyReport, {
      emailEnabled: true,
      recipientEmail: "porocila@example.test",
      includeZeroHours: true
    });
    const assigned = await request(port, "/api/todos", {
      method: "POST",
      headers: bossTodoHeaders,
      body: JSON.stringify({
        date: "2026-07-27",
        client: "Test client",
        title: "Boss assigned task",
        status: "open",
        assigneeIds: ["ibro"]
      })
    });
    assert.equal(assigned.status, 200, assigned.body);
    const assignedData = JSON.parse(assigned.body);
    assert.deepEqual(assignedData.assignedTo.map((user) => user.id), ["ibro"]);
    const createdTodo = assignedData.todos.find((todo) => todo.title === "Boss assigned task");
    assert.ok(createdTodo);
    assert.equal(createdTodo.syncUser, "ibro");
    assert.equal(createdTodo.createdBy, "bojan");

    const focused = await request(port, `/api/todos/${encodeURIComponent(createdTodo.id)}`, { headers: { Cookie: cookie } });
    assert.equal(focused.status, 200, focused.body);
    const focusedData = JSON.parse(focused.body);
    assert.deepEqual(Object.keys(focusedData), ["todo"]);
    assert.equal(focusedData.todo.id, createdTodo.id);
    assert.equal(focusedData.todo.title, "Boss assigned task");

    const focusedLock = await request(port, `/api/todos/${encodeURIComponent(createdTodo.id)}/lock`, {
      method: "POST",
      headers: bossTodoHeaders,
      body: JSON.stringify({})
    });
    assert.equal(focusedLock.status, 200, focusedLock.body);
    assert.match(JSON.parse(focusedLock.body).lockToken || "", /^[a-f0-9]+$/);
    assert.equal(focusedLock.headers["server-timing"], undefined);

    const removedDiagnostics = await request(port, "/api/todo-editor-diagnostics", { headers: { Cookie: cookie } });
    assert.equal(removedDiagnostics.status, 404);

    const noAssignee = await request(port, "/api/todos", {
      method: "POST",
      headers: bossTodoHeaders,
      body: JSON.stringify({
        date: "2026-07-27",
        client: "Test client",
        title: "Task without assignee",
        status: "open",
        assigneeIds: []
      })
    });
    assert.equal(noAssignee.status, 400, noAssignee.body);
    assert.match(JSON.parse(noAssignee.body).error, /vsaj enega/);

    const ibroLogin = await request(port, "/api/test-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "ibro", password })
    });
    assert.equal(ibroLogin.status, 200, ibroLogin.body);
    const ibroCookie = ibroLogin.headers["set-cookie"]?.[0];
    const ibroTodoHeaders = {
      "Content-Type": "application/json",
      Cookie: ibroCookie,
      "X-CSRF-Token": JSON.parse(ibroLogin.body).csrfToken
    };
    const delegatedHours = await request(port, "/api/todos", {
      method: "POST",
      headers: ibroTodoHeaders,
      body: JSON.stringify({
        date: "2026-07-27",
        start: "08:00",
        end: "09:00",
        client: "Test client",
        title: "Ibro may enter delegated worker hours",
        status: "execution",
        assigneeIds: [createdWorker.id]
      })
    });
    assert.equal(delegatedHours.status, 200, delegatedHours.body);
    assert.equal(JSON.parse(delegatedHours.body).todos.find(todo => todo.title === "Ibro may enter delegated worker hours").syncUser, createdWorker.id);
    const crossAssigned = await request(port, "/api/todos", {
      method: "POST",
      headers: ibroTodoHeaders,
      body: JSON.stringify({
        date: "2026-07-27",
        client: "Test client",
        title: "Worker assigned task to Bojan",
        status: "open",
        assigneeIds: ["bojan"]
      })
    });
    assert.equal(crossAssigned.status, 200, crossAssigned.body);
    const crossAssignedData = JSON.parse(crossAssigned.body);
    assert.deepEqual(crossAssignedData.assignedTo.map((user) => user.id), ["bojan"]);
    const workerCreatedForeignTask = crossAssignedData.todos.find((todo) => todo.title === "Worker assigned task to Bojan");
    assert.ok(workerCreatedForeignTask);
    const foreignHours = await request(port, "/api/todos", {
      method: "POST",
      headers: ibroTodoHeaders,
      body: JSON.stringify({
        date: "2026-07-27",
        start: "08:00",
        end: "09:00",
        client: "Test client",
        title: "Worker must not enter Bojan hours",
        status: "execution",
        assigneeIds: ["bojan"]
      })
    });
    assert.equal(foreignHours.status, 403, foreignHours.body);
    const foreignHoursUpdate = await request(port, `/api/todos/${encodeURIComponent(workerCreatedForeignTask.id)}`, {
      method: "PUT",
      headers: ibroTodoHeaders,
      body: JSON.stringify({
        ...workerCreatedForeignTask,
        date: "2026-07-27",
        start: "08:00",
        end: "09:00",
        status: "execution",
        assigneeIds: ["bojan"],
        baseUpdatedAt: workerCreatedForeignTask.updatedAt
      })
    });
    assert.equal(foreignHoursUpdate.status, 403, foreignHoursUpdate.body);
    assert.equal(JSON.parse(foreignHoursUpdate.body).error, JSON.parse(foreignHours.body).error);
    assert.match(JSON.parse(foreignHours.body).error, /nimaš dovoljenja za vpis ur/);
    const removedWorker = await request(port, `/api/workers/${encodeURIComponent(createdWorker.id)}`, {
      method: "DELETE",
      headers: bossTodoHeaders
    });
    assert.equal(removedWorker.status, 200, removedWorker.body);
    assert.equal(JSON.parse(removedWorker.body).action, "deactivated");
    const activeDirectoryAfterRemoval = await request(port, "/api/users", { headers: { Cookie: cookie } });
    assert.equal(activeDirectoryAfterRemoval.status, 200, activeDirectoryAfterRemoval.body);
    assert.equal(JSON.parse(activeDirectoryAfterRemoval.body).users.some((candidate) => candidate.id === createdWorker.id), false);
    const ibroTodos = await request(port, "/api/todos", { headers: { Cookie: ibroCookie } });
    assert.equal(ibroTodos.status, 200, ibroTodos.body);
    assert.ok(JSON.parse(ibroTodos.body).todos.some((todo) => todo.title === "Boss assigned task"));
  } finally {
    child.kill("SIGTERM");
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("lastnik vidi začasno video prilogo pred shranjevanjem, drugi uporabniki ne", async () => {
  const server = await readServerSource();
  assert.match(server, /pendingAttachmentMap\(db\)\[attachmentId\]\?\.some\(entry => entry\.userId === user\.id\)/);
  assert.match(server, /return pendingVisible \|\| savedAttachmentVisible\(db, user, attachmentId, canManageTodo\);/);
});

test("zapiranje obstoječega opravila ne odstranjuje že shranjenih videov", async () => {
  const html = await readAppHtml();
  assert.match(html, /\{ \.\.\.data\.photo, temporaryUpload: true \}/);
  assert.match(html, /function markTodoDialogAttachmentsSaved\(photos = state\.todoDialogPhotos/);
  assert.match(html, /if \(!\(photo\?\.uploadId \|\| photo\?\.temporaryUpload\)/);
  assert.match(html, /delete photo\.temporaryUpload;/);
  assert.match(html, /data = await saveTodoToServer\(todo\);[\s\S]*?markTodoDialogAttachmentsSaved\(todo\.photos, data\.queued\);/);
});

test("completion request UI and authenticated link flow are present", async () => {
  const [server, html] = await Promise.all([
    readServerSource(),
    readAppHtml()
  ]);
  assert.match(server, /TODO_COMPLETION_REQUEST_TTL_MS/);
  assert.match(server, /\/completion-request\$/);
  assert.match(server, /gmailCompletionRequestRaw/);
  assert.match(html, /id="completionRequestDialog"/);
  assert.match(html, /id="completionRequestTodoSelect"/);
  assert.match(html, /id="completionRequestRecipients"/);
  assert.doesNotMatch(html, /id="requestCompletionMenuBtn"/, "Zahtevek za dopolnitev ostane le znotraj posameznega opravila.");
  assert.match(html, /recipientUserIds/);
  assert.match(html, /function openCompletionRequestFromLink\(\)/);
  assert.match(html, /requestTodoCompletion/);
  assert.match(html, /params\.set\("return_to", returnTo\)/);
  assert.match(html, /async function openTodoFromLink\(\{ render = true \} = \{\}\) \{[\s\S]*?if \(render\) \{[\s\S]*?renderTodos\(\);[\s\S]*?renderMonth\(\);[\s\S]*?\}[\s\S]*?await openTodoDialog\(todo\);/);
  assert.doesNotMatch(html, /renderCalendar\(\)/);
  assert.match(server, /\/api\/worker-daily-report/);
  assert.match(server, /workerDigestPortalUrl/);
  assert.match(html, /id="workerDailyDigestDialog"/);
  assert.match(html, /function openWorkerDailyDigestFromLink\(\)/);
  assert.match(html, /worker-digest-worker/);
  assert.match(html, /await openWorkerDailyDigestFromLink\(\);/);
});
test("e-poštna povezava odpre ciljno opravilo pred celotnim nalaganjem", async () => {
  const [server, html, store] = await Promise.all([
    readServerSource(),
    readAppHtml(),
    fs.readFile(path.join(__dirname, "..", "outputs", "postgres-store.js"), "utf8")
  ]);
  assert.match(server, /function visibleTodoForUser\(db, user, id\) \{/);
  assert.match(server, /const todo = visibleTodoForUser\(db, user, targetId\);/);
  assert.match(server, /async function requireUserForFocusedTodo\(req, res\) \{/);
  const storage = await fs.readFile(path.join(__dirname, "..", "outputs", "storage.js"), "utf8");
  assert.match(storage, /function getFocusedPgPool\(\) \{/);
  assert.match(storage, /application_name: "indus-ure-focused-read"/);
  assert.match(storage, /max: 1,/);
  assert.match(server, /getFocusedPgStore\(\)\.sessionWithRevision\(sessionTokenHash\(token\)\)/);
  assert.match(server, /const focused = await getFocusedPgStore\(\)\.focusedTodoForLock\(id\);/);
  assert.match(server, /completionRequestGroup\(id, tokenHash\)/);
  assert.match(server, /function acquireTodoEditLockGroup\(todoId, assignmentIds, user, lockToken = "", now = Date\.now\(\)\) \{/);
  assert.match(server, /function releaseTodoEditLockGroup\(todoId, assignmentIds, user, lockToken = "", now = Date\.now\(\)\) \{/);
  assert.match(server, /const todoEditLockRequest = .*lock.*\.test\(req\.url\);/);
  assert.match(server, /const todoSharePdfTicketRequest = .*share-pdf-ticket.*\.test\(req\.url\);/);
  assert.match(server, /if \(streamedMediaUpload \|\| todoEditLockRequest \|\| todoSharePdfTicketRequest \|\| planningCalendarRequest\) \{\s*handleApi\(req, res\)/);
  assert.match(store, /async focusedTodo\(id, \{ includeAttachments = true \} = \{\}\) \{/);
  assert.match(store, /async focusedTodoForLock\(id\) \{\s*return this\.focusedTodo\(id, \{ includeAttachments: false \}\);\s*\}/);
  assert.match(store, /async completionRequestGroup\(requestedAssignmentId, tokenHash\) \{/);
  assert.match(html, /function hasTodoLink\(\) \{/);
  assert.match(html, /async function openTodoFromLink\(\{ render = true \} = \{\}\)/);
  const bootSource = html.slice(html.indexOf("async function boot()"), html.indexOf("async function reconnectAfterOffline()"));
  assert.match(bootSource, /const bootstrapPromise = api\("\/api\/bootstrap\?initial=1", \{ recoverSession: false \}\);[\s\S]*?const me = await api\("\/api\/me", \{ recoverSession: false \}\);[\s\S]*?applyLightweightSession\(me, \[me\.user\]\.filter\(Boolean\)\);[\s\S]*?const snapshot = await bootstrapPromise;[\s\S]*?applyBootstrapSnapshot\(snapshot\);[\s\S]*?refreshBootstrapAfterTodoLink\(\{ defer: true \}\);[\s\S]*?await openTodoFromLink\(\);/);
  assert.doesNotMatch(bootSource, /await loadAll\(\);/);
  assert.match(html, /if \(render\) \{\s*renderTodos\(\);\s*renderMonth\(\);\s*\}/);
});
test("zagonska identiteta in imenik v PostgreSQL ostaneta ozka", async () => {
  const [server, store] = await Promise.all([
    readServerSource(),
    fs.readFile(path.join(__dirname, "..", "outputs", "postgres-store.js"), "utf8")
  ]);
  assert.match(server, /async function requireUserForLightweightSession\(req, res\) \{/);
  const bootstrapStart = server.indexOf('if (url.pathname === "/api/bootstrap" && req.method === "GET")');
  const bootstrapEnd = server.indexOf('if (url.pathname === "/api/quick-create"', bootstrapStart);
  const bootstrap = server.slice(bootstrapStart, bootstrapEnd);
  assert.ok(bootstrapStart >= 0 && bootstrapEnd > bootstrapStart);
  assert.match(bootstrap, /await requireUserForLightweightSession\(req, res\)/);
  assert.equal((bootstrap.match(/readDbAsync\(/g) || []).length, 1);
  assert.match(bootstrap, /const initialOnly = url\.searchParams\.get\("initial"\) === "1";/);
  assert.match(bootstrap, /DATABASE_URL && initialOnly\s*\? await getPgStore\(\)\.initialBootstrapSeed\(user\)\s*:\s*DATABASE_URL \? normalizeDb\(await getPgStore\(\)\.load\(\{ forDisplayOnly: true \}\)\)\.db : await readDbAsync\(\)/);
  assert.match(bootstrap, /snapshot\.entries = visibleEntriesForUser\(db, user\)/);
  assert.match(bootstrap, /todos: visibleTodosForUser\(db, user\)/);
  assert.match(bootstrap, /snapshot\.payrolls = payrollForUser\(db, user\)/);
  assert.match(bootstrap, /snapshot\.clientBills = user\.role === "boss"/);
  assert.match(server, /if \(url\.pathname === "\/api\/me"\) \{[\s\S]*?await requireUserForLightweightSession\(req, res\)/);
  assert.match(server, /if \(url\.pathname === "\/api\/users" && req\.method === "GET"\) \{[\s\S]*?await requireUserForLightweightSession\(req, res\);[\s\S]*?getPgStore\(\)\.publicUserDirectory\(\)/);
  assert.match(store, /async sessionWithRevision\(tokenHash\) \{[\s\S]*?jsonb_build_object\(/);
  assert.match(store, /async publicUserDirectory\(\) \{/);
  assert.doesNotMatch(store, /async publicUserDirectory\(\) \{[\s\S]{0,900}this\.load\(\)/);
  assert.match(store, /async quickCreateSeed\(user\) \{/);
  assert.doesNotMatch(store, /async quickCreateSeed\(user\) \{[\s\S]{0,2400}this\.load\(\)/);
  assert.match(store, /async initialBootstrapSeed\(user\) \{/);
  assert.match(store, /initialBootstrapSeed\(user\)[\s\S]{0,7000}t\.archived_at is null/);
  assert.doesNotMatch(store, /async initialBootstrapSeed\(user\) \{[\s\S]{0,7000}this\.load\(\)/);
});

test("initial application shell waits for one snapshot and renders only the active view", async () => {
  const html = await readAppHtml();
  const bootSource = html.slice(html.indexOf("async function boot()"), html.indexOf("async function reconnectAfterOffline()"));
  const renderSource = html.slice(html.indexOf("function render()"), html.indexOf("function calendarDayTodoSort"));
  assert.match(html, /<body class="booting">/);
  assert.match(html, /body\.booting #loginScreen,[\s\S]*?body\.booting #app/);
  assert.match(html, /body\.login-ready \.login-screen[\s\S]*?url\("assets\/indus-hero-electro\.png"\)/);
  assert.match(bootSource, /const bootstrapPromise = api\("\/api\/bootstrap\?initial=1", \{ recoverSession: false \}\);/);
  assert.match(html, /function refreshBootstrapAfterTodoLink\(\{ defer = false \} = \{\}\)/);
  assert.match(html, /window\.requestIdleCallback\(refresh, \{ timeout: 750 \}\)/);
  assert.match(bootSource, /refreshBootstrapAfterTodoLink\(\{ defer: true \}\);/);
  assert.match(bootSource, /finishStartupInBackground\(\);/);
  assert.match(html, /id="clientBillProcessing"/);
  assert.match(html, /function setClientBillProcessing\(active\)/);
  assert.match(html, /setClientBillProcessing\(true\);[\s\S]*?finally \{\s*setClientBillProcessing\(false\);/);
  assert.match(renderSource, /if \(state\.view === "calendar"\) renderMonth\(\);/);
  assert.match(renderSource, /if \(state\.view === "todos"\) renderTodos\(\);/);
  assert.match(renderSource, /if \(state\.view === "billing"\) renderBillingView\(\);/);
});

test("spletni zagon ne pokaže zastarele oznake spremembe iz lokalnega predpomnilnika", async () => {
  const [html, worker] = await Promise.all([
    readAppHtml(),
    fs.readFile(path.join(__dirname, "..", "outputs", "service-worker.js"), "utf8")
  ]);
  const cachedSnapshot = html.slice(html.indexOf("function applyOnlineCachedSnapshot"), html.indexOf("function showLoginScreen"));
  assert.match(cachedSnapshot, /state\.todos = \(snapshot\.todos \|\| \[\]\)\.map\(\(todo\) => \{/);
  assert.match(cachedSnapshot, /delete cached\.changeNotice;/);
  assert.match(cachedSnapshot, /delete cached\.changeNoticesByUser;/);
  assert.match(worker, /const CACHE_NAME = "indus-ure-shell-v13";/);
});

test("hitre bližnjice odprejo pravo formo in filter zaključenih opravil ostane ločen po uporabniku", async () => {
  const html = await readAppHtml();
  assert.match(html, /href="\?quick=task"/);
  assert.match(html, /href="\?quick=hours"/);
  assert.match(html, /function quickCreateHref\(mode\)/);
  assert.match(html, /async function openQuickCreateFromLink\(\)/);
  assert.match(html, /if \(mode === "hours"\) await openStandaloneHoursDialog\(\);/);
  assert.match(html, /await openQuickCreateFromLink\(\);/);
  assert.match(html, /const todoBillingFilterKey = "indus-ure-todo-billing-filter";/);
  assert.match(html, /id="todoShowUnbilled"/);
  assert.match(html, /id="todoShowBilled"/);
  assert.match(html, /state\.todoSortMode === "completed"[\s\S]{0,360}todoHasConfirmedClientBill\(todo\)/);
  assert.match(html, /localStorage\.setItem\(todoBillingFilterStorageKey\(\), JSON\.stringify/);
});
test("monthly drag autoscrolls at the edge while a short mouse click still opens the event", async () => {
  const html = await readAppHtml();
  assert.match(html, /const MONTH_TODO_AUTO_SCROLL_EDGE = 108;/);
  assert.match(html, /function tickMonthTodoPointerDragAutoScroll\(timestamp\)/);
  assert.match(html, /cancelAnimationFrame\(drag\.autoScrollFrame\)/);
  assert.match(html, /drag\.autoScrollFrame = requestAnimationFrame\(tickMonthTodoPointerDragAutoScroll\)/);
  assert.match(html, /drag\.holdTimer = window\.setTimeout\(activateMonthTodoPointerDrag, MONTH_TODO_DRAG_HOLD_MS\);/);
  assert.match(html, /if \(drag\.pointerType === "touch"\)[\s\S]{0,600}else \{[\s\S]{0,400}activateMonthTodoPointerDrag\(\);/);
  assert.match(html, /state\.quickCreateMode = mode;/);
  assert.match(html, /\$\("todoDialog"\)\.addEventListener\("close", finishQuickCreateLink\);/);
});

test("hitre PWA bližnjice imajo ločen manifest in ne naložijo celotne zgodovine", async () => {
  const [server, store, html, worker, manifest] = await Promise.all([
    readServerSource(),
    fs.readFile(path.join(__dirname, "..", "outputs", "postgres-store.js"), "utf8"),
    readAppHtml(),
    fs.readFile(path.join(__dirname, "..", "outputs", "service-worker.js"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "outputs", "manifest.webmanifest"), "utf8")
  ]);
  assert.match(server, /url\.pathname === "\/api\/quick-create"/);
  assert.match(server, /getPgStore\(\)\.quickCreateSeed\(user\)/);
  assert.match(server, /manifest\.start_url = `\/\?quick=\$\{quickMode\}`/);
  assert.match(store, /async quickCreateSeed\(user\)/);
  assert.match(store, /indus_clients order by lower\(alias\), lower\(name\)/);
  const quickSeed = store.slice(store.indexOf("async quickCreateSeed"), store.indexOf("// A link from e-mail"));
  assert.doesNotMatch(quickSeed, /this\.load\(/);
  assert.match(html, /function applyQuickCreateSnapshot\(data\)/);
  assert.match(html, /api\(`\/api\/quick-create\?mode=\$\{encodeURIComponent\(quickMode\)\}`/);
  assert.match(html, /body\.quick-create #app \{ display: none !important; \}/);
  assert.match(html, /const destination = current\.pathname \+ current\.search \+ current\.hash;/);
  assert.match(html, /window\.setTimeout\(\(\) => location\.replace\(destination\), 0\)/);
  assert.match(worker, /if \(!url\.searchParams\.has\("quick"\) &&/);
  assert.match(manifest, /"shortcuts"/);
  assert.match(manifest, /"url": "\/\?quick=task"/);
});

test("boss can create a task for workers directly from admin view", async () => {
  const html = await readAppHtml();
  assert.match(html, /\$\("newTodoButton"\)\.classList\.remove\("hidden"\);/);
  assert.match(html, /function startTodoForDate\(date = ""\) \{\s*openTodoDialog\(\{ date, _adminCreate: isAdminView\(\) \}\);/);
  assert.match(html, /todo\._adminCreate\s*\? \[\]/);
  assert.match(html, /id="todoFormAssigneeLabel"/);
  assert.match(html, /Izberi vsaj enega izvajalca\./);
  assert.match(html, /function setTodoDialogSaving\(saving\)/);
  assert.match(html, /save\.classList\.toggle\("is-saving", Boolean\(saving\)\)/);
  assert.match(html, /todoDialogSaveInFlight\) event\.preventDefault\(\)/);
  assert.match(html, /\$\("todoDialog"\)\.addEventListener\("click", \(event\) => \{\s*if \(event\.target !== event\.currentTarget\) return;\s*event\.preventDefault\(\);[\s\S]*?const hasContent = isNew && todoCreationDraftHasContent\(todoCreationDraftFromForm\(\)\);/);
  assert.match(html, /\$\("newTodoButton"\)\.textContent = "Dodaj opravilo";/);
  assert.match(html, /add\.title = isAdminView\(\) \? 'Dodaj opravilo'/);
  assert.doesNotMatch(html, /Dodaj opravilo za delavca/);
  assert.match(html, /function openStandaloneHoursDialog\(date = dateKey\(new Date\(\)\), \{ adminCreate = false, draft = \{\} \} = \{\}\)/);
  assert.match(html, /\$\("writeHoursButton"\)\.addEventListener\("click", \(\) => openStandaloneHoursDialog\(\)\.catch/);
  assert.match(html, /function suggestedTimeRange\(todo = \{\}\)[\s\S]*?timeEntryStatusIds\.has\(todoStatus\(item\.status\)\.id\)[\s\S]*?dayTimelineMinutes\(item\.end\)[\s\S]*?const startMinutes = latestEndMinutes/);
});

test("nova forma opravila ohrani osnutek med vrstama vnosa in ne podeduje stranke iz obra\u010duna", async () => {
  const html = await readAppHtml();
  assert.match(html, /#todoDialog #todoFormStatusField \{ order: -1; \}/);
  assert.match(html, /\$\("todoFormClient"\)\.value = client\?\.search \|\| todo\.client \|\| "";/);
  assert.doesNotMatch(html, /\$\("todoFormClient"\)\.value = client\?\.search \|\| todo\.client \|\| \$\("reportClient"\)/);
  assert.match(html, /function todoCreationDraftFromForm\(\)/);
  assert.match(html, /openStandaloneHoursDialog\(date, \{ adminCreate: isAdminView\(\), draft \}\)/);
  assert.match(html, /status: draft\._taskStatus \|\| "open"/);
  assert.match(html, /const todoInternalCompanyStatusIds = new Set\(\["internal", \.\.\.todoOrderStatusIds\]\);/);
  assert.match(html, /function applyTodoFormInternalCompanyClient\(\)/);
  assert.match(html, /todoStatusUsesInternalCompanyClient\(button\.dataset\.status\)/);
});

test("nova forma samodejno obnovi osnutek po osvežitvi, X pa ga izrecno zavrže", async () => {
  const html = await readAppHtml();
  assert.match(html, /const offlineTodoCreationDraftStore = "creationDrafts"/);
  assert.match(html, /const offlineTodoCreationDraftMaxAgeMs = 14 \* 24 \* 60 \* 60 \* 1000/);
  assert.match(html, /function persistTodoCreationDraft\(\{ closing = false \} = \{\}\)/);
  assert.match(html, /localStorage\.setItem\(record\.key, JSON\.stringify\(record\)\)/);
  assert.match(html, /document\.visibilityState === "hidden"\) persistTodoCreationDraft\(\)\.catch/);
  assert.match(html, /\$\("closeTodoDialog"\)\.addEventListener\("click", \(\) => \{[\s\S]*?if \(isNewTodoCreationDialog\(\)\) \{[\s\S]*?state\.todoCreationDraftCommitted = true;[\s\S]*?clearTodoCreationDraft\(\)\.catch\(\(\) => \{\}\);[\s\S]*?\$\("todoDialog"\)\.close\(\);/);
  assert.match(html, /if \(keepAsDraft\) persistTodoCreationDraft\(\{ closing: true \}\)\.catch/);
  assert.match(html, /async function openRecoveredTodoCreationDraftAtStartup\(\)/);
  assert.match(html, /await openRecoveredTodoCreationDraftAtStartup\(\);/);
  assert.match(html, /const hasContent = isNew && todoCreationDraftHasContent\(todoCreationDraftFromForm\(\)\);/);
  assert.match(html, /if \(!isNew \|\| hasContent \|\| moduleValues\.todoDialogSaveInFlight\) \{[\s\S]*?event\.stopImmediatePropagation\(\);/);
  assert.match(html, /id="discardTodoCreationDraft"/);
  assert.match(html, /await clearTodoCreationDraft\(\);\s*if \(!\$\("todoDialog"\)\.open \|\| current !== taskDialogGeneration\) return;\s*discardTemporaryTodoAttachments\(\);/);
});

test("zgodovina opravila je šefovski pogled z navigacijo po dejanskih prejšnjih stanjih", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(server, /let TODO_REVISION_HISTORY_LIMIT = config\(\)\.history\.eventVersions/);
  assert.match(server, /function appendTodoRevision\(previousTodo, nextTodo, user, action/);
  assert.match(server, /user\.role === "boss" \? \{ history, revisionHistory \} : \{\}/);
  assert.match(server, /updatedTodo\.revisionHistory = appendTodoRevision\(existing, updatedTodo, user, action, now\)/);
  assert.match(html, /if \(!todo\.id \|\| state\.user\?\.role !== "boss"\)/);
  assert.match(html, /data-todo-history-nav="-1"/);
  assert.match(html, /data-todo-history-nav="1"/);
  assert.match(html, /function navigateTodoHistory\(offset\)/);
  assert.match(html, /#todoDialog\.is-history-preview \.modal-body/);
  assert.match(html, /Gledaš prejšnjo različico/);
});

test("todo polish persists client report sorting and closes the daily view after explicit save", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(html, /const reportClientSortModes = \["recent", "hours_desc", "oldest", "count_desc", "name_asc", "name_desc"\]/);
  assert.match(html, /sort: state\.reportClientSort/);
  assert.match(html, /saveDayTimelineDrafts\(\{ closeAfterSave: true \}\)/);
  assert.match(html, /const sameView = \(\) => \$\("dayTimelineDialog"\)\.open && state\.dayTimelineSessionId === sessionId/);
  assert.match(html, /if \(closeAfterSave && sameView\(\)[\s\S]*?\$\("dayTimelineDialog"\)\.close\(\);/);
  assert.match(html, /function capitalizeTodoText\(value\)/);
  assert.match(server, /function capitalizeTodoText\(value\)/);
});

test("iskanje omogo\u010da skok do opravila z za\u010dasno poudaritvijo", async () => {
  const html = await readAppHtml();
  assert.match(html, /class="search-result-locate icon-btn"/);
  assert.match(html, /function revealTodoFromSearch\(todo\)/);
  assert.match(html, /target\.scrollIntoView\(\{ behavior: matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches \? "instant" : "smooth", block: "center", inline: "center" \}\)/);
  assert.match(html, /target\.classList\.add\("search-result-highlight"\)/);
  assert.match(html, /@keyframes search-result-highlight/);
});
test("calendar-only task controls are date-bound, unavailable for time entries, and excluded only from task lists", async () => {
  const html = await readAppHtml();
  const materialIndex = html.indexOf('id="todoFormMaterialField"');
  const dateTimeIndex = html.indexOf('id="todoFormDateTimeSection"');
  const attachmentsIndex = html.indexOf('id="todoFormAttachments"');
  assert.ok(materialIndex >= 0 && dateTimeIndex > materialIndex && attachmentsIndex > dateTimeIndex);
  assert.match(html, /<details class="todo-form-date-time" id="todoFormDateTimeSection">/);
  assert.match(html, /placeholder="Vpi&#353;i predvideni material"/);
  assert.match(html, /<details class="todo-status-direct-field" id="todoFormStatusField">/);
  assert.match(html, /id="todoFormStatusSummary"/);
  assert.match(html, /function closeOtherTodoFormFoldouts\(opened\)/);
  assert.match(html, /\$\("todoFormStatusField"\)\.open = false;\s*\$\("todoFormDateTimeSection"\)\.open = Boolean\(editing \|\| state\.todoHoursSourceId \|\| state\.todoStandaloneHours \|\| state\.todoNoteEntry \|\| moduleValues\.timeEntryStatusIds\.has\(requestedStatus\)\);/);
  assert.match(html, /#todoDialog \.todo-form-date-time-grid \{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(html, /id="todoFormWarrantyField"/);
  assert.match(html, /class="todo-form-option todo-form-warranty" id="todoFormWarrantyField"/);
  assert.match(html, /class="todo-form-option todo-form-urgent" id="todoFormUrgentField"/);
  assert.match(html, /id="todoFormLateTimeEntryNotice"/);
  assert.match(html, /function updateTodoFormLateTimeEntryNotice\(\)/);
  assert.match(html, /state\.user\?\.role === "boss"/);
  assert.match(html, /Zahtevaj dopolnitev vnosa ur/);
  assert.match(html, /function compactExternalLinkLabel\(value\)/);
  assert.match(html, /class="inline-url"/);
  assert.match(html, /id="todoFormCalendarOnly"/);
  assert.match(html, /id="todoFormCalendarOnlyField"/);
  assert.match(html, /const isTimeEntry = moduleValues\.timeEntryStatusIds\.has\(\$\('todoFormStatus'\)\.value\);[\s\S]*?const isMaterialEntry = \$\('todoFormStatus'\)\.value === 'material';[\s\S]*?const isNoteEntry = \$\('todoFormStatus'\)\.value === 'note';[\s\S]*?const lockedToOneDay = isTimeEntry \|\| isMaterialEntry \|\| isNoteEntry;[\s\S]*?const canShowOnlyInCalendar = Boolean\(date && !lockedToOneDay\);/);
  assert.match(html, /if \(!canShowOnlyInCalendar\) calendarOnly\.checked = false;/);
  assert.match(html, /calendarOnly: Boolean\(!moduleValues\.timeEntryStatusIds\.has\(selectedStatus\) && !materialEntry && !noteEntry && \$\("todoFormDate"\)\.value && \$\("todoFormCalendarOnly"\)\.checked\)/);
  assert.match(html, /!todo\.calendarOnly && \(state\.todoSortMode === "imported" \? isImportedTodo\(todo\) : !isImportedTodo\(todo\)\)/);
  assert.match(html, /function calendarTodos\(\{ includeArchived = false, workerIds = state\.calendarWorkerIds, locateEventId = null \} = \{\}\) \{[\s\S]*?!isImportedTodo\(todo\)/);
});

test("vpis ur uporablja enak seznam izvornih statusov v brskalniku in strežniku", async () => {
  const [html, server] = await Promise.all([readAppHtml(), readServerSource()]);
  const browserStatuses = JSON.parse(html.match(/const projectHoursSourceStatuses = new Set\((\[[^;]+?\])\);/)[1]);
  const serverStatuses = JSON.parse(server.match(/const PROJECT_HOURS_SOURCE_STATUSES = new Set\((\[[^;]+?\])\);/)[1]);
  assert.deepEqual(browserStatuses, serverStatuses);
  assert.match(html, /projectHoursSourceStatuses\.has\(source\.status\)/);
  assert.match(html, /id="writeHoursFromTodo"/);
  assert.match(html, /id="todoFooterWriteHours"/);
  assert.match(server, /!PROJECT_HOURS_SOURCE_STATUSES\.has\(source\.status\)/);
});

test("izvorno opravilo se prikaže samo pri res povezanem vpisu ur", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(html, /function sourceProjectDetailsForTodo\(todo = \{\}\)/);
  assert.match(html, /linkedToProject: Boolean\(isTimeEntry && sourceId && \(source \|\| sourceTitle\)\)/);
  assert.match(html, /sourceLookupPending: Boolean\(isTimeEntry && sourceId && !source && !state\.todoSnapshotLoaded\)/);
  assert.match(html, /box\.classList\.toggle\("hidden", !linkedToProject \|\| sourceLookupPending\);/);
  assert.match(html, /function refreshOpenTodoSourceProject\(\) \{/);
  assert.match(html, /sourceProjectTitle: source\.title \|\| ""/);
  assert.match(server, /const sourceProjectTodoId = status === "execution"/);
  assert.match(server, /sourceProjectTitle,/);
});

test("blocked form saves keep an accessible error inside the active form", async () => {
  const html = await readAppHtml();
  assert.match(html, /\.form-validation-error \{[\s\S]*?position: sticky;/);
  assert.match(html, /function showFormValidationError\(formOrField, message, field = null\)/);
  assert.match(html, /node\.setAttribute\("role", "alert"\)/);
  assert.match(html, /const details = target\?\.closest\("details"\);[\s\S]*?details\.open = true;/);
  assert.match(html, /focusTarget\.scrollIntoView\?\.\(\{ block: "center"/);
  assert.match(html, /document\.addEventListener\("invalid", \(event\) => \{[\s\S]*?showFormValidationError\(form, validationMessageForField\(field\), field\)/);
  assert.match(html, /function invalidTodoForm\(message, fieldOrId = ""\)/);
  assert.match(html, /showFormValidationError\(\$\("paymentForm"\), "Vpiši znesek za izplačilo\./);
  assert.match(html, /showFormValidationError\(\$\("advanceForm"\), "Vpiši komentar za ta vnos\./);
  assert.match(html, /showFormValidationError\(\$\("quickClientForm"\), "Vpiši vsaj vzdevek stranke\./);
});

test("date sort is ascending and client view hides only order status chips", async () => {
  const html = await readAppHtml();
  assert.match(html, /function todoDateSort\(a, b\) \{[\s\S]*?String\(a\.date\)\.localeCompare\(String\(b\.date\)\)[\s\S]*?String\(a\.start \|\| "00:00"\)\.localeCompare\(String\(b\.start \|\| "00:00"\)\)[\s\S]*?String\(a\.end \|\| "00:00"\)\.localeCompare\(String\(b\.end \|\| "00:00"\)\)/);
  assert.match(html, /const showStatusChip = !todoOrderStatusIds\.has\(todo\.status\);/);
  assert.match(html, /showStatusChip \? `<span class="todo-chip todo-status-chip todo-status-color \$\{todoStatusClass\(todo\.status\)\}">/);
});

test("logistična statusa sta ločena, Vrni nima več stare oznake in ročni filter nima odvečnega opisa", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.ok(html.includes('{ id: "return_and_bill", label: "Vrne naj" }'));
  assert.ok(html.includes('{ id: "bill", label: "Pora\\u010dunaj" }'));
  assert.ok(html.includes('{ id: "return", label: "Vrni" }'));
  assert.match(html, /\.todo-status-bill \{ --todo-bg: #d96b25;/);
  assert.match(html, /"return_and_bill", "bill", "return"/);
  assert.doesNotMatch(html, /Ustaljeni vrstni red/);
  assert.match(server, /return_and_bill: \{ label: "Vrne naj", googleColorId: "4" \}/);
  assert.match(server, /bill: \{ label: "Poračunaj", googleColorId: "6" \}/);
  assert.match(server, /return: \{ label: "Vrni", googleColorId: "3" \}/);
});

test("PDF poročilo uporabi seji vezan neposredni prenos, tudi na mobilnem Firefoxu", async () => {
  const [html, server, nginx] = await Promise.all([
    readAppHtml(),
    readServerSource(),
    fs.readFile(path.join(__dirname, "..", "deploy", "nginx-indus-ure.conf"), "utf8")
  ]);
  assert.match(html, /function requestClientReportPdfDownload\(payload, retried = false\)/);
  assert.match(html, /\/api\/client-report\/pdf-ticket/);
  assert.match(html, /function clientReportDownloadWindow\(\)/);
  assert.match(html, /window\.open\("about:blank", "_blank"\)/);
  assert.match(html, /function startClientReportDownload\(downloadUrl, targetWindow = null\)/);
  assert.doesNotMatch(html, /function fetchClientReportPdf\(/);
  assert.match(server, /CLIENT_REPORT_DOWNLOAD_TICKET_TTL_MS/);
  assert.match(server, /function createClientReportDownloadTicket\(/);
  assert.match(server, /function clientReportDownloadTicketForRequest\(/);
  assert.match(server, /url\.pathname === "\/api\/client-report\/pdf-ticket"/);
  assert.match(server, /url\.pathname === "\/api\/client-report\/pdf-download"/);
  assert.match(server, /sameSession/);
  assert.match(nginx, /location = \/api\/client-report\/pdf-download \{[\s\S]*?access_log off;/);
});

test("skupni obračun strank uporablja shranjeni kljukici brez Excel izvozov", async () => {
  const html = await readAppHtml();
  assert.match(html, /id="reportBillingFilterControl"/);
  assert.match(html, /id="reportShowPending"/);
  assert.match(html, /id="reportShowBilled"/);
  assert.match(html, /JSON\.stringify\(\{[\s\S]*?pending: state\.showClientPending,[\s\S]*?billed: state\.showClientBilled/);
  assert.match(html, /reportClientBill\(todo\) \? state\.showClientBilled : state\.showClientPending/);
  assert.doesNotMatch(html, /id="exportReportExcel"/);
  assert.doesNotMatch(html, /id="exportInvoicesExcel"/);
  assert.doesNotMatch(html, /function exportReportExcel\(/);
  assert.doesNotMatch(html, /function exportInvoiceDataExcel\(/);
});
test("prijavljen uporabnik dobi neblokirajoč zagonski okvir in PostgreSQL indekse", async () => {
  const [html, store] = await Promise.all([
    readAppHtml(),
    fs.readFile(path.join(__dirname, "..", "outputs", "postgres-store.js"), "utf8")
  ]);
  assert.match(html, /id="appStartupStatus"/);
  assert.match(html, /function applyOnlineCachedSnapshot\(snapshot\)/);
  assert.match(html, /const bootstrapPromise = api\("\/api\/bootstrap\?initial=1", \{ recoverSession: false \}\);/);
  assert.match(html, /get\("lan_support"\) === "1"/);
  assert.match(html, /await loadLocalTestMode\(\);\s*if \(error\?\.status === 401 && await startPublicGoogleLogin\(\)\)/);
  assert.match(html, /const cachedSnapshotPromise = usableOfflineSnapshot\(\)\.catch\(\(\) => null\);/);
  assert.match(html, /body\.app-hydrating #app \.main \{ pointer-events: none; \}/);
  assert.match(html, /setStartupHydrating\(false\);/);
  assert.match(store, /indus_tasks_active_schedule_idx/);
  assert.match(store, /indus_tasks_archived_schedule_idx/);
  assert.match(store, /indus_task_assignments_worker_order_idx/);
  assert.match(store, /indus_entries_worker_date_idx/);
  assert.match(store, /indus_client_bills_status_updated_idx/);
});

test("dogodek in vsaka priloga imata varno deljenje brez dodatnega zavihka", async () => {
  const [html, server] = await Promise.all([
    readAppHtml(),
    readServerSource()
  ]);
  assert.match(html, /id="shareTodoPdf"/);
  assert.match(html, /share-todo-form-photo/);
  assert.match(html, /function shareFileOnMobileOrDownload\(/);
  assert.match(html, /navigator\.share\(\{ title, files: \[file\] \}\)/);
  assert.match(html, /function requestTodoSharePdfDownload\(todoId, retried = false\)/);
  assert.match(html, /\/api\/todos\/\$\{encodeURIComponent\(todoId\)\}\/share-pdf-ticket/);
  assert.doesNotMatch(html.slice(html.indexOf("function shareFileOnMobileOrDownload"), html.indexOf("async function downloadClientReportPdf")), /window\.open/);
  assert.match(server, /const todoSharePdfDownloadTickets = new Map\(\);/);
  assert.match(server, /function createTodoSharePdfDownloadTicket\(/);
  assert.match(server, /function todoSharePdfDownloadTicketForRequest\(/);
  assert.match(server, /async function sendTodoSharePdf\(/);
  assert.match(server, /share-pdf-ticket/);
  assert.match(server, /url\.pathname === "\/api\/todos\/share-pdf-download"/);
  assert.match(server, /const todoSharePdfTicketRequest =/);
});

test("produkcijska lokalna podporna prijava zahteva zaupanja vreden LAN proxy", { timeout: 15_000 }, async () => {
  const port = 19600 + Math.floor(Math.random() * 300);
  const dataDir = path.join(os.tmpdir(), `indus-ure-lan-support-${process.pid}-${Date.now()}`);
  const password = "lan-support-test-password-2026-only";
  const child = spawn(process.execPath, ["outputs/server.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      NODE_ENV: "test",
      INDUS_URE_LAN_SUPPORT_TEST_MODE: "true",
      LAN_SUPPORT_LOGIN_ENABLED: "true",
      LAN_SUPPORT_LOGIN_PASSWORD: password
    },
    stdio: ["ignore", "ignore", "ignore"]
  });
  try {
    let health = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        health = await request(port, "/api/health");
        if (health.status === 200) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(health?.status, 200);

    const publicMode = await request(port, "/api/test-mode");
    assert.deepEqual(JSON.parse(publicMode.body), { enabled: false, localNetwork: "" });

    const publicAttempt = await request(port, "/api/test-login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Real-IP": "198.51.100.10" },
      body: JSON.stringify({ userId: "bojan", password })
    });
    assert.equal(publicAttempt.status, 404);

    const lanHeaders = { "X-Real-IP": "192.168.50.77" };
    const lanMode = await request(port, "/api/test-mode", { headers: lanHeaders });
    assert.deepEqual(JSON.parse(lanMode.body), {
      enabled: true,
      localNetwork: "192.168.50.0/24",
      supportLogin: true
    });
    const rejected = await request(port, "/api/test-login", {
      method: "POST",
      headers: { ...lanHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "bojan", password: "wrong-password" })
    });
    assert.equal(rejected.status, 401);
    const accepted = await request(port, "/api/test-login", {
      method: "POST",
      headers: { ...lanHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "bojan", password })
    });
    assert.equal(accepted.status, 200, accepted.body);
    const cookie = accepted.headers["set-cookie"]?.[0] || "";
    assert.match(cookie, /indus-ure-session=/);
    assert.match(cookie, /HttpOnly/);
    const me = await request(port, "/api/me", { headers: { ...lanHeaders, Cookie: cookie } });
    assert.equal(me.status, 200, me.body);
    assert.equal(JSON.parse(me.body).user.id, "bojan");
    assert.equal(JSON.parse(me.body).googleSignedIn, false);
  } finally {
    child.kill("SIGTERM");
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
test("dnevni obračun prikaže ločene postavke in ne povprečne urne tarife", async () => {
  const html = await readAppHtml();
  const server = await readServerSource();
  assert.match(html, /function billingHoursBreakdown\(lines\)/);
  assert.match(html, /function billingDayBreakdownMarkup\(lines, totals\)/);
  assert.match(html, /Skupaj prevoz/);
  assert.match(html, /Skupaj za izplačilo/);
  assert.match(html, /group\.type === "meal" \? "malica " : ""/);
  assert.match(html, /function billingUnpaidMealMinutes\(line\)/);
  assert.doesNotMatch(html, /const hourlyRate = day\.hours > 0 \? Number\(\(day\.workAmount \/ day\.hours\)/);
  assert.match(server, /unpaidMealMinutes/);
});
