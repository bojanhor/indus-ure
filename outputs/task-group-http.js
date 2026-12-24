"use strict";
const { randomUUID, createHash } = require("node:crypto");
const groups = require("./task-groups");

function newTaskGroupOwner(db, actor, rawOwnerId) {
  if (rawOwnerId == null || rawOwnerId === "" || rawOwnerId === actor.id) return actor.id;
  if (actor.role !== "boss") throw Object.assign(new Error("Lastnika nove skupine lahko izbere samo šef."), { status: 403 });
  const worker = typeof rawOwnerId === "string" && Object.hasOwn(db.users || {}, rawOwnerId) ? db.users[rawOwnerId] : null;
  if (!worker || worker.active === false) throw Object.assign(new Error("Izberi aktivnega lastnika skupine."), { status: 400 });
  return worker.id;
}

const titleKey = title => String(title ?? "").normalize("NFC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("sl");

function taskGroupRecord(db, user, fields, sharedManualOrderBefore, old = null) {
  const key = titleKey(fields.title ?? old?.title);
  // Legacy duplicates can still be edited without renaming or be dissolved.
  // Never create another duplicate, including via the atomic drop action.
  if ((!old || titleKey(old.title) !== key) && (db.taskGroups || []).some(group => titleKey(group.title) === key)) {
    throw Object.assign(new Error("Skupina s tem imenom že obstaja. Izberi drugo ime."), { status: 409 });
  }
  const now = new Date().toISOString();
  const item = { ...(old || { id: randomUUID(), ownerId: user.id, createdAt: now }), ...fields, revision: randomUUID(), updatedAt: now };
  if (!old || old.urgent !== item.urgent) {
    item.sharedManualBucket = item.urgent ? "sorted" : "unsorted";
    item.sharedManualOrder = sharedManualOrderBefore(db, { domain: item.urgent ? "urgent" : "active", bucket: item.sharedManualBucket });
  }
  return item;
}

// A worker can see only some assignments. Bind approval to the actual
// overwrites, without returning the other workers' tasks to the browser.
function dateConfirmationFor(entry, next) {
  if (entry.group.date || !next.date) return "";
  const changes = new Set();
  for (const todo of entry.todos) {
    const target = groups.withGroupDate(todo, next);
    if (todo.date && !groups.sameDates(todo, target)) {
      changes.add(JSON.stringify([groups.eventId(todo), todo.date, todo.endDate || todo.date, target.date, target.endDate]));
    }
  }
  if (!changes.size) return "";
  return createHash("sha256").update(JSON.stringify([entry.group.id, entry.group.revision, [...changes].sort()])).digest("hex");
}

function createTaskGroupHttp({ requireUser, readRequestDb, readBody, sendJson, writeDbAsync, recordAuditLog, sharedManualOrderBefore,
  prepareGroupSchedule, visibleTodosForUser }) {
  return async (req, res, url) => {
    const match = /^\/api\/task-groups(?:\/([\w-]+))?$/.exec(url.pathname);
    if (!match) return false;
    const user = await requireUser(req, res);
    if (!user) return true;
    const db = await readRequestDb(req);
    const id = match[1];
    const entry = id && groups.index(db).get(id);
    if (id && !groups.maySeeGroup(entry, user)) { sendJson(res, 404, { error: "Skupina ni na voljo." }); return true; }
    // Moving a task into the group need not change the group's revision.
    // Check current membership again on DELETE, even after a successful preview.
    if (id && (req.method === "DELETE" || (req.method === "GET" && url.searchParams.get("checkDissolve") === "1"))) {
      const warning = groups.dissolveWarning(db, entry, user);
      if (warning) { sendJson(res, 403, { error: warning }); return true; }
      if (req.method === "GET") { sendJson(res, 200, { revision: entry.group.revision }); return true; }
    }
    if (req.method === "GET") {
      const visible = groups.visible(db, user);
      sendJson(res, 200, id ? { group: visible.find(group => group.id === id) } : { taskGroups: visible });
      return true;
    }
    if (!(req.method === "POST" && !id || ["PUT", "DELETE"].includes(req.method) && id)) {
      sendJson(res, 405, { error: "Nepodprt način." }); return true;
    }
    const body = await readBody(req);
    const old = entry?.group;
    if (old && body.revision !== old.revision) {
      sendJson(res, 409, { error: "Skupina se je medtem spremenila. Zapri in ponovno odpri skupino." }); return true;
    }
    let item;
    try {
      const fields = req.method === "DELETE" ? {} : groups.clean(body);
      if (!old && req.method === "POST") fields.ownerId = newTaskGroupOwner(db, user, body.ownerId);
      item = taskGroupRecord(db, user, fields, sharedManualOrderBefore, old);
    } catch (error) { sendJson(res, error.status || 400, { error: error.message }); return true; }
    const removing = req.method === "DELETE";
    let updatedTodos = false;
    if (old && (removing || !groups.sameDates(old, item))) {
      // On clear/dissolve also persist the last effective dates of legacy members.
      const target = !removing && item.date ? item : old;
      const plan = prepareGroupSchedule(db, user, entry.todos, target);
      if (plan.error) { sendJson(res, plan.status, { error: plan.error }); return true; }
      const approval = !removing && dateConfirmationFor(entry, item);
      if (approval && body.dateConfirmation !== approval) {
        sendJson(res, 409, { code: "group_date_confirmation", dateConfirmation: approval,
          error: "Nekatera opravila v skupini že imajo drug datum. Če nadaljuješ, bo datum skupine prepisal njihove datume. Ure ostanejo enake." });
        return true;
      }
      if (plan.apply) {
        plan.apply();
        updatedTodos = true;
      }
    }
    db.taskGroups = (db.taskGroups || []).filter(group => group.id !== id);
    if (req.method !== "DELETE") db.taskGroups.push(item);
    recordAuditLog(db, { actor: user, action: req.method === "DELETE" ? "razpuščena skupina" : old ? "urejena skupina" : "ustvarjena skupina", targetType: "task-group", targetId: item.id });
    await writeDbAsync(db);
    sendJson(res, old ? 200 : 201, { taskGroups: groups.visible(db, user), id: item.id,
      ...(updatedTodos ? { todos: visibleTodosForUser(db, user) } : {}) });
    return true;
  };
}
module.exports = { createTaskGroupHttp, taskGroupRecord, newTaskGroupOwner };
