"use strict";

const groups = require("./task-groups");
const order = require("./calendar-order");

const denied = { status: 403, error: "Tega opravila ali skupine ne smeš premikati." };
const stale = { status: 409, error: "Termin, skupina ali vrstni red se je medtem spremenil. Osveži pogled." };
const invalid = { status: 400, error: "Neveljavno mesto v mesečnem koledarju." };

// Make one movable unit per event, even when the viewer only sees one
// assignment. A dated folder occupies one outer slot, never one per child.
function monthRows(db, user) {
  const memberships = groups.scheduleIndex(db);
  const events = new Map(), byId = new Map();
  for (const todo of db.todos) {
    if (!groups.active(todo)) continue;
    const id = groups.eventId(todo);
    if (!events.has(id)) {
      const { group, member } = memberships.get(id) || {};
      events.set(id, { id, todo: groups.withGroupDate(todo, group), copies: [], group, member, scope: group?.date ? group.id : "" });
    }
    if (groups.maySeeTodo(todo, user)) byId.set(todo.id, events.get(id));
  }
  // PostgreSQL persists the shared task fields from its first assignment,
  // which may already be archived. Include every copy in locks and writes,
  // without allowing archived assignments to grant access to the event.
  for (const todo of db.todos) events.get(groups.eventId(todo))?.copies.push(todo);
  const folders = groups.index(db);
  for (const entry of folders.values()) {
    const todo = groups.card(entry.group);
    const row = { id: todo.id, todo, folder: entry, scope: "", copies: [entry.group] };
    events.set(todo.id, row);
    if (groups.maySeeGroup(entry, user)) byId.set(todo.id, row);
  }
  return { rows: [...events.values()], byId, folders };
}

function arrange(rows, visible, source, target, after, inside) {
  const rank = row => row.member?.monthOrder || 0;
  const ordered = rows.sort((a, b) => inside
    ? rank(a) - rank(b) || Number(b.todo.urgent) - Number(a.todo.urgent)
      || (a.todo.sharedManualOrder ?? a.todo.order) - (b.todo.sharedManualOrder ?? b.todo.order)
      || a.todo.order - b.todo.order
    : order.compareMonth(a.todo, b.todo));
  // The initial folder order can depend on the viewer's board preferences.
  // Permute only the slots they can actually see, keeping others in place.
  const selected = new Set(visible);
  const next = visible.filter(row => row !== source);
  const insertAt = target ? next.indexOf(target) + Number(after) : next.length;
  if (selected.has(source)) next.splice(insertAt, 0, source);
  let cursor = 0;
  const result = ordered.map(row => selected.has(row) ? next[cursor++] : row);
  if (!selected.has(source)) {
    const index = target ? result.indexOf(target) + Number(after) : result.length;
    result.splice(index, 0, source);
  }
  return result;
}

function place(db, user, input, hooks) {
  const { date, sourceId, sourceDate, fromGroupId, targetId, targetGroupId, placement, visibleIds } = input;
  if (![date, sourceId, sourceDate, fromGroupId, targetId, targetGroupId].every(value => typeof value === "string")
    || !groups.dateOk(date) || !["before", "after"].includes(placement)
    || !Array.isArray(visibleIds) || visibleIds.length > 500
    || visibleIds.some(id => typeof id !== "string" || !id || id.length > 128)) return invalid;
  const { rows, byId, folders } = monthRows(db, user);
  const source = byId.get(sourceId), target = byId.get(targetId);
  const folder = targetGroupId && folders.get(targetGroupId);
  if (!source || (targetId && !target) || (targetGroupId && !groups.maySeeGroup(folder, user))) return denied;
  if (source === target || (source.folder && (folder || !source.todo.date))) return invalid;
  const origin = source.folder ? source.todo : groups.withGroupDate(source.copies.find(todo => todo.id === sourceId), source.group);
  if ((origin.date || "") !== sourceDate || (source.group?.id || "") !== fromGroupId
    || (input.baseUpdatedAt && input.baseUpdatedAt !== origin.updatedAt)
    || (input.revision && source.todo.revision !== input.revision)) return stale;
  if (folder && (!folder.group.date || date < folder.group.date || date > (folder.group.endDate || folder.group.date))) return stale;
  const isSingle = row => !row.todo.endDate || row.todo.endDate === row.todo.date;
  if (!isSingle(source) && !(folder && source.scope === targetGroupId)) return invalid;
  const inLane = row => row.scope === targetGroupId && (Boolean(folder) || (row.todo.date === date && isSingle(row)));
  const visible = visibleIds.map(id => byId.get(id));
  if (visible.some(row => !row)) return denied;
  if (new Set(visible).size !== visible.length || (target && !visible.includes(target))
    || (!target && visible.length)) return invalid;
  if (!visible.every(inLane) || inLane(source) !== visible.includes(source)) return stale;
  for (const row of [source, target]) {
    if (row && !row.folder && hooks.locked(row.todo)) {
      return { status: 409, error: "Opravilo trenutno ureja drug uporabnik. Poskusi pozneje." };
    }
  }

  const destination = rows.filter(inLane);
  const sameLane = inLane(source);
  const savedRank = row => folder ? row.member.monthOrder : row.todo.calendarOrder;
  const ranked = visible.map(savedRank).filter(Boolean);
  if (ranked.some((rank, index) => index && rank < ranked[index - 1])) return stale;
  const changingGroup = source.scope !== targetGroupId;
  const schedule = folder ? groups.withGroupDate(source.todo, folder.group) : { date, endDate: date };
  const changeDate = !sameLane && (!groups.sameDates(origin, schedule)
    || source.copies.some(copy => !groups.sameDates(copy, schedule)));
  if (!sameLane) {
    const error = hooks.validate(source, date);
    if (error) return error;
  }
  const result = arrange(destination, visible, source, target, placement === "after", Boolean(folder));

  // Apply only after all authorisation, lock and stale-view checks passed.
  if (changeDate) {
    const result = hooks.reschedule(source, date, folder?.group);
    if (result?.error) return result;
  }
  if (changingGroup) {
    db.taskGroupMembers = (db.taskGroupMembers || []).filter(member => member.id !== source.id);
    if (folder) {
      source.member = { id: source.id, groupId: targetGroupId };
      db.taskGroupMembers.push(source.member);
    }
  }
  result.forEach((row, i) => {
    if (folder) row.member.monthOrder = i + 1;
    else for (const copy of row.copies) copy.calendarOrder = i + 1;
  });
  return { changed: true };
}

module.exports = { place };
