"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");
const { Pool } = require("pg");
const { PostgresStore } = require("../outputs/postgres-store");
const { prunePostgresAuth } = require("../outputs/auth-maintenance");
const { createCalendarSyncStore, KEY: CALENDAR_STATE_KEY } = require("../outputs/calendar-sync-store");
const { normalizeDb, createSession, sessionTokenHash, attachmentVisibleToUser } = require("../outputs/server");
const { dumpConsistentDatabase, dumpDatabase, sanitize, mediaManifest, checkMediaIntegrity } = require("./backup-indus-ure");
const { renderReadableCsv, readReadableSnapshot } = require("./backup-readable-csv");

const expected = process.env.PG_QA_DATABASE || "";
const url = new URL(process.env.DATABASE_URL || "postgresql://invalid/invalid");
if (!/^indus_ure_qa_[a-z0-9_]+$/.test(expected) || decodeURIComponent(url.pathname.slice(1)) !== expected
    || !["127.0.0.1", "localhost"].includes(url.hostname) || process.env.NODE_ENV !== "test") {
  throw new Error("PostgreSQL QA refuses a non-isolated database or environment.");
}
const media = path.resolve(process.env.MEDIA_DIR || "");
const reportPath = process.env.PG_QA_REPORT;
if (!reportPath || !media.includes("indus-ure-qa-")) throw new Error("Private QA media/report paths are required.");
const pool = new Pool({ connectionString: url.href, max: 4 });
const secondPool = new Pool({ connectionString: url.href, max: 2 });
const store = new PostgresStore(pool, media);
const other = new PostgresStore(secondPool, media);
const checks = [];
const check = (name, details = {}) => { checks.push({ name, pass: true, ...details }); console.log(JSON.stringify({ check: name, ok: true, ...details })); };
const tables = ["indus_users", "indus_sessions", "indus_clients", "indus_tasks", "indus_task_assignments", "indus_entries", "indus_attachments", "indus_debts", "indus_payrolls", "indus_client_bills", "indus_billing_locks", "indus_meta"];
const keyFor = table => table === "indus_clients" ? "client_id" : table === "indus_sessions" ? "token_hash" : table === "indus_meta" ? "key" : "id";
async function fingerprints() {
  const result = {};
  for (const table of tables) {
    const rows = await pool.query(`select ${keyFor(table)} as id, xmin::text as version from ${table}`);
    result[table] = Object.fromEntries(rows.rows.map(row => [row.id, row.version]));
  }
  return result;
}
async function digest(recovery = false) {
  const result = {};
  for (const table of tables) {
    const rows = await pool.query(`select data from ${table} order by ${keyFor(table)}`);
    let data = rows.rows;
    if (recovery && table === "indus_sessions") data = [];
    if (recovery && ["indus_users", "indus_meta"].includes(table)) data = data.map(row => ({ data: sanitize(row.data) }));
    result[table] = { count: data.length, sha256: crypto.createHash("sha256").update(JSON.stringify(data)).digest("hex") };
  }
  return result;
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label) {
  for (let i = 0; i < 160; i++) { if (await fn()) return; await delay(50); }
  throw new Error(`Timeout: ${label}`);
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await until(() => child.exitCode !== null || child.signalCode !== null, "QA server stop");
}
async function main() {
  const actual = await pool.query("select current_database() as name");
  assert.equal(actual.rows[0].name, expected);
  const mode = process.argv[2] || "--fresh";
  if (["--verify-restore", "--verify-recovery"].includes(mode)) {
    const original = JSON.parse(await fs.readFile(reportPath, "utf8"));
    assert.deepEqual(await digest(), mode === "--verify-recovery" ? original.recoveryDigest : original.restoreDigest);
    for (const id of [original.attachmentId, original.sourceId].filter(Boolean)) {
      const file = await store.getAttachment(id);
      assert.ok(file);
      assert.equal(crypto.createHash("sha256").update(await fs.readFile(file.filePath)).digest("hex"), id);
    }
    check(mode === "--verify-recovery" ? "restore.real_sanitized_recovery_format_and_media_hash" : "restore.database_rows_and_media_hash");
    if (mode === "--verify-recovery") {
      const restoredCsv = renderReadableCsv(await readReadableSnapshot(pool), original.csvMetadata);
      for (const file of restoredCsv) {
        assert.equal(file.content, await fs.readFile(path.join(path.dirname(reportPath), file.name), "utf8"));
      }
      check("restore.readable_csv_exactly_matches_restored_database");
    }
    return;
  }
  if (mode === "--upgrade") {
    const before = await digest();
    await store.ensure({});
    const db = await store.load();
    const moneySnapshot = snapshot => (snapshot.payrolls || []).map(p => ({ id: p.id,
      totalAmount: p.totalAmount, workAmount: p.workAmount, kmAmount: p.kmAmount,
      payoutAmount: p.payoutAmount, paidAmount: p.paidAmount,
      lines: (p.lines || []).map(l => ({ todoId: l.todoId, kmRate: l.kmRate, kmAmount: l.kmAmount, workAmount: l.workAmount, totalAmount: l.totalAmount })) }));
    const oldPayrollMoney = moneySnapshot(db);
    normalizeDb(db);
    assert.deepEqual(moneySnapshot(db), oldPayrollMoney, 'Upgrade repriced a historical production payroll');
    check('upgrade.production_clone_payroll_amounts_and_rates_unchanged');
    await store.save(db);
    const after = await digest();
    for (const table of tables.filter(table => !["indus_meta", "indus_sessions", "indus_attachments"].includes(table))) {
      assert.equal(after[table].count, before[table].count, `Upgrade changed ${table} count`);
    }
    const beforeNoop = await fingerprints();
    const normalizedAgain = await store.load();
    normalizeDb(normalizedAgain);
    await store.save(normalizedAgain);
    const afterNoop = await fingerprints();
    for (const table of tables.filter(table => !["indus_meta", "indus_sessions"].includes(table))) assert.deepEqual(afterNoop[table], beforeNoop[table], `Normalization is not idempotent for ${table}`);
    check("upgrade.production_clone_preserves_business_counts_and_is_idempotent");
    const productionView = await readReadableSnapshot(pool);
    const productionCsv = renderReadableCsv(productionView, { backupId: "qa-production-clone", createdAt: new Date().toISOString() });
    assert.equal(productionCsv[0].rows, productionView.tasks.length + productionView.entries.length);
    const hourTaskIds = new Set(productionView.tasks.filter(t => ["execution", "meal", "drive", "purchase"].includes(t.status)).map(t => t.id));
    assert.equal(productionCsv[1].rows, productionView.assignments.filter(a => hourTaskIds.has(a.taskId)).length);
    check("upgrade.readable_csv_covers_all_production_clone_events_and_hour_assignments", { rows: productionCsv.map(f => ({ name: f.name, rows: f.rows })) });
    const absenceProbe = { id: "qa-rollback-absence", workerId: "ibro", date: "2026-10-12", endDate: "2026-10-13", reason: "vacation", viewerIds: ["ibro", "bojan"] };
    const probeDb = await store.load();
    probeDb.absences = [...(probeDb.absences || []), absenceProbe];
    probeDb.users.ibro.billing.workerOwnVehicleKmRate = 0.49;
    await store.save(probeDb);
    // This mode already requires a private QA database. Exercise the deployed
    // version against the upgraded clone, never against production itself.
    const previousServer = await fs.realpath("/opt/indus-ure/current/outputs/server.js");
    assert.match(previousServer, /^\/opt\/indus-ure\/releases\/[a-f0-9]{7,40}\/outputs\/server\.js$/);
    const previous = require(previousServer);
    const { PostgresStore: PreviousStore } = require(path.join(path.dirname(previousServer), "postgres-store.js"));
    const previousStore = new PreviousStore(pool, media);
    const rollbackBefore = await digest();
    const rollbackDb = await previousStore.load();
    previous.normalizeDb(rollbackDb);
    await previousStore.save(rollbackDb);
    const rollbackAfter = await digest();
    for (const table of tables.filter(table => !["indus_meta", "indus_sessions"].includes(table))) {
      assert.deepEqual(rollbackAfter[table], rollbackBefore[table], `Code rollback changed ${table}`);
    }
    const forward = await store.load();
    // Storage rows and the compatibility view are not the same shape (for
    // example todo defaults are synthesized). Compare both normalized views,
    // then verify that writing through either version preserves business rows.
    const previousView = JSON.parse(JSON.stringify(forward));
    previous.normalizeDb(previousView);
    normalizeDb(forward);
    assert.deepEqual(forward.absences.find(item => item.id === absenceProbe.id), absenceProbe, "Code rollback lost absence data");
    assert.equal(forward.users.ibro.billing.workerOwnVehicleKmRate, 0.49, "Code rollback lost personal mileage rate");
    const forwardView = JSON.parse(JSON.stringify(forward));
    const differentKeys = [...new Set([...Object.keys(previousView), ...Object.keys(forwardView)])]
      .filter(key => !isDeepStrictEqual(previousView[key], forwardView[key]));
    assert.deepEqual(differentKeys, [], "Old and new code disagree on normalized data");
    await store.save(forward);
    const forwardAfter = await digest();
    for (const table of tables.filter(table => !["indus_meta", "indus_sessions"].includes(table))) {
      assert.deepEqual(forwardAfter[table], rollbackBefore[table], `Forward reload changed ${table}`);
    }
    check("rollback.previous_code_reads_writes_and_forward_reload", { previousRelease: path.basename(path.dirname(path.dirname(previousServer))) });
    await fs.writeFile(reportPath, JSON.stringify({ checks, before, after, passed: true }, null, 2));
    return;
  }
  assert.equal(mode, "--fresh");
  await store.ensure({ users: {}, sessions: {}, settings: {}, todos: [] }, normalizeDb);
  await other.ensure({});
  let db = await store.load();
  const clientId = crypto.randomUUID();
  db.clients.push({ clientId, id: clientId, name: "Izolirana QA stranka", alias: "QA", source: "ad-hoc", hiddenFromNewTasks: true });
  const ids = Array.from({ length: 500 }, () => crypto.randomUUID());
  for (const [index, id] of ids.entries()) db.todos.push({ id, assignmentGroupId: id, title: `QA ${index}`, status: "open", clientId, client: "Izolirana QA stranka", syncUser: index === 1 ? "ibro" : "bojan", createdBy: "bojan", billingWorkerKm: 19, photos: [] });
  const sharedBojanId = crypto.randomUUID();
  db.todos.push({ ...db.todos[1], id: sharedBojanId, syncUser: "bojan" });
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64");
  const attachmentId = crypto.createHash("sha256").update(bytes).digest("hex");
  const sourceBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const sourceId = crypto.createHash("sha256").update(sourceBytes).digest("hex");
  db.attachments[attachmentId] = { id: attachmentId, data: `data:image/png;base64,${bytes.toString("base64")}`, name: "qa.png", mimeType: "image/png" };
  db.todos[0].photos = [{ attachmentId, name: "qa.png" }];
  normalizeDb(db);
  db.users.ibro.avatarInitial = "ž";
  db.users.ibro.avatarColor = "#ffd000";
  db.users.ibro.billing.workerOwnVehicleKmRate = 0.49;
  db.users.ibro.billing.commuteKmRate = 0.22;
  db.users.ibro.timeEntryPermissionsConfigured = true;
  db.users.ibro.timeEntryForIds = ["ibro"];
  const lanCredential = await require("../outputs/lan-auth").hash("postgres-qa-personal-password");
  db.users.ibro.lanPasswordHash = lanCredential;
  const bossToken = createSession(db, "bojan");
  const workerToken = createSession(db, "ibro");
  const headers = token => ({ Cookie: `indus-ure-session=${token}`, "X-CSRF-Token": db.sessions[sessionTokenHash(token)].csrfToken, "Content-Type": "application/json" });
  const boss = headers(bossToken), worker = headers(workerToken);
  await store.save(db);
  {
    // Fresh, synthetic QA database only. The first pass must not block behind
    // a row owner, delete an active session or advance the business revision.
    const revision = async () => (await pool.query("select data from indus_meta where key = 'storage_revision'")).rows[0].data;
    const before = await revision();
    const locked = sessionTokenHash(crypto.randomUUID());
    await pool.query("insert into indus_sessions(token_hash,user_id,expires_at,data) values ($1,'ibro',now() - interval '1 day','{}')", [locked]);
    await pool.query(`insert into indus_sessions(token_hash,user_id,expires_at,data)
      select lpad(i::text,64,'0'), 'ibro', now(), '{}'::jsonb from generate_series(1,1001) i`);
    const recent = crypto.randomUUID();
    await pool.query(`insert into indus_access_attempts(id,email,created_at)
      values ($1,'qa@example.test',now()), ($2,'qa@example.test',now() - interval '181 days')`, [recent, crypto.randomUUID()]);
    const holder = await secondPool.connect(), reaper = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select token_hash from indus_sessions where token_hash=$1 for update", [locked]);
      await reaper.query("begin");
      await reaper.query("set local lock_timeout = '2s'");
      assert.deepEqual(await prunePostgresAuth(reaper), { sessions: 1000, attempts: 1 });
      assert.deepEqual(await prunePostgresAuth(reaper), { sessions: 1, attempts: 0 });
      await reaper.query("commit");
    } catch (error) {
      await reaper.query("rollback");
      throw error;
    } finally {
      await holder.query("rollback");
      holder.release();
      reaper.release();
    }
    assert.deepEqual(await prunePostgresAuth(pool), { sessions: 1, attempts: 0 });
    assert.deepEqual(await prunePostgresAuth(pool), { sessions: 0, attempts: 0 });
    assert.equal((await pool.query("delete from indus_access_attempts where id=$1", [recent])).rowCount, 1);
    assert.deepEqual(Object.keys((await store.load()).sessions).sort(), [sessionTokenHash(bossToken), sessionTokenHash(workerToken)].sort());
    assert.deepEqual(await revision(), before);
    check("auth.expired_only_bounded_skip_locked_without_business_revision");
  }
  db = await store.load();
  assert.equal(db.clients.find(item => item.clientId === clientId).hiddenFromNewTasks, true);
  check("relational.roundtrip_hidden_client");
  assert.equal(db.todos.find(item => item.id === ids[0]).billingWorkerKm, 19);
  check("relational.roundtrip_worker_km");
  const directoryWorker = (await store.publicUserDirectory()).find(item => item.id === "ibro");
  const sessionWorker = (await store.sessionWithRevision(sessionTokenHash(workerToken))).user;
  for (const profile of [db.users.ibro, directoryWorker, sessionWorker]) {
    assert.equal(profile.avatarInitial, "ž");
    assert.equal(profile.avatarColor, "#ffd000");
  }
  check("workers.avatar_persists_in_snapshot_directory_and_lightweight_session");
  assert.equal(sessionWorker.timeEntryPermissionsConfigured, true);
  assert.deepEqual(sessionWorker.timeEntryForIds, ["ibro"]);
  assert.equal(db.users.ibro.timeEntryPermissionsConfigured, true);
  check("workers.time_entry_permissions_persist_in_snapshot_and_lightweight_session");
  assert.equal(db.users.ibro.billing.workerOwnVehicleKmRate, 0.49);
  const quickWorker = (await store.quickCreateSeed(db.users.bojan)).workers.find(item => item.id === "ibro");
  assert.equal(quickWorker.workerOwnVehicleKmRate, 0.49);
  assert.equal(db.users.ibro.billing.commuteKmRate, 0.22);
  assert.equal(quickWorker.commuteKmRate, 0.22);
  check("workers.personal_mileage_persists_and_is_in_quick_create_seed");
  assert.equal(db.users.ibro.lanPasswordHash, lanCredential);
  assert.equal(directoryWorker.lanPasswordHash, undefined);
  assert.equal(sessionWorker.lanPasswordHash, undefined);
  assert.ok(!JSON.stringify(sanitize(db)).includes(lanCredential));
  check("auth.personal_lan_credential_persists_privately_and_is_excluded_from_recovery");

  db.absences = [{ id: crypto.randomUUID(), workerId: "bojan", reason: "illness", date: "2026-10-12", endDate: "2026-10-14", viewerIds: ["bojan"], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }];
  await store.save(db);
  db = await store.load();
  assert.equal(db.absences[0].reason, "illness");
  const privateSeed = await store.initialBootstrapSeed(db.users.ibro);
  const display = await store.load({ forDisplayOnly: true });
  assert.ok([...display.todos, ...privateSeed.todos].every(todo => !("history" in todo) && !("revisionHistory" in todo)));
  await assert.rejects(() => store.save(display), { code: "STALE_SNAPSHOT" });
  check("bootstrap.no_history_and_no_write_from_display_snapshot");
  assert.deepEqual(privateSeed.todos.map(todo => todo.syncUser).sort(), ["bojan", "ibro"]);
  assert.ok(privateSeed.todos.every(todo => todo.assignmentGroupId === ids[1]));
  check("bootstrap.internal_seed_has_whole_visible_group_but_no_unrelated_tasks");
  const { visible: visibleAbsences } = require("../outputs/absence-model");
  assert.deepEqual(visibleAbsences(privateSeed, db.users.ibro), []);
  assert.equal(visibleAbsences(await store.initialBootstrapSeed(db.users.bojan), db.users.bojan).length, 1);
  check("absences.postgres_roundtrip_and_initial_bootstrap_privacy");

  const before = await fingerprints();
  db.todos.find(item => item.id === ids[0]).title = "Targeted change";
  const saveStart = performance.now();
  await store.save(db);
  const saveMs = performance.now() - saveStart;
  const after = await fingerprints();
  for (const table of tables.filter(table => !["indus_meta", "indus_tasks"].includes(table))) assert.deepEqual(after[table], before[table], `Unexpected row churn in ${table}`);
  const changed = Object.keys(after.indus_tasks).filter(id => after.indus_tasks[id] !== before.indus_tasks[id]);
  assert.deepEqual(changed, [ids[0]]);
  check("writes.one_changed_task_of_500", { changedTasks: changed.length, saveMs: Math.round(saveMs) });

  let a = await store.load(), b = await other.load();
  a.todos.find(item => item.id === ids[0]).title = "Concurrent winner";
  b.todos.find(item => item.id === ids[1]).title = "Stale loser";
  b.payrolls.push({ id: "must-not-exist", workerId: "ibro" });
  b.attachments["f".repeat(64)] = { data: "data:image/png;base64,AQID" };
  await store.save(a);
  const revisionBefore = (await digest()).indus_meta;
  await assert.rejects(other.save(b), { code: "STALE_SNAPSHOT" });
  assert.deepEqual((await digest()).indus_meta, revisionBefore);
  assert.equal((await pool.query("select 1 from indus_payrolls where id = 'must-not-exist'")).rowCount, 0);
  await assert.rejects(fs.stat(path.join(media, "objects", "f".repeat(64) + ".png")), { code: "ENOENT" });
  b = await other.load();
  b.todos.find(item => item.id === ids[1]).title = "Fresh retry";
  await other.save(b);
  assert.equal((await store.load()).todos.find(item => item.id === ids[0]).title, "Concurrent winner");
  check("concurrency.stale_snapshot_has_no_partial_rows_or_media_and_fresh_retry_preserves_winner");

  a = await store.load(); b = await other.load();
  a.settings.race = "a"; b.settings.race = "b";
  const race = await Promise.allSettled([store.save(a), other.save(b)]);
  assert.equal(race.filter(item => item.status === "fulfilled").length, 1);
  assert.equal(race.find(item => item.status === "rejected").reason.code, "STALE_SNAPSHOT");
  check("concurrency.two_connections_have_one_CAS_winner");

  const writer = await other.load();
  const oldTitle = writer.todos.find(item => item.id === ids[0]).title;
  const oldName = writer.users.ibro.name;
  writer.todos.find(item => item.id === ids[0]).title = "New consistent task";
  writer.users.ibro.name = "New consistent user";
  let injected = false;
  const injectedPool = { connect: async () => {
    const connection = await pool.connect();
    return { release: () => connection.release(), query: async (...args) => {
      const result = await connection.query(...args);
      if (!injected && args[0] === "select id, data from indus_users") { injected = true; await other.save(writer); }
      return result;
    } };
  } };
  const consistent = await new PostgresStore(injectedPool, media).load();
  assert.equal(consistent.users.ibro.name, oldName);
  assert.equal(consistent.todos.find(item => item.id === ids[0]).title, oldTitle);
  check("reads.repeatable_snapshot_never_mixes_parallel_commit");

  const seed = await store.attachmentAccessSeed(attachmentId);
  assert.equal(seed.todos.length, 1);
  assert.equal(attachmentVisibleToUser(seed, { id: "ibro", role: "worker" }, attachmentId), false);
  assert.equal(attachmentVisibleToUser(seed, { id: "bojan", role: "boss" }, attachmentId), true);
  check("attachments.targeted_access_preserves_permissions");

  const calendarStore = createCalendarSyncStore({ databaseUrl: url.href });
  const competingCalendarStore = createCalendarSyncStore({ databaseUrl: url.href });
  try {
    const business = await store.load();
    await calendarStore.locked(async io => { await io.save({ marker: "operational-only", tokens: { refresh_token: "synthetic-qa-secret" } }); });
    business.settings.calendarConcurrency = "business-winner";
    await store.save(business);
    assert.equal((await calendarStore.load()).marker, "operational-only");
    assert.equal((await store.load()).settings.calendarConcurrency, "business-winner");
    assert.equal(Object.hasOwn(await store.load(), CALENDAR_STATE_KEY), false);
    check("calendar.operational_state_does_not_conflict_with_or_leak_into_business_snapshot");
    let release, signal;
    const entered = new Promise(resolve => { signal = resolve; });
    const held = calendarStore.locked(async () => { signal(); await new Promise(resolve => { release = resolve; }); });
    await entered;
    try {
      let enteredTwice = false;
      await competingCalendarStore.locked(async () => { enteredTwice = true; });
      assert.equal(enteredTwice, false);
      assert.equal((await calendarStore.load()).marker, "operational-only", "status does not wait for remote Google work");
    } finally { release(); await held; }
    check("calendar.advisory_lock_excludes_second_worker_but_not_status_reads");
  } finally {
    await Promise.all([calendarStore.close(), competingCalendarStore.close()]);
    await pool.query("delete from indus_meta where key = $1", [CALENDAR_STATE_KEY]);
  }

  const port = 26000 + Math.floor(Math.random() * 2000);
  let output = "";
  const child = spawn(process.execPath, ["--require", "./scripts/pg-qa-instrumentation.js", "outputs/server.js"], {
    cwd: path.join(__dirname, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DISABLE_OPERATIONAL_MONITOR: "true", NODE_ENV: "test", INDUS_URE_TEST_MODE: "false" }
  });
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const fullLoads = () => (output.match(/PG_QA_FULL_LOAD/g) || []).length;
  const request = (pathname, options = {}) => fetch(`http://127.0.0.1:${port}${pathname}`, { ...options, headers: options.headers || boss });
  try {
    await until(async () => { try { return (await request("/api/health")).ok; } catch { return false; } }, "QA HTTP startup");
    const beforeGet = await digest();
    const bootstrap = await request("/api/bootstrap");
    assert.equal(bootstrap.status, 200);
    await bootstrap.arrayBuffer();
    assert.deepEqual(await digest(), beforeGet);
    check("http.GET_bootstrap_does_not_write_normalization");
    for (const route of ["/api/bootstrap", "/api/bootstrap?initial=1", "/api/absences"]) {
      const privateRead = await request(route, { headers: worker });
      assert.equal(privateRead.status, 200);
      const body = await privateRead.json();
      assert.deepEqual(body.absences, []);
      if (route.startsWith("/api/bootstrap")) {
        assert.equal(body.todos.length, 1, "Other workers' assignment rows must remain private");
        assert.equal(body.todos[0].id, ids[1]);
        assert.deepEqual(body.todos[0].assigneeIds.sort(), ["bojan", "ibro"]);
      }
    }
    check("http.full_and_initial_bootstrap_keep_complete_assignees_without_private_rows");
    {
      const created = await request("/api/task-groups", { method: "POST", body: JSON.stringify({ title: "QA organizational group", date: "2026-11-21", endDate: "2026-11-23" }) });
      assert.equal(created.status, 201);
      const groupId = (await created.json()).id;
      const url = "/api/task-groups/" + groupId;
      assert.equal((await request(url, { headers: worker })).status, 404);
      const duplicateName = await request("/api/task-groups", { method: "POST", headers: worker,
        body: JSON.stringify({ title: " QA   ORGANIZATIONAL group " }) });
      assert.equal(duplicateName.status, 409);
      const move = { sourceId: ids[1], targetGroupId: groupId, fromGroupId: "" };
      const moved = await request("/api/todos/reorder", { method: "POST", body: JSON.stringify(move) });
      assert.equal(moved.status, 200, await moved.text());
      assert.equal((await request("/api/todos/reorder", { method: "POST", body: JSON.stringify(move) })).status, 409);
      const read = (await (await request("/api/bootstrap?initial=1", { headers: worker })).json()).taskGroups;
      const shared = (await store.load()).todos.find(todo => todo.id === ids[1]);
      assert.deepEqual(read.find(group => group.id === groupId).eventIds, [shared.assignmentGroupId || shared.id]);
      assert.deepEqual(read.find(group => group.id === groupId).dateFollowerIds, [shared.assignmentGroupId || shared.id]);
      const revision = read.find(group => group.id === groupId).revision;
      const edited = await request(url, { method: "PUT", headers: worker, body: JSON.stringify({ title: "Edited by member", revision, date: "2026-11-26" }) });
      assert.equal(edited.status, 200);
      const persisted = await other.load();
      assert.equal(persisted.taskGroups.find(group => group.id === groupId).title, "Edited by member");
      assert.equal(persisted.taskGroupMembers.find(member => member.groupId === groupId).id, shared.assignmentGroupId || shared.id);
      assert.equal(persisted.todos.find(todo => todo.id === shared.id).date, "2026-11-26");
      const beforeHistory = fullLoads();
      const activity = await request("/api/todos/" + shared.id + "/history");
      assert.equal(activity.status, 200);
      const page = await activity.json();
      assert.ok(page.revisionHistory.length > 0 && page.history.length <= 20);
      assert.equal((await request("/api/todos/" + shared.id + "/history", { headers: worker })).status, 403);
      assert.equal(fullLoads(), beforeHistory);
      check("http.task_history_for_boss_only_without_whole_database");
      assert.equal(require("../outputs/task-groups").calendarTodos(persisted).find(todo => todo.id === shared.id).date, "2026-11-26");
      check("http.org_groups_persist_with_private_initial_projection_and_stale_move_guard");
      const createAndMove = { sourceId: ids[1], fromGroupId: groupId, newGroupTitle: "QA group from drop", newGroupOwnerId: "ibro", placement: "after" };
      assert.equal((await request("/api/todos/reorder", { method: "POST", headers: worker, body: JSON.stringify({
        ...createAndMove, newGroupOwnerId: "bojan"
      }) })).status, 403);
      assert.equal((await request("/api/todos/reorder", { method: "POST", body: JSON.stringify({
        ...createAndMove, newGroupTitle: "edited  BY member"
      }) })).status, 409);
      assert.equal((await other.load()).taskGroupMembers.find(member => member.id === (shared.assignmentGroupId || shared.id)).groupId, groupId);
      check("http.duplicate_group_names_rejected_across_owners_without_moving_members");
      const dropped = await request("/api/todos/reorder", { method: "POST", body: JSON.stringify(createAndMove) });
      assert.equal(dropped.status, 200, await dropped.text());
      assert.equal((await request("/api/todos/reorder", { method: "POST", body: JSON.stringify({
        ...createAndMove, newGroupTitle: "QA must not be persisted"
      }) })).status, 409);
      const afterDrop = await other.load();
      const destination = afterDrop.taskGroups.find(group => group.title === createAndMove.newGroupTitle);
      assert.ok(destination);
      assert.equal(destination.ownerId, "ibro");
      assert.equal(afterDrop.taskGroups.some(group => group.title === "QA must not be persisted"), false);
      assert.deepEqual(afterDrop.taskGroupMembers.filter(member => member.id === (shared.assignmentGroupId || shared.id))
        .map(member => member.groupId), [destination.id]);
      const afterTodo = afterDrop.todos.find(todo => todo.id === shared.id);
      assert.deepEqual([afterTodo.date, afterTodo.endDate], ["2026-11-26", "2026-11-26"]);
      for (const key of ["start", "end", "syncUser"]) assert.equal(afterTodo[key], shared[key]);
      check("http.group_from_drop_is_atomic_and_keeps_existing_event_schedule");
      const membershipRequest = { title: "QA created directly in a group", status: "open", targetTaskGroupId: destination.id,
        assigneeIds: ["bojan", "ibro"], clientMutationId: crypto.randomUUID() };
      const createGrouped = data => request("/api/todos", { method: "POST", body: JSON.stringify(data) });
      assert.equal((await createGrouped({ ...membershipRequest, targetTaskGroupId: crypto.randomUUID() })).status, 404);
      assert.equal((await createGrouped(membershipRequest)).status, 200);
      const retryGrouped = await createGrouped(membershipRequest);
      assert.equal(retryGrouped.status, 200);
      assert.equal((await retryGrouped.json()).idempotent, true);
      const groupedSnapshot = await other.load();
      const assignments = groupedSnapshot.todos.filter(todo => todo.title === membershipRequest.title);
      assert.equal(assignments.length, 2);
      assert.equal(assignments[0].assignmentGroupId, assignments[1].assignmentGroupId);
      assert.deepEqual(groupedSnapshot.taskGroupMembers.filter(member => member.id === assignments[0].assignmentGroupId)
        .map(member => member.groupId), [destination.id]);
      check("http.create_assignments_and_group_membership_are_atomic_and_idempotent");
    }
    {
      const snap = await store.load();
      const token = crypto.randomBytes(32).toString("base64url"), expired = crypto.randomUUID();
      const delegated = snap.todos.find(t => t.id === ids[2]);
      delegated.createdBy = "ibro"; // Sole assignee is Bojan; requester selects the original creator.
      const reqSeed = {id:crypto.randomUUID(),tokenHash:sessionTokenHash(token),recipientUserIds:["ibro"],recipientEmails:["ibro@example.test"],
        requestedBy:"bojan",comment:"Only for recipient",expiresAt:Date.now()+3600000};
      delegated.completionRequests = [reqSeed,{...reqSeed,id:crypto.randomUUID(),tokenHash:sessionTokenHash(expired),expiresAt:Date.now()-1000}];
      await store.save(snap);
      const plain = await request(`/api/todos/${sharedBojanId}?shared=1`, {headers:worker});
      assert.equal(plain.status,200); assert.equal((await plain.json()).todo.id,ids[1]);
      assert.equal((await request(`/api/todos/${ids[0]}?shared=1`,{headers:worker})).status,404);
      assert.equal((await request(`/api/todos/${ids[2]}?shared=1`,{headers:worker})).status,200);
      const link = `/api/todos/${ids[2]}/completion-request?token=`;
      const result = await request(link+token,{headers:worker});
      assert.equal(result.status,200); const resolved = await result.json();
      assert.equal(resolved.todo.id,delegated.id); assert.equal(resolved.request.comment,reqSeed.comment);
      assert.equal(resolved.todo.history,undefined); assert.equal(resolved.todo.completionRequests,undefined);
      assert.equal((await request(link+expired,{headers:worker})).status,403);
      assert.equal((await request(link+crypto.randomUUID(),{headers:worker})).status,403);
      assert.equal((await request(link+token,{headers:{}})).status,401);
      const cleanup = await store.load(), restored = cleanup.todos.find(t=>t.id===delegated.id);
      restored.createdBy="bojan"; delete restored.completionRequests; await store.save(cleanup);
      check("http.shared_links_author_assignee_outsider_and_active_stored_completion_token");
    }
    for (const route of ["/api/me", "/api/bootstrap?initial=1", "/api/bootstrap"]) {
      const profile = await (await request(route, { headers: worker })).json();
      assert.equal(profile.user.timeEntryPermissionsConfigured, true, route);
      assert.deepEqual(profile.user.timeEntryForIds, ["ibro"], route);
    }
    check("http.time_entry_permissions_match_in_lightweight_and_full_profiles");
    for (const route of ["/api/workers/billing", "/api/quick-create?mode=hours"]) {
      const result = await (await request(route)).json();
      const profile = result.workers.find(item => item.id === "ibro");
      assert.equal(profile.commuteKmRate, 0.22, route);
      assert.equal(profile.workerOwnVehicleKmRate, 0.49, route);
    }
    {
      const original = (await (await request('/api/workers')).json()).workers;
      const make = (w,name) => ({id:w.id,base:w,changes:{...w,name}});
      const batch = {workers:[make(original[0],'Must roll back'),make(original[1],'')]};
      assert.equal((await request('/api/workers',{method:'PUT',headers:worker,body:JSON.stringify(batch)})).status,403);
      assert.equal((await request('/api/workers',{method:'PUT',body:JSON.stringify(batch)})).status,400);
      assert.deepEqual((await (await request('/api/workers')).json()).workers,original);
      check("http.worker_batch_rejects_nonboss_and_rolls_back_every_profile_on_validation_error");
    }
    const billingWorker = (await (await request('/api/workers')).json()).workers.find(w => w.id === 'ibro');
    const billingSave = await request('/api/workers/ibro', { method: 'PUT', body: JSON.stringify({ ...billingWorker, billing: { ...billingWorker.billing, commuteKmOneWay: 7 } }) });
    assert.equal(billingSave.status, 200, await billingSave.text());
    const travelTodo = { title: 'PG two travel rates', status: 'execution', clientId, client: 'Izolirana QA stranka', date: '2026-01-02', start: '08:00', end: '09:00', assigneeIds: ['ibro'], billingHourlyRate: 25, billingKm: 3, commuteEligible: true };
    const travelWrite = await request('/api/todos', { method: 'POST', body: JSON.stringify(travelTodo) });
    assert.equal(travelWrite.status, 200, await travelWrite.text());
    const payrollResponse = await request('/api/payrolls', { method: 'POST', body: JSON.stringify({ workerId: 'ibro', from: travelTodo.date, to: travelTodo.date }) });
    assert.equal(payrollResponse.status, 200);
    const travelPayroll = (await payrollResponse.json()).payroll;
    assert.equal(travelPayroll.lines[0].commuteKmAmount, 3.08);
    assert.equal(travelPayroll.lines[0].workerKmAmount, 1.47);
    assert.equal(travelPayroll.totalAmount, 29.55);
    const persistedPayroll = (await store.load()).payrolls.find(p => p.id === travelPayroll.id);
    assert.equal(persistedPayroll.lines[0].commuteKmRate, 0.22);
    assert.equal(persistedPayroll.lines[0].kmAmount, 4.55);
    check('http.postgres_independent_travel_rates_roundtrip_and_payroll');
    {
      const before = await store.load();
      const lockedTodo = before.todos.find(t => t.title === travelTodo.title);
      const detail = await (await request('/api/todos/' + lockedTodo.id)).json();
      assert.equal(detail.todo.settlementEdit.workerLocked, true);
      assert.equal(detail.todo.settlementEdit.clientLocked, false);
      const update = (t, changes, headers = boss) => request('/api/todos/' + t.id + '/settlement-fields',
        { method: 'POST', headers, body: JSON.stringify({ baseUpdatedAt: t.updatedAt, changes }) });
      assert.equal((await update(lockedTodo, { clientKm: 42, clientBillableMinutes: 120 })).status, 200);
      assert.deepEqual((await store.load()).payrolls, before.payrolls);
      assert.equal((await update(lockedTodo, { billingKm: 9 })).status, 403);
      const freshLocked = (await store.load()).todos.find(t => t.id === lockedTodo.id);
      assert.equal((await request('/api/todos/' + lockedTodo.id, { method: 'PUT', body: JSON.stringify({ ...freshLocked, billingKm: 9 }) })).status, 403);
      assert.equal((await request('/api/todos/' + lockedTodo.id, { method: 'DELETE', body: JSON.stringify({}) })).status, 403);
      assert.deepEqual((await store.load()).payrolls, before.payrolls);
      check('http.pg_worker_lock_allows_client_fields_and_preserves_entire_payroll_snapshot');

      assert.equal((await request('/api/todos', { method:'POST', body:JSON.stringify({...travelTodo,
        title:'PG client locked only', date:'2026-01-03'}) })).status, 200);
      let editable = (await store.load()).todos.find(t => t.title === 'PG client locked only');
      assert.equal((await request('/api/client-bills', { method:'POST',
        body:JSON.stringify({clientId, eventIds:[editable.assignmentGroupId]}) })).status, 201);
      const confirmed = await store.load();
      editable = confirmed.todos.find(t => t.id === editable.id);
      const clientDetail = await (await request('/api/todos/' + editable.id)).json();
      assert.equal(clientDetail.todo.settlementEdit.clientLocked, true);
      assert.equal(clientDetail.todo.settlementEdit.workerLocked, false);
      assert.equal((await update(editable, {billingKm:0,billingHourlyRate:17.5,workFromHome:true})).status, 200);
      const changed = await store.load();
      assert.deepEqual(changed.clientBills, confirmed.clientBills);
      assert.deepEqual(changed.payrolls, confirmed.payrolls);
      assert.deepEqual(changed.settlementCorrections, confirmed.settlementCorrections);
      let current = changed.todos.find(t => t.id === editable.id);
      assert.equal(current.billingKm,0);
      assert.equal((await update(current,{billingKm:1,clientKm:1})).status,403);
      assert.equal((await update(current,{billingKm:1},worker)).status,403);
      assert.equal((await update({...current,updatedAt:'stale'},{billingKm:1})).status,409);
      assert.deepEqual((await store.load()).todos.find(t=>t.id===current.id),current);
      const journal=await (await request('/api/undo-journal')).json();
      assert.equal((await request('/api/undo-journal/'+journal.actions.find(a=>a.canUndo).id,
        {method:'POST',body:JSON.stringify({confirm:true})})).status,200);
      assert.equal((await store.load()).todos.find(t=>t.id===editable.id).billingKm,3);
      assert.deepEqual((await store.load()).clientBills,confirmed.clientBills);
      check('http.pg_client_lock_scoped_worker_edit_undo_and_rejected_mutations_preserve_confirmed_snapshots');
    }
    const privateId = (await store.load()).absences[0].id;
    assert.equal((await request(`/api/absences/${privateId}`, { headers: worker })).status, 404);
    check("http.absence_privacy_in_full_initial_and_detail_routes");
    const loadCount = fullLoads();
    let response = await request(`/api/attachments/${attachmentId}`);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    response = await request(`/api/attachments/${attachmentId}`, { headers: worker });
    assert.equal(response.status, 404);
    await response.arrayBuffer();
    assert.equal(fullLoads(), loadCount);
    check("http.attachment_zero_full_snapshots_and_unauthorized_404");

    const edited = await request("/api/todos", { method: "POST", body: JSON.stringify({
      title: "PG edited image", status: "open", assigneeIds: ["bojan"],
      photos: [{ id: crypto.randomUUID(), attachmentId, imageEdit: {
        version: 1, source: { data: "data:image/png;base64," + sourceBytes.toString("base64") },
        width: 1, height: 1, turn: 1, crop: { x: 0, y: 0, w: 1, h: 1 }, items: []
      } }]
    }) });
    assert.equal(edited.status, 200, await edited.clone().text());
    const task = (await edited.json()).todos.find(todo => todo.title === "PG edited image");
    const details = (await (await request("/api/todos/" + task.id)).json()).todo;
    assert.deepEqual(details.photos[0].imageEdit.source, { attachmentId: sourceId });
    assert.equal(details.photos[0].attachmentId, attachmentId);
    const imageLoads = fullLoads();
    assert.deepEqual(Buffer.from(await (await request("/api/attachments/" + sourceId)).arrayBuffer()), sourceBytes);
    assert.equal((await request("/api/attachments/" + sourceId, { headers: worker })).status, 404);
    assert.equal(fullLoads(), imageLoads);
    check("http.editable_original_private_and_focused_postgres");

    const managedWorker = (await (await request("/api/workers")).json()).workers.find(item => item.id === "ibro");
    const grant = await request("/api/workers/ibro", { method: "PUT", body: JSON.stringify({ ...managedWorker, timeEntryForIds: ["ibro", "bojan"] }) });
    assert.equal(grant.status, 200, await grant.text());
    const grantedProfile = await (await request("/api/me", { headers: worker })).json();
    assert.deepEqual(grantedProfile.user.timeEntryForIds, ["ibro", "bojan"]);
    const delegated = { title: "PG delegated hours", status: "execution", clientId, client: "Izolirana QA stranka", date: "2032-04-17", start: "08:00", end: "09:00", assigneeIds: ["bojan"] };
    const allowedWrite = await request("/api/todos", { method: "POST", headers: worker, body: JSON.stringify(delegated) });
    assert.equal(allowedWrite.status, 200, await allowedWrite.text());
    const savedDelegated = (await store.load()).todos.find(item => item.title === delegated.title);
    assert.equal(savedDelegated.syncUser, "bojan");
    assert.equal(savedDelegated.createdBy, "ibro");
    const revoke = await request("/api/workers/ibro", { method: "PUT", body: JSON.stringify({ ...managedWorker, timeEntryForIds: ["ibro"] }) });
    assert.equal(revoke.status, 200, await revoke.text());
    const rejectedWrite = await request("/api/todos", { method: "POST", headers: worker, body: JSON.stringify({ ...delegated, date: "2032-04-18" }) });
    assert.equal(rejectedWrite.status, 403, await rejectedWrite.text());
    const rejectedEdit = await request(`/api/todos/${savedDelegated.id}`, { method: "PUT", headers: worker, body: JSON.stringify({ ...savedDelegated, assigneeIds: ["bojan"] }) });
    assert.equal(rejectedEdit.status, 403, await rejectedEdit.text());
    check("http.postgres_hour_permission_grant_and_revocation_apply_to_existing_session");

    const pdfBytes = Buffer.alloc(2 * 1048576, 32); pdfBytes.write("%PDF-1.4\\n");
    const pdfUpload = await request("/api/todos/pdf", { method: "POST", headers: { ...boss, "Content-Type": "application/pdf", "X-Indus-File-Name": "pg-qa.pdf" }, body: pdfBytes });
    assert.equal(pdfUpload.status, 201, await pdfUpload.clone().text());
    const { photo: pdfPhoto } = await pdfUpload.json();
    const pdfDownload = await request(pdfPhoto.url);
    assert.equal(pdfDownload.status, 200);
    assert.deepEqual(Buffer.from(await pdfDownload.arrayBuffer()), pdfBytes);
    assert.equal((await request(pdfPhoto.url, { headers: worker })).status, 404);
    const pdfStore = await store.load();
    assert.equal(pdfStore.attachments[pdfPhoto.attachmentId].mimeType, "application/pdf");
    assert.equal(pdfStore.attachments[pdfPhoto.attachmentId].data || "", "");
    check("http.streamed_pdf_persists_private_metadata_and_downloads_exact_bytes");

    const createBody = name => ({ title: name, clientId, client: "Izolirana QA stranka", status: "open", syncUser: "ibro", assigneeIds: ["ibro"], clientMutationId: crypto.randomUUID() });
    const two = await Promise.all([request("/api/todos", { method: "POST", body: JSON.stringify(createBody("HTTP boss")) }), request("/api/todos", { method: "POST", headers: worker, body: JSON.stringify(createBody("HTTP worker")) })]);
    for (const response of two) assert.equal(response.status, 200, await response.text());
    const persisted = await store.load();
    assert.equal(persisted.todos.filter(todo => ["HTTP boss", "HTTP worker"].includes(todo.title)).length, 2);
    check("http.two_parallel_sessions_keep_both_changes");

    const beforeClientValidation = await store.load();
    for (const headers of [boss, worker]) {
      for (const status of ["execution", "drive", "purchase"]) {
        const invalidHours = { ...createBody("Missing client must not save"), status, client: " ", clientId: "", date: "2032-03-15", endDate: "2032-03-15", start: "08:00", end: "09:00" };
        const rejected = await request("/api/todos", { method: "POST", headers, body: JSON.stringify(invalidHours) });
        assert.equal(rejected.status, 400, await rejected.text());
      }
      const planned = beforeClientValidation.todos.find(todo => todo.title === "HTTP worker");
      const rejectedEdit = await request(`/api/todos/${planned.id}`, { method: "PUT", headers, body: JSON.stringify({ ...planned, status: "execution", client: "", clientId: "", date: "2032-03-15", endDate: "2032-03-15", start: "08:00", end: "09:00" }) });
      assert.equal(rejectedEdit.status, 400, await rejectedEdit.text());
    }
    const afterClientValidation = await store.load();
    assert.deepEqual(afterClientValidation.todos, beforeClientValidation.todos);
    assert.deepEqual(afterClientValidation.clients, beforeClientValidation.clients);
    check("http.hours_require_client_for_both_roles_without_partial_writes");

    const materialCreate = await request("/api/todos", { method: "POST", body: JSON.stringify({ ...createBody("PG inline material"), status: "execution", date: "2032-03-20", start: "08:00", end: "09:00" }) });
    assert.equal(materialCreate.status, 200);
    const materialTodo = (await materialCreate.json()).todos.find(todo => todo.title === "PG inline material");
    const materialEdit = await request(`/api/todos/${materialTodo.id}/client-billing-fields`, { method: "POST", body: JSON.stringify({ material: "2x rele PG", baseUpdatedAt: materialTodo.updatedAt }) });
    assert.equal(materialEdit.status, 200, await materialEdit.text());
    const materialStored = (await store.load()).todos.find(todo => todo.id === materialTodo.id);
    assert.equal(materialStored.material, "2x rele PG");
    assert.equal(materialStored.start, materialTodo.start);
    assert.equal(materialStored.end, materialTodo.end);
    assert.equal(materialStored.revisionHistory.at(-1).snapshot.material || "", materialTodo.material || "");
    assert.match(materialStored.revisionHistory.at(-1).action, /material/);
    const materialStale = await request(`/api/todos/${materialTodo.id}/client-billing-fields`, { method: "POST", body: JSON.stringify({ material: "Stale", baseUpdatedAt: materialTodo.updatedAt }) });
    assert.equal(materialStale.status, 409);
    assert.equal((await store.load()).todos.find(todo => todo.id === materialTodo.id).material, "2x rele PG");
    check("http.inline_material_persists_history_without_changing_worker_time_or_accepting_stale_edits");
    const usersBeforeLabel = (await store.load()).users;
    const labelEdit = await request(`/api/todos/${materialTodo.id}/client-billing-fields`, { method: 'POST', body: JSON.stringify({ reportWorkerTitle: 'Monter PG', baseUpdatedAt: materialStored.updatedAt }) });
    assert.equal(labelEdit.status, 200, await labelEdit.text());
    const labelState = await store.load();
    assert.deepEqual(labelState.users, usersBeforeLabel);
    assert.equal(labelState.todos.find(todo => todo.id === materialTodo.id).reportWorkerTitle, 'Monter PG');
    check('http.report_worker_label_is_event_only_and_persists_in_postgres');

    const body = JSON.stringify(createBody("Must not partially save"));
    const countBeforeSlow = fullLoads();
    let finish;
    const slowResponse = new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/api/todos", method: "POST", headers: { ...boss, "Content-Length": Buffer.byteLength(body) } }, res => {
        let text = ""; res.on("data", chunk => { text += chunk; }); res.on("end", () => resolve({ status: res.statusCode, text }));
      });
      req.on("error", reject); req.setTimeout(12000, () => req.destroy(new Error("slow request timed out")));
      req.write(body.slice(0, 10)); finish = () => req.end(body.slice(10));
    });
    await until(() => fullLoads() > countBeforeSlow, "HTTP mutation captured snapshot");
    const external = await other.load(); external.settings.externalMarker = "preserve-script-change"; await other.save(external);
    finish();
    const conflict = await slowResponse;
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(JSON.parse(conflict.text).code, "STALE_SNAPSHOT");
    const final = await store.load();
    assert.equal(final.settings.externalMarker, "preserve-script-change");
    assert.equal(final.todos.some(todo => todo.title === "Must not partially save"), false);
    check("http.script_race_returns_409_without_partial_business_write");
  } finally { await stop(child); }
  // Exercise the real advisory/row-lock protocol, not just mocked SQL.
  const { cleanupMedia } = require("./media-cleanup");
  const { MEDIA_LOCK } = require("../outputs/media-lifecycle");
  const gcClient = await pool.connect();
  try {
    const stale = new Date(Date.now() - 2 * 86400000);
    const orphan = "e".repeat(64), history = "f".repeat(64);
    for (const id of [orphan, history]) {
      const file = path.join(media, "objects", `${id}.jpg`);
      await fs.writeFile(file, "gc-qa"); await fs.utimes(file, stale, stale);
    }
    await pool.query("insert into indus_meta(key,data) values ('qa_gc_history',$1::jsonb)", [JSON.stringify({ undo: { before: { attachmentId: history } } })]);
    await store.withMediaLease(async () => {
      assert.equal((await cleanupMedia(gcClient, media, { dryRun: true })).skipped, true);
      const nested = await other.load(); await other.save(nested);
    });
    check("media.active_upload_lease_defers_gc_without_deadlocking_nested_save");
    await gcClient.query("select pg_advisory_lock(hashtext($1))", [MEDIA_LOCK]);
    let saved = false;
    const snapshot = await other.load();
    const save = other.save(snapshot).then(() => { saved = true; });
    await delay(150); assert.equal(saved, false);
    await gcClient.query("select pg_advisory_unlock(hashtext($1))", [MEDIA_LOCK]);
    await save;
    check("media.collector_excludes_concurrent_metadata_writer");
    const proof = { status: "success", createdAt: new Date().toISOString(), verified: { localArchive: true, driveMd5: true, freshDriveRead: true, readableCsv: true } };
    const result = await cleanupMedia(gcClient, media, { proof });
    assert.equal(result.removed, 1);
    await assert.rejects(fs.stat(path.join(media, "objects", `${orphan}.jpg`)), /ENOENT/);
    assert.equal(await fs.readFile(path.join(media, "objects", `${history}.jpg`), "utf8"), "gc-qa");
    assert.ok(await store.getAttachment(attachmentId));
    assert.ok(await store.getAttachment(sourceId));
    await pool.query("delete from indus_meta where key='qa_gc_history'");
    await fs.unlink(path.join(media, "objects", `${history}.jpg`));
    check("media.gc_removes_only_old_orphan_and_preserves_history_and_live_attachment");
    const ordered = await store.load(); ordered.todos[0].calendarOrder = 17; await store.save(ordered);
    assert.equal((await store.load()).todos[0].calendarOrder, 17);
    check("calendar.shared_order_round_trips_postgres");
  } finally { gcClient.release(); }
  const recoveryDigest = await digest(true);
  const workDir = path.dirname(reportPath);
  const csvMetadata = { backupId: "pg-qa-backup", createdAt: new Date().toISOString() };
  const expectedCsv = renderReadableCsv(await readReadableSnapshot(pool), csvMetadata);
  const concurrentFile = Buffer.from("%PDF-1.4\n% QA concurrent attachment\n%%EOF");
  const concurrentId = crypto.createHash("sha256").update(concurrentFile).digest("hex");
  const { mediaIndex } = await dumpConsistentDatabase(pool, workDir, path.join(workDir, "recovery.dump"), path.join(workDir, "recovery.sql"), {
    metadata: csvMetadata,
    dump: async (...args) => {
      await dumpDatabase(...args);
      // A real concurrent commit between pg_dump and sanitized-state.sql must
      // not leak newer user/meta data into the older recovery snapshot.
      const during = await other.load();
      during.users.ibro.name = "Written during backup";
      during.settings.afterBackupSnapshot = true;
      during.todos[0].notes = "Written during backup; must not leak into CSV";
      during.attachments[concurrentId] = { id: concurrentId, data: "data:application/pdf;base64," + concurrentFile.toString("base64"), name: "concurrent.pdf" };
      await other.save(during);
    }
  });
  for (const file of expectedCsv) assert.equal(await fs.readFile(path.join(workDir, file.name), "utf8"), file.content);
  check("backup.readable_csv_shares_snapshot_despite_concurrent_user_and_event_edit");
  assert.ok(await store.getAttachment(concurrentId));
  assert.equal(mediaIndex.some(row => row.id === concurrentId), false);
  const originals = mediaIndex.filter(row => row.id === attachmentId || row.id === sourceId);
  const integrity = checkMediaIntegrity(originals, await mediaManifest(media));
  assert.equal(integrity.status, "ok");
  assert.equal(integrity.checkedOriginalHashes, 2);
  assert.equal(integrity.checkedOriginalSizes, 2);
  check("backup.media_index_shares_snapshot_despite_concurrent_upload");
  check("backup.exported_snapshot_spans_real_concurrent_commit");
  await fs.writeFile(reportPath, JSON.stringify({ checks, passed: true, attachmentId, sourceId, recoveryDigest, csvMetadata, restoreDigest: await digest() }, null, 2));
}
main().then(() => { console.log(JSON.stringify({ passed: true, checks: checks.length })); }).catch(error => {
  console.error(error.stack || error.message); process.exitCode = 1;
}).finally(async () => { await Promise.all([pool.end(), secondPool.end()]); });
