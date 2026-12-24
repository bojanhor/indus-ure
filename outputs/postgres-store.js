"use strict";

// Transitional relational store for INDUS URE.  The HTTP layer can still use
// the established in-memory shape while PostgreSQL stores every business
// entity in its own row.  This keeps the production migration reversible and
// lets individual endpoints move to direct queries later without another data
// conversion.

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { isDeepStrictEqual } = require("node:util");
const { workerKmRateForUser, workerCommuteKmRateForUser } = require("./worker-billing-settings");
const { MEDIA_LOCK, withMediaLease } = require("./media-lifecycle");

class StaleSnapshotError extends Error {
  constructor(message = "Podatki so bili medtem spremenjeni. Osveži pogled in ponovi shranjevanje; tvoja sprememba ni bila zapisana.") {
    super(message);
    this.code = "STALE_SNAPSHOT";
    this.status = 409;
  }
}

function keyedRows(rows) {
  return new Map(rows.filter(([id]) => id).map(([id, data]) => [String(id), data]));
}

function todoRows(todos) {
  const tasks = new Map();
  const assignments = [];
  for (const todo of todos || []) {
    if (!todo?.id) continue;
    const split = splitTodo(todo);
    const existing = tasks.get(split.taskId);
    if (!existing) tasks.set(split.taskId, { task: split.task, allArchived: Boolean(split.assignment.archivedAt), archivedAt: String(split.assignment.archivedAt || "") });
    else {
      existing.allArchived = existing.allArchived && Boolean(split.assignment.archivedAt);
      if (!existing.archivedAt && split.assignment.archivedAt) existing.archivedAt = String(split.assignment.archivedAt);
    }
    assignments.push(split.assignment);
  }
  return { tasks, assignments };
}

const STATE_TABLES = [
  ["indus_users", "id", "users", true],
  ["indus_clients", "client_id", "clients", false],
  ["indus_entries", "id", "entries", false],
  ["indus_debts", "id", "debts", false],
  ["indus_payrolls", "id", "payrolls", false],
  ["indus_client_bills", "id", "clientBills", false],
  ["indus_billing_locks", "id", "billingLocks", false]
];

const META_EXCLUDED_KEYS = new Set([
  "users", "sessions", "clients", "entries", "todos", "attachments",
  "debts", "payrolls", "clientBills", "billingLocks"
]);

function json(value) {
  return JSON.stringify(value ?? {});
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function objectFromRows(rows, key) {
  return Object.fromEntries(rows.map((row) => [String(row[key]), row.data]));
}

function dataUrlInfo(value) {
  const match = String(value || "").match(/^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return null;
  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length) return null;
  return { mimeType: match[1].toLowerCase(), buffer };
}

function extensionForMime(mimeType) {
  return ({
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "application/pdf": ".pdf"
  })[String(mimeType || "").toLowerCase()] || ".bin";
}

function splitTodo(todo) {
  const source = clone(todo);
  const assignmentId = String(source.id || "");
  const taskId = String(source.assignmentGroupId || assignmentId);
  const assignment = {
    id: assignmentId,
    taskId,
    syncUser: source.syncUser || source.createdBy || "",
    order: Number.isFinite(Number(source.order)) ? Number(source.order) : 0,
    billingHourlyRate: source.billingHourlyRate ?? null,
    billingKm: source.billingKm ?? null,
    billingClientKm: source.billingClientKm ?? null,
    billingVehicle: source.billingVehicle || "",
    billingWorkerKm: source.billingWorkerKm ?? null,
    archivedAt: source.archivedAt || "",
    archivedPayrollId: source.archivedPayrollId || "",
    archivedClientBillId: source.archivedClientBillId || "",
    createdAt: source.createdAt || "",
    updatedAt: source.updatedAt || "",
    updatedBy: source.updatedBy || "",
    updatedByName: source.updatedByName || ""
  };
  for (const key of Object.keys(assignment)) {
    if (key !== "taskId") delete source[key];
  }
  source.assignmentGroupId = taskId;
  return { taskId, task: source, assignment };
}

function joinTodo(task, assignment) {
  return {
    ...task,
    id: assignment.id,
    assignmentGroupId: assignment.taskId,
    syncUser: assignment.syncUser,
    order: assignment.order,
    billingHourlyRate: assignment.billingHourlyRate,
    billingKm: assignment.billingKm,
    billingClientKm: assignment.billingClientKm,
    billingWorkerKm: assignment.billingWorkerKm,
    billingVehicle: assignment.billingVehicle,
    archivedAt: assignment.archivedAt || "",
    archivedPayrollId: assignment.archivedPayrollId || "",
    archivedClientBillId: assignment.archivedClientBillId || "",
    createdAt: assignment.createdAt || task.createdAt || "",
    updatedAt: assignment.updatedAt || task.updatedAt || "",
    updatedBy: assignment.updatedBy || task.updatedBy || "",
    updatedByName: assignment.updatedByName || task.updatedByName || ""
  };
}

class PostgresStore {
  constructor(pool, mediaDir) {
    this.pool = pool;
    this.mediaDir = mediaDir;
    this.objectsDir = path.join(mediaDir, "objects");
    this.thumbnailsDir = path.join(mediaDir, "thumbnails");
    this.ready = null;
    // Only objects read by this store may be saved. The revision is private,
    // never supplied by a browser or reconstructed from a newer snapshot.
    this.snapshots = new WeakMap();
  }

  async ensure(initialState, normalize = null) {
    if (this.ready) return this.ready;
    this.ready = this.#ensure(initialState, normalize);
    return this.ready;
  }

  async #ensure(initialState, normalize) {
    await this.pool.query(`
      create table if not exists indus_meta (
        key text primary key,
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create table if not exists indus_users (
        id text primary key,
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create table if not exists indus_sessions (
        token_hash text primary key,
        user_id text not null,
        expires_at timestamptz not null,
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create index if not exists indus_sessions_expires_at_idx on indus_sessions (expires_at);
      create table if not exists indus_clients (
        client_id text primary key,
        alias text not null default '',
        name text not null default '',
        tax_id text not null default '',
        needs_review boolean not null default false,
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create index if not exists indus_clients_alias_idx on indus_clients (lower(alias));
      create index if not exists indus_clients_tax_id_idx on indus_clients (tax_id) where tax_id <> '';
      create table if not exists indus_tasks (
        id text primary key,
        client_id text not null default '',
        status text not null default '',
        scheduled_date date,
        archived_at timestamptz,
        revision bigint not null default 1,
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create index if not exists indus_tasks_client_idx on indus_tasks (client_id);
      create index if not exists indus_tasks_scheduled_date_idx on indus_tasks (scheduled_date);
      create index if not exists indus_tasks_active_schedule_idx on indus_tasks (scheduled_date desc, updated_at desc) where archived_at is null;
      create index if not exists indus_tasks_archived_schedule_idx on indus_tasks (archived_at desc, scheduled_date desc) where archived_at is not null;
      create table if not exists indus_task_assignments (
        id text primary key,
        task_id text not null references indus_tasks(id) on delete cascade,
        worker_id text not null default '',
        manual_order numeric not null default 0,
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create index if not exists indus_task_assignments_task_idx on indus_task_assignments (task_id);
      create index if not exists indus_task_assignments_worker_idx on indus_task_assignments (worker_id);
      create index if not exists indus_task_assignments_worker_order_idx on indus_task_assignments (worker_id, manual_order, updated_at desc);
      create table if not exists indus_entries (
        id text primary key,
        client_id text not null default '',
        worker_id text not null default '',
        entry_date date,
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create index if not exists indus_entries_date_idx on indus_entries (entry_date);
      create index if not exists indus_entries_worker_date_idx on indus_entries (worker_id, entry_date desc);
      create table if not exists indus_attachments (
        id text primary key,
        mime_type text not null default 'application/octet-stream',
        byte_size bigint not null default 0,
        storage_key text not null default '',
        thumbnail_key text not null default '',
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create table if not exists indus_debts (
        id text primary key,
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create table if not exists indus_payrolls (
        id text primary key,
        worker_id text not null default '',
        month text not null default '',
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create index if not exists indus_payrolls_worker_month_idx on indus_payrolls (worker_id, month);
      create table if not exists indus_client_bills (
        id text primary key,
        client_id text not null default '',
        status text not null default 'confirmed',
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create index if not exists indus_client_bills_client_idx on indus_client_bills (client_id, updated_at desc);
      create index if not exists indus_client_bills_status_updated_idx on indus_client_bills (status, updated_at desc);
      create table if not exists indus_billing_locks (
        id text primary key,
        data jsonb not null,
        updated_at timestamptz not null default now()
      );
      create table if not exists indus_notifications (
        id text primary key,
        user_id text not null default '',
        severity text not null default 'info',
        read_at timestamptz,
        data jsonb not null,
        created_at timestamptz not null default now()
      );
      create index if not exists indus_notifications_user_idx on indus_notifications (user_id, read_at, created_at desc);
      create table if not exists indus_access_attempts (
        id text primary key,
        email text not null,
        outcome text not null default 'denied',
        created_at timestamptz not null default now()
      );
      create index if not exists indus_access_attempts_created_idx on indus_access_attempts (created_at desc);
      create table if not exists indus_backup_runs (
        id text primary key,
        status text not null,
        finished_at timestamptz,
        data jsonb not null,
        created_at timestamptz not null default now()
      );
    `);
    await fsp.mkdir(this.objectsDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.thumbnailsDir, { recursive: true, mode: 0o700 });
    await this.pool.query("insert into indus_meta (key, data) values ('storage_revision', '{\"revision\":0}'::jsonb) on conflict (key) do nothing");

    const marker = await this.pool.query("select data from indus_meta where key = $1", ["storage_version"]);
    if (marker.rowCount) return;

    let source = initialState;
    try {
      const legacy = await this.pool.query("select data from app_state where id = $1", ["main"]);
      if (legacy.rowCount && legacy.rows[0].data) source = legacy.rows[0].data;
    } catch {
      // Fresh installations have no legacy app_state table.
    }
    const normalizedSource = clone(source || {});
    if (typeof normalize === "function") normalize(normalizedSource);
    await this.save(normalizedSource, { initialize: true });
    await this.pool.query(
      "insert into indus_meta (key, data) values ($1, $2::jsonb) on conflict (key) do update set data = excluded.data, updated_at = now()",
      ["storage_version", json({ version: 1, migratedAt: new Date().toISOString(), legacyAppStateRetained: true })]
    );
  }

  async load({ forDisplayOnly = false } = {}) {
    const client = await this.pool.connect();
    let results;
    try {
      // One MVCC snapshot, not twelve independently timed pool queries.
      await client.query("begin isolation level repeatable read read only");
      results = [];
      for (const query of [
        "select data from indus_meta where key = 'storage_revision'",
        "select data from indus_meta where key = 'application'",
        "select id, data from indus_users",
        "select token_hash, data from indus_sessions where expires_at > now()",
        "select client_id, data from indus_clients order by lower(alias), lower(name)",
        forDisplayOnly ? "select id, data - 'history' - 'revisionHistory' as data from indus_tasks" : "select id, data from indus_tasks",
        "select id, task_id, data from indus_task_assignments",
        "select id, data from indus_entries",
        "select id, mime_type, byte_size, storage_key, thumbnail_key, data from indus_attachments",
        "select id, data from indus_debts",
        "select id, data from indus_payrolls",
        "select id, data from indus_client_bills",
        "select id, data from indus_billing_locks"
      ]) results.push(await client.query(query));
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
    const [revision, meta, users, sessions, clients, tasks, assignments, entries, attachments, debts, payrolls, clientBills, locks] = results;
    if (!revision.rowCount) throw new Error("Manjka migracija storage_revision.");

    const base = meta.rows[0]?.data || {};
    const taskById = new Map(tasks.rows.map((row) => [String(row.id), row.data]));
    const todos = assignments.rows
      .map((row) => {
        const task = taskById.get(String(row.task_id));
        return task ? joinTodo(task, { ...row.data, id: row.id, taskId: row.task_id }) : null;
      })
      .filter(Boolean);
    const attachmentMap = {};
    for (const row of attachments.rows) {
      attachmentMap[row.id] = {
        ...row.data,
        id: row.id,
        mimeType: row.mime_type,
        byteSize: Number(row.byte_size || 0),
        storageKey: row.storage_key,
        thumbnailKey: row.thumbnail_key
      };
    }
    const db = {
      ...base,
      users: objectFromRows(users.rows, "id"),
      sessions: objectFromRows(sessions.rows, "token_hash"),
      clients: clients.rows.map((row) => row.data),
      todos,
      entries: entries.rows.map((row) => row.data),
      attachments: attachmentMap,
      debts: debts.rows.map((row) => row.data),
      payrolls: payrolls.rows.map((row) => row.data),
      clientBills: clientBills.rows.map((row) => row.data),
      billingLocks: locks.rows.map((row) => row.data)
    };
    // Display snapshots have no baseline and save() must reject them.
    if (!forDisplayOnly) this.snapshots.set(db, { revision: Number(revision.rows[0].data.revision), db: clone(db) });
    return db;
  }

  async sessionUser(tokenHash) {
    const result = await this.pool.query(
      `select s.data as session, u.data as user from indus_sessions s
       join indus_users u on u.id = s.user_id
       where s.token_hash = $1 and s.expires_at > now()
         and coalesce(u.data ->> 'active', 'true') <> 'false'`, [tokenHash]);
    const row = result.rows[0];
    return row?.session?.userId === row?.user?.id ? row : null;
  }

  async attachmentAccessSeed(attachmentId) {
    // Fetch references to this attachment only; reuse the JS access rules.
    const photos = json([{ attachmentId }]);
    const sources = json([{ imageEdit: { source: { attachmentId } } }]);
    const [pending, todos, debts] = await Promise.all([
      this.pool.query("select data -> 'settings' -> 'pendingAttachments' -> $1 as pending from indus_meta where key = 'application'", [attachmentId]),
      this.pool.query(`select t.data as task, a.data as assignment from indus_tasks t
        join indus_task_assignments a on a.task_id = t.id
        where t.data -> 'photos' @> $1::jsonb or t.data -> 'photos' @> $2::jsonb`, [photos, sources]),
      this.pool.query("select data from indus_debts where data -> 'photos' @> $1::jsonb or data -> 'photos' @> $2::jsonb", [photos, sources])
    ]);
    return {
      settings: { pendingAttachments: pending.rows[0]?.pending ? { [attachmentId]: pending.rows[0].pending } : {} },
      todos: todos.rows.map(row => joinTodo(row.task, row.assignment)),
      debts: debts.rows.map(row => row.data)
    };
  }

  async sessionWithRevision(tokenHash) {
    const result = await this.pool.query(
      // Deliberately project only the identity fields used by the lightweight
      // bootstrap routes. A user row can also contain OAuth credentials, so
      // carrying the whole JSON document through an ordinary /api/me request
      // is unnecessary (and makes it too easy to use it accidentally).
      `select s.data as session,
              jsonb_build_object(
                'id', u.id,
                'email', coalesce(u.data ->> 'email', ''),
                'name', coalesce(u.data ->> 'name', ''),
                'role', coalesce(u.data ->> 'role', ''),
                'avatar', coalesce(u.data ->> 'avatar', ''),
                'avatarInitial', coalesce(u.data ->> 'avatarInitial', ''),
                'avatarColor', coalesce(u.data ->> 'avatarColor', ''),
                'active', coalesce(u.data -> 'active', 'true'::jsonb),
                'employmentType', coalesce(u.data ->> 'employmentType', 'contractor'),
                'workerKind', coalesce(u.data ->> 'workerKind', ''),
                'timeEntryPermissionsConfigured', coalesce(u.data -> 'timeEntryPermissionsConfigured', 'false'::jsonb),
                'timeEntryForIds', coalesce(u.data -> 'timeEntryForIds', '[]'::jsonb)
              ) as user,
              coalesce(m.data ->> 'syncRevision', '0') as revision
       from indus_sessions s
       join indus_users u on u.id = s.user_id
       left join indus_meta m on m.key = 'application'
       where s.token_hash = $1 and s.expires_at > now()
         and coalesce(u.data ->> 'active', 'true') <> 'false'`,
      [tokenHash]
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    if (!row.session || !row.user || row.session.userId !== row.user.id) return null;
    return {
      session: row.session,
      user: row.user,
      revision: Math.max(0, Number(row.revision || 0))
    };
  }

  // The initial page only needs a small public worker directory to populate
  // assignment controls. Do not use load() here: that would also fetch every
  // task, attachment, entry and billing row before an e-mail deep link opens.
  async publicUserDirectory() {
    const result = await this.pool.query(
      `select id,
              coalesce(data ->> 'name', '') as name,
              data ->> 'role' as role,
              coalesce(data ->> 'avatarInitial', '') as avatar_initial,
              coalesce(data ->> 'avatarColor', '') as avatar_color,
              coalesce(data ->> 'workerKind', '') as worker_kind,
              coalesce(data #>> '{billing,exportTitle}', '') as export_title
       from indus_users
       where coalesce(data ->> 'active', 'true') <> 'false'
       order by lower(coalesce(data ->> 'name', '')), id`
    );
    return result.rows.map((row) => {
      const user = {
        id: String(row.id || ''),
        name: String(row.name || ''),
        avatarInitial: String(row.avatar_initial || ''),
        avatarColor: String(row.avatar_color || ''),
        workerKind: String(row.worker_kind || ''),
        exportTitle: String(row.export_title || '')
      };
      if (row.role) user.role = String(row.role);
      return user;
    });
  }

  // A home-screen quick action only needs the client directory, the public
  // worker directory, and billing defaults for its one form. Keep it away
  // from load(): the latter fetches all historic tasks and attachments.
  async quickCreateSeed(user) {
    const [meta, clients, users] = await Promise.all([
      this.pool.query("select data from indus_meta where key = $1", ["application"]),
      this.pool.query("select data from indus_clients order by lower(alias), lower(name)"),
      this.pool.query(
        `select id, data
         from indus_users
         where coalesce(data ->> 'active', 'true') <> 'false'
         order by lower(coalesce(data ->> 'name', '')), id`
      )
    ]);
    const settings = meta.rows[0]?.data?.settings || {};
    const fallbackRate = Number(settings?.billing?.hourlyRate || 15);
    const directory = users.rows.map((row) => ({
      id: String(row.id || ""),
      name: String(row.data?.name || ""),
      role: String(row.data?.role || ""),
      employmentType: String(row.data?.employmentType || "contractor"),
      exportTitle: String(row.data?.billing?.exportTitle || "")
    }));
    const workers = users.rows
      .filter((row) => user.role === "boss" || String(row.id) === String(user.id))
      .map((row) => ({
        id: String(row.id || ""),
        name: String(row.data?.name || ""),
        role: String(row.data?.role || ""),
        hourlyRate: Number.isFinite(Number(row.data?.billing?.hourlyRate)) ? Number(row.data.billing.hourlyRate) : fallbackRate,
        exportTitle: String(row.data?.billing?.exportTitle || ""),
        commuteKmOneWay: Number(row.data?.billing?.commuteKmOneWay || 0),
        commuteKmRate: workerCommuteKmRateForUser({ users: { [row.id]: row.data }, settings }, row.id),
        workerOwnVehicleKmRate: workerKmRateForUser({ users: { [row.id]: row.data }, settings }, row.id)
      }));
    return {
      clients: clients.rows.map((row) => row.data),
      users: directory,
      workers,
      settings
    };
  }

  // The first ordinary screen needs the working task board, not payroll,
  // historic settlements, legacy entries or every attachment row.  Returning
  // this small, internally compatible state lets the HTTP layer use its
  // usual visibility projection while the full snapshot follows in the
  // background.  Keep all live (not archived) assignments: an old open task
  // must never disappear merely because the fast screen was used.
  async initialBootstrapSeed(user) {
    const userId = String(user?.id || "");
    const boss = String(user?.role || "") === "boss";
    const [meta, users, clients, assignmentRows] = await Promise.all([
      this.pool.query("select data from indus_meta where key = $1", ["application"]),
      this.pool.query("select id, data from indus_users"),
      this.pool.query("select client_id, data from indus_clients order by lower(alias), lower(name)"),
      this.pool.query(
        `select a.id as assignment_id,
                a.task_id,
                a.worker_id,
                a.data as assignment_data,
                t.data - 'history' - 'revisionHistory' as task_data
           from indus_task_assignments a
           join indus_tasks t on t.id = a.task_id
          where t.archived_at is null
            and ($1::boolean or coalesce(t.data ->> 'createdBy', '') = $2
                 or exists (select 1 from indus_task_assignments visible
                             where visible.task_id = t.id and visible.worker_id = $2))
          order by t.scheduled_date desc nulls last, t.updated_at desc, a.id`,
        [boss, userId]
      )
    ]);

    // Keep whole visible groups internally so the HTTP visibility projection
    // can report every participant, even before the full bootstrap arrives.
    // It still returns only assignments owned/created by the requesting worker.
    const todos = assignmentRows.rows.map((row) => joinTodo(row.task_data || {}, {
      ...(row.assignment_data || {}),
      id: row.assignment_id,
      taskId: row.task_id,
      syncUser: row.assignment_data?.syncUser || row.worker_id || ""
    }));
    const attachmentIds = [...new Set(todos.flatMap((todo) => (todo.photos || [])
      .map((photo) => String(photo?.attachmentId || "").trim())
      .filter((attachmentId) => /^[a-f0-9]{64}$/i.test(attachmentId))))];
    const attachmentRows = attachmentIds.length
      ? await this.pool.query(
        "select id, mime_type, byte_size, storage_key, thumbnail_key, data from indus_attachments where id = any($1::text[])",
        [attachmentIds]
      )
      : { rows: [] };
    const attachments = {};
    for (const row of attachmentRows.rows) {
      attachments[row.id] = {
        ...(row.data || {}),
        id: row.id,
        mimeType: row.mime_type,
        byteSize: Number(row.byte_size || 0),
        storageKey: row.storage_key,
        thumbnailKey: row.thumbnail_key
      };
    }
    return {
      ...(meta.rows[0]?.data || {}),
      users: objectFromRows(users.rows, "id"),
      sessions: {},
      clients: clients.rows.map((row) => row.data),
      todos,
      attachments,
      // These collections affect reports and settlement badges, not the
      // initial task list.  The normal bootstrap replaces them immediately.
      entries: [],
      debts: [],
      payrolls: [],
      clientBills: [],
      billingLocks: []
    };
  }

  // A link from e-mail opens one assignment, not the whole task list.  Keep
  // this query deliberately narrow so it stays quick even when the calendar
  // history and attachment table have grown large.
  async focusedTodo(id, { includeAttachments = true } = {}) {
    const todoId = String(id || "");
    if (!todoId) return null;
    const target = await this.pool.query(
      `select a.id as assignment_id, a.task_id, a.worker_id, a.data as assignment_data, t.data as task_data
       from indus_task_assignments a
       join indus_tasks t on t.id = a.task_id
       where a.id = $1`,
      [todoId]
    );
    if (!target.rowCount) return null;
    const row = target.rows[0];
    const assignments = await this.pool.query(
      "select id, worker_id, data from indus_task_assignments where task_id = $1",
      [row.task_id]
    );
    const todo = joinTodo(row.task_data || {}, {
      ...(row.assignment_data || {}),
      id: row.assignment_id,
      taskId: row.task_id,
      syncUser: row.assignment_data?.syncUser || row.worker_id || ""
    });
    const attachments = {};
    if (includeAttachments) {
      const attachmentIds = [...new Set((todo.photos || [])
        .map((photo) => String(photo?.attachmentId || "").trim())
        .filter((attachmentId) => /^[a-f0-9]{64}$/i.test(attachmentId)))];
      const attachmentRows = attachmentIds.length
        ? await this.pool.query(
          "select id, mime_type, byte_size, storage_key, thumbnail_key, data from indus_attachments where id = any($1::text[])",
          [attachmentIds]
        )
        : { rows: [] };
      for (const attachment of attachmentRows.rows) {
        attachments[attachment.id] = {
          ...(attachment.data || {}),
          id: attachment.id,
          mimeType: attachment.mime_type,
          byteSize: Number(attachment.byte_size || 0),
          storageKey: attachment.storage_key,
          thumbnailKey: attachment.thumbnail_key
        };
      }
    }
    const assigneeIds = [...new Set(assignments.rows
      .map((assignment) => String(assignment.data?.syncUser || assignment.worker_id || "").trim())
      .filter(Boolean))];
    const assignmentIds = assignments.rows.map((assignment) => String(assignment.id || "")).filter(Boolean);
    return { todo, assigneeIds, assignmentIds, attachments };
  }

  // Used by the focused e-mail-link route.  It keeps an already billed event
  // visibly read-only without loading every historic bill before one dialog
  // can open.
  async confirmedClientBillForEvent(eventId) {
    const id = String(eventId || "").trim();
    if (!id) return null;
    const result = await this.pool.query(
      `select data
         from indus_client_bills
        where status = 'confirmed'
          and coalesce(data -> 'eventIds', '[]'::jsonb) @> jsonb_build_array($1::text)
        order by coalesce(data ->> 'confirmedAt', '') desc
        limit 1`,
      [id]
    );
    return result.rows[0]?.data || null;
  }

  async hasConfirmedPayrollForTodo(todoId, workerId) {
    const result = await this.pool.query(
      `select 1 from indus_payrolls
       where worker_id = $2 and data->>'status' in ('archiving','confirmed','paid')
       and coalesce(data->'lines', '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('todoId', $1::text))
       limit 1`, [String(todoId), String(workerId)]);
    return result.rowCount > 0;
  }

  // Acquiring an edit lock needs only the task and all of its assignment IDs.
  // In particular, never hydrate image/video attachment metadata here: doing
  // so makes every calendar click wait for unrelated, potentially very large
  // attachment rows before the form can become editable.
  async focusedTodoForLock(id) {
    return this.focusedTodo(id, { includeAttachments: false });
  }

  // Completion-request links are sent by e-mail and must work even if their
  // original assignment was subsequently replaced.  Find the logical task by
  // the opaque token hash, then let the HTTP layer select the recipient's
  // current assignment.  This is intentionally a narrow lookup: loading the
  // full application state here would make the link feel broken on a large
  // calendar history.
  async sharedAssignmentId(id, user) {
    const result = await this.pool.query(
      `select a.id from indus_task_assignments a join indus_tasks t on t.id=a.task_id
       where a.task_id=coalesce((select task_id from indus_task_assignments where id=$1), $1)
         and coalesce(t.data->>'trashedAt','')=''
         and ($3::boolean or t.data->>'createdBy'=$2 or a.worker_id=$2)
       order by (a.worker_id=$2) desc,(a.id=$1) desc,a.id limit 1`,
      [id, user.id, user.role === "boss"]);
    return result.rows[0]?.id || null;
  }

  async completionRequestGroup(requestedAssignmentId, tokenHash) {
    const assignmentId = String(requestedAssignmentId || "");
    const hash = String(tokenHash || "").toLowerCase();
    if (!assignmentId || !/^[a-f0-9]{64}$/.test(hash)) return null;
    const tokenMatch = (parameter) => `exists (
      select 1
      from jsonb_array_elements(coalesce(t.data -> 'completionRequests', '[]'::jsonb) || coalesce(a.data -> 'completionRequests', '[]'::jsonb)) as request(value)
      where lower(coalesce(request.value ->> 'tokenHash', '')) = $${parameter}
    )`;
    // Most links still point at their original assignment; avoid even a
    // group-wide lookup in that common case.  The fallback retains the older
    // promise that a link survives a later assignment-copy change.
    const direct = await this.pool.query(
      `select a.task_id,t.data->>'createdBy' as creator,t.data->'completionRequests' as requests from indus_task_assignments a join indus_tasks t on t.id=a.task_id where a.id = $1 and ${tokenMatch(2)}`,
      [assignmentId, hash]
    );
    const relocated = direct.rowCount ? null : await this.pool.query(
      `select a.task_id,t.data->>'createdBy' as creator,t.data->'completionRequests' as requests from indus_task_assignments a join indus_tasks t on t.id=a.task_id where ${tokenMatch(1)} limit 1`,
      [hash]
    );
    const match = direct.rows[0] || relocated?.rows[0];
    const taskId = match?.task_id;
    if (!taskId) return null;
    const assignments = await this.pool.query(
      "select id, worker_id, data from indus_task_assignments where task_id = $1",
      [taskId]
    );
    return {
      taskId: String(taskId || ""),
      assignments: assignments.rows.map((row) => ({
        id: String(row.id || ""),
        workerId: String(row.worker_id || ""),
        data: row.data || {}
      })),
      createdBy: match.creator,
      completionRequests: [...(match.requests || []), ...assignments.rows.flatMap(row => row.data?.completionRequests || [])]
    };
  }

  withMediaLease(work) { return withMediaLease(this.pool, work); }

  async save(db, { protectedAttachmentIds = [], initialize = false } = {}) {
    const snapshot = this.snapshots.get(db);
    if (!snapshot && !initialize) throw new StaleSnapshotError("Zapis brez izvornega posnetka ni dovoljen. Skripta mora najprej uporabiti store.load().");
    const before = snapshot?.db || {};
    const client = await this.pool.connect();
    const filesToDelete = [];
    let nextRevision;
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock_shared(hashtext($1))", [MEDIA_LOCK]);
      const current = await client.query("select data from indus_meta where key = 'storage_revision' for update");
      if (!current.rowCount) throw new Error("Manjka migracija storage_revision.");
      const revision = Number(current.rows[0].data.revision);
      if (initialize) {
        const existing = await client.query("select 1 from indus_meta where key = 'application'");
        if (existing.rowCount || snapshot) throw new StaleSnapshotError("Inicializacija že obstoječe baze ni dovoljena.");
      } else if (revision !== snapshot.revision) throw new StaleSnapshotError();
      nextRevision = revision + 1;
      db.syncRevision = Math.max(Number(db.syncRevision) || 0, (Number(before.syncRevision) || 0) + 1);
      const meta = Object.fromEntries(Object.entries(db).filter(([key]) => !META_EXCLUDED_KEYS.has(key)));
      await client.query(
        "insert into indus_meta (key, data) values ($1, $2::jsonb) on conflict (key) do update set data = excluded.data, updated_at = now()",
        ["application", json(meta)]
      );
      const ids = (items) => (items || []).map(item => [String(item.id), item]);
      const lockRows = (items) => (items || []).map((item, index) => [String(item.id || `${item.workerId || "worker"}:${item.month || index}`), item]);
      await this.#replaceRows(client, "indus_users", "id", ids(Object.values(db.users || {})), ids(Object.values(before.users || {})));
      await this.#replaceSessions(client, db.sessions || {}, before.sessions || {});
      await this.#replaceClients(client, db.clients || [], before.clients || []);
      await this.#replaceTodos(client, db.todos || [], before.todos || []);
      await this.#replaceRows(client, "indus_entries", "id", ids(db.entries), ids(before.entries));
      await this.#replaceRows(client, "indus_debts", "id", ids(db.debts), ids(before.debts));
      await this.#replacePayrolls(client, db.payrolls || [], before.payrolls || []);
      await this.#replaceClientBills(client, db.clientBills || [], before.clientBills || []);
      await this.#replaceRows(client, "indus_billing_locks", "id", lockRows(db.billingLocks), lockRows(before.billingLocks));
      filesToDelete.push(...await this.#replaceAttachments(client, db.attachments || {}, new Set(protectedAttachmentIds), before.attachments || {}));
      await client.query("update indus_meta set data = $1::jsonb, updated_at = now() where key = 'storage_revision'", [json({ revision: nextRevision })]);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
    this.snapshots.set(db, { revision: nextRevision, db: clone(db) });
    // Do not unlink after COMMIT: another writer can already have reused the
    // same content-addressed key. The post-backup collector rechecks all
    // references under the exclusive media lease before removing old files.
    return { revision: nextRevision, retainedMediaKeys: filesToDelete.length };
  }

  async getAttachment(id, thumbnail = false) {
    const result = await this.pool.query(
      "select id, mime_type, byte_size, storage_key, thumbnail_key, data from indus_attachments where id = $1",
      [id]
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    const storageKey = thumbnail ? row.thumbnail_key : row.storage_key;
    if (!storageKey) return null;
    const filePath = this.#safeMediaPath(storageKey);
    if (!filePath || !fs.existsSync(filePath)) return null;
    return {
      id: row.id,
      mimeType: thumbnail ? String(row.data?.thumbnailMimeType || "image/jpeg") : row.mime_type,
      byteSize: Number(row.byte_size || 0),
      filePath
    };
  }

  #safeMediaPath(storageKey) {
    const candidate = path.resolve(this.mediaDir, String(storageKey || ""));
    return candidate.startsWith(`${this.mediaDir}${path.sep}`) ? candidate : null;
  }

  async #removeAbsent(client, table, keyColumn, beforeIds, afterIds) {
    const present = new Set(afterIds);
    const removed = beforeIds.filter(id => !present.has(id));
    if (removed.length) await client.query(`delete from ${table} where ${keyColumn} = any($1::text[])`, [removed]);
  }

  async #replaceRows(client, table, keyColumn, rows, previous = []) {
    const baseline = keyedRows(previous);
    const seen = [];
    for (const [id, data] of rows.filter(([id]) => id)) {
      seen.push(id);
      if (isDeepStrictEqual(baseline.get(id), data)) continue;
      await client.query(
        `insert into ${table} (${keyColumn}, data) values ($1, $2::jsonb)
         on conflict (${keyColumn}) do update set data = excluded.data, updated_at = now()`,
        [id, json(data)]
      );
    }
    await this.#removeAbsent(client, table, keyColumn, [...baseline.keys()], seen);
  }

  async #replaceSessions(client, sessions, previous = {}) {
    const entries = Object.entries(sessions).filter(([tokenHash, value]) => tokenHash && value && Number(value.expiresAt) > Date.now());
    const ids = [];
    for (const [tokenHash, data] of entries) {
      ids.push(tokenHash);
      if (isDeepStrictEqual(previous[tokenHash], data)) continue;
      await client.query(
        `insert into indus_sessions (token_hash, user_id, expires_at, data) values ($1, $2, $3, $4::jsonb)
         on conflict (token_hash) do update set user_id = excluded.user_id, expires_at = excluded.expires_at, data = excluded.data, updated_at = now()`,
        [tokenHash, String(data.userId || ""), new Date(Number(data.expiresAt)), json(data)]
      );
    }
    await this.#removeAbsent(client, "indus_sessions", "token_hash", Object.keys(previous), ids);
  }

  async #replaceClients(client, clients, previous = []) {
    const baseline = keyedRows(previous.map(item => [String(item.clientId || ""), item]));
    const ids = [];
    for (const value of clients) {
      const id = String(value.clientId || "");
      if (!id) continue;
      ids.push(id);
      if (isDeepStrictEqual(baseline.get(id), value)) continue;
      await client.query(
        `insert into indus_clients (client_id, alias, name, tax_id, needs_review, data)
         values ($1, $2, $3, $4, $5, $6::jsonb)
         on conflict (client_id) do update set alias = excluded.alias, name = excluded.name, tax_id = excluded.tax_id,
         needs_review = excluded.needs_review, data = excluded.data, updated_at = now()`,
        [id, String(value.alias || value.search || ""), String(value.name || ""), String(value.taxId || ""), Boolean(value.needsReview), json(value)]
      );
    }
    await this.#removeAbsent(client, "indus_clients", "client_id", [...baseline.keys()], ids);
  }

  async #replaceTodos(client, todos, previous = []) {
    const { tasks: taskMap, assignments } = todoRows(todos);
    const old = todoRows(previous);
    const oldAssignments = keyedRows(old.assignments.map(item => [item.id, item]));
    const taskIds = [];
    for (const [id, record] of taskMap) {
      const { task } = record;
      taskIds.push(id);
      if (isDeepStrictEqual(old.tasks.get(id), record)) continue;
      await client.query(
        `insert into indus_tasks (id, client_id, status, scheduled_date, archived_at, revision, data)
         values ($1, $2, $3, nullif($4, '')::date, nullif($5, '')::timestamptz, $6, $7::jsonb)
         on conflict (id) do update set client_id = excluded.client_id, status = excluded.status,
         scheduled_date = excluded.scheduled_date, archived_at = excluded.archived_at, revision = excluded.revision,
         data = excluded.data, updated_at = now()`,
        [id, String(task.clientId || ""), String(task.status || ""), String(task.date || ""), record.allArchived ? record.archivedAt : "", Number(task.revision || 1), json(task)]
      );
    }
    await this.#removeAbsent(client, "indus_tasks", "id", [...old.tasks.keys()], taskIds);

    const assignmentIds = [];
    for (const assignment of assignments) {
      assignmentIds.push(assignment.id);
      if (isDeepStrictEqual(oldAssignments.get(assignment.id), assignment)) continue;
      await client.query(
        `insert into indus_task_assignments (id, task_id, worker_id, manual_order, data)
         values ($1, $2, $3, $4, $5::jsonb)
         on conflict (id) do update set task_id = excluded.task_id, worker_id = excluded.worker_id,
         manual_order = excluded.manual_order, data = excluded.data, updated_at = now()`,
        [assignment.id, assignment.taskId, String(assignment.syncUser || ""), Number(assignment.order || 0), json(assignment)]
      );
    }
    await this.#removeAbsent(client, "indus_task_assignments", "id", [...oldAssignments.keys()], assignmentIds);
  }

  async #replacePayrolls(client, payrolls, previous = []) {
    const baseline = keyedRows(previous.map(item => [String(item.id || ""), item]));
    const ids = [];
    for (const item of payrolls) {
      const id = String(item.id || "");
      if (!id) continue;
      ids.push(id);
      if (isDeepStrictEqual(baseline.get(id), item)) continue;
      await client.query(
        `insert into indus_payrolls (id, worker_id, month, data) values ($1, $2, $3, $4::jsonb)
         on conflict (id) do update set worker_id = excluded.worker_id, month = excluded.month, data = excluded.data, updated_at = now()`,
        [id, String(item.workerId || ""), String(item.month || ""), json(item)]
      );
    }
    await this.#removeAbsent(client, "indus_payrolls", "id", [...baseline.keys()], ids);
  }

  async #replaceClientBills(client, clientBills, previous = []) {
    const baseline = keyedRows(previous.map(item => [String(item.id || ""), item]));
    const ids = [];
    for (const item of clientBills) {
      const id = String(item.id || "");
      if (!id) continue;
      ids.push(id);
      if (isDeepStrictEqual(baseline.get(id), item)) continue;
      await client.query(
        `insert into indus_client_bills (id, client_id, status, data) values ($1, $2, $3, $4::jsonb)
         on conflict (id) do update set client_id = excluded.client_id, status = excluded.status, data = excluded.data, updated_at = now()`,
        [id, String(item.clientId || ""), String(item.status || "confirmed"), json(item)]
      );
    }
    await this.#removeAbsent(client, "indus_client_bills", "id", [...baseline.keys()], ids);
  }

  async #replaceAttachments(client, attachments, protectedAttachmentIds = new Set(), baseline = {}) {
    const touched = [...new Set([...Object.keys(attachments), ...Object.keys(baseline)])]
      .filter(id => !isDeepStrictEqual(attachments[id], baseline[id]));
    const existing = touched.length
      ? await client.query("select id, byte_size, storage_key, thumbnail_key, data from indus_attachments where id = any($1::text[])", [touched])
      : { rows: [] };
    const existingById = new Map(existing.rows.map((row) => [String(row.id), row]));
    const ids = [];
    for (const [id, raw] of Object.entries(attachments)) {
      if (!/^[a-f0-9]{64}$/.test(id) || !raw) continue;
      ids.push(id);
      if (isDeepStrictEqual(baseline[id], raw)) continue;
      const previous = existingById.get(id);
      const attachment = { ...raw, id };
      const file = dataUrlInfo(attachment.data);
      const thumbnail = dataUrlInfo(attachment.thumbnailData);
      const storageKey = file
        ? path.posix.join("objects", `${id}${extensionForMime(file.mimeType)}`)
        : String(attachment.storageKey || previous?.storage_key || "");
      const thumbnailKey = thumbnail
        ? path.posix.join("thumbnails", `${id}${extensionForMime(thumbnail.mimeType)}`)
        : String(attachment.thumbnailKey || previous?.thumbnail_key || "");
      if (file) await this.#writeMedia(storageKey, file.buffer);
      if (thumbnail) await this.#writeMedia(thumbnailKey, thumbnail.buffer);
      delete attachment.data;
      delete attachment.thumbnailData;
      attachment.mimeType = file?.mimeType || attachment.mimeType || previous?.data?.mimeType || "application/octet-stream";
      attachment.byteSize = file?.buffer.length || Number(attachment.byteSize || previous?.byte_size || 0);
      attachment.storageKey = storageKey;
      attachment.thumbnailKey = thumbnailKey;
      if (thumbnail) attachment.thumbnailMimeType = thumbnail.mimeType;
      await client.query(
        `insert into indus_attachments (id, mime_type, byte_size, storage_key, thumbnail_key, data)
         values ($1, $2, $3, $4, $5, $6::jsonb)
         on conflict (id) do update set mime_type = excluded.mime_type, byte_size = excluded.byte_size,
         storage_key = excluded.storage_key, thumbnail_key = excluded.thumbnail_key, data = excluded.data, updated_at = now()`,
        [id, attachment.mimeType, attachment.byteSize, storageKey, thumbnailKey, json(attachment)]
      );
      attachments[id] = attachment;
    }
    // A deleted task can still be restored by the compact Undo journal. Keep only
    // those protected media rows until that short history expires. Removing
    // metadata does not unlink a file after COMMIT (see save()).
    const stale = existing.rows.filter((row) => !ids.includes(String(row.id)) && !protectedAttachmentIds.has(String(row.id)));
    const staleIds = stale.map((row) => String(row.id));
    if (staleIds.length) await client.query("delete from indus_attachments where id = any($1::text[])", [staleIds]);
    return stale.flatMap((row) => [row.storage_key, row.thumbnail_key]).filter(Boolean).map((key) => this.#safeMediaPath(key)).filter(Boolean);
  }

  async #writeMedia(storageKey, buffer) {
    const target = this.#safeMediaPath(storageKey);
    if (!target) throw new Error("Neveljaven ključ priloge.");
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(temp, buffer, { mode: 0o600 });
    await fsp.rename(temp, target);
  }
}

module.exports = { PostgresStore, StaleSnapshotError };
