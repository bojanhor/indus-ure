const http = require("http");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const { Readable, Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { execFile } = require("child_process");
const { promisify } = require("util");
const PDFDocument = require("pdfkit");
const { renderAppShell } = require("./app-shell");
const { backupCleanupIssue } = require("./backup-status");
const planningCalendar = require("./planning-calendar");
const workerAccess = require("./worker-access");
const { workerKmRateForUser, workerCommuteKmRateForUser } = require("./worker-billing-settings");
const lanAuth = require("./lan-auth");
const lanPasswordAttempts = lanAuth.createLimiter();
const { pruneExpiredSessions, prunePostgresAuth, prunePostgresAccessAttempts, startAuthMaintenance } = require("./auth-maintenance");
const absences = require("./absence-model");
const taskGroups = require("./task-groups");
const { createTaskGroupHttp, taskGroupRecord, newTaskGroupOwner } = require("./task-group-http");
const { createAbsenceHttp } = require("./absence-http");
const { createCalendarSyncStore } = require("./calendar-sync-store");
const { createGooglePlanningCalendar } = require("./google-planning-calendar");
const { createCalendarHttp } = require("./calendar-http");
const {
  isUsableTaxId,
  isStableClientId,
  normalizeStoredClient,
  normalizeClientContacts,
  normalizeTaxId,
  normalizeRegistryNumber,
  normalizedText
} = require("./client-identity");

const PORT = Number(process.env.PORT || 8123);
const HOST = process.env.HOST || "127.0.0.1";
const NODE_ENV = process.env.NODE_ENV || "development";
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
const root = __dirname;
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(root, "data");
const dbFile = path.join(dataDir, "db.json");
const appConfigStore = require("./app-config").createAppConfig({ file: path.join(NODE_ENV === "production" ? "/var/lib/indus-ure" : dataDir, "app-config.json") });
const config = () => appConfigStore.get();
const MEDIA_DIR = process.env.MEDIA_DIR ? path.resolve(process.env.MEDIA_DIR) : path.join(dataDir, "media");
const DATABASE_URL = process.env.DATABASE_URL || "";
// A deliberately separate, LAN-only browser test instance may use a password
// because Google's OAuth redirect cannot target a private-network IP address.
// This TEST login cannot run in production: it requires NODE_ENV=test plus
// the test opt-in. The separate production LAN support login is defined below.
const LOCAL_TEST_MODE = NODE_ENV === "test" && process.env.INDUS_URE_TEST_MODE === "true";
const TEST_LOCAL_LOGIN_PASSWORD = String(process.env.TEST_LOCAL_LOGIN_PASSWORD || "");
// A support login is deliberately narrower than the test instance: it is
// available only through the local Nginx proxy for the private LAN.  The Node
// process itself is bound to loopback, so a client cannot forge these proxy
// headers by connecting to the application directly.
const LAN_SUPPORT_LOGIN_RUNTIME = NODE_ENV === "production"
  || (NODE_ENV === "test" && process.env.INDUS_URE_LAN_SUPPORT_TEST_MODE === "true");
const LAN_SUPPORT_LOGIN_ENABLED = LAN_SUPPORT_LOGIN_RUNTIME && process.env.LAN_SUPPORT_LOGIN_ENABLED === "true";
const LAN_SUPPORT_LOGIN_PASSWORD = String(process.env.LAN_SUPPORT_LOGIN_PASSWORD || "");
const TEST_LOCAL_NETWORK = String(process.env.TEST_LOCAL_NETWORK || "192.168.50.");
const configuredBojanPassword = process.env.INITIAL_BOJAN_PASSWORD || "";
const configuredIbroPassword = process.env.INITIAL_IBRO_PASSWORD || "";
const initialBojanPassword = configuredBojanPassword || crypto.randomBytes(24).toString("hex");
const initialIbroPassword = configuredIbroPassword || crypto.randomBytes(24).toString("hex");
const resetUserPasswords = process.env.RESET_USER_PASSWORDS === "true";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || "";
// Stable only on this server; never returned to clients. A dedicated env value
// lets an operator rotate the audit source pseudonyms independently if needed.
const AUDIT_LOG_HMAC_KEY = String(process.env.AUDIT_LOG_HMAC_KEY || GOOGLE_CLIENT_SECRET || DATABASE_URL || crypto.randomBytes(32).toString("hex"));
// Bump this whenever the Google Workspace consent set changes. A stale Drive-only
// token must never be silently reused for creating Gmail drafts. It remains valid
// for Drive uploads, though: Drive attachment uploads must not be blocked merely
// because the optional Gmail consent was added later.
const GOOGLE_DRIVE_SCOPE_VERSION = 2;
const GOOGLE_DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const GOOGLE_GMAIL_COMPOSE_SCOPE = "https://www.googleapis.com/auth/gmail.compose";
const GOOGLE_DRIVE_TASKS_FOLDER_ID = String(process.env.GOOGLE_DRIVE_TASKS_FOLDER_ID || "").trim();
const GOOGLE_DRIVE_ATTACHMENTS_FOLDER_ID = String(process.env.GOOGLE_DRIVE_ATTACHMENTS_FOLDER_ID || "").trim();
const GOOGLE_DRIVE_OWNER_EMAIL = String(process.env.GOOGLE_DRIVE_OWNER_EMAIL || "bojan@indus.si").trim().toLowerCase();
// Public PRS records are published by AJPES through OPSI.  The endpoint and
// resource ID are deliberately fixed: this is a bounded server-side lookup,
// not a proxy capable of fetching an arbitrary user-supplied URL.
const OPSI_PRS_RESOURCE_ID = "beb70929-3d0d-41c6-9af2-25d525d906d3";
const OPSI_PRS_SEARCH_URL = "https://podatki.gov.si/api/3/action/datastore_search";
const AJPES_LOOKUP_TIMEOUT_MS = 8_000;
const INDUS_GOOGLE_APP_ID = "indus-ure-v1";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE_NAME = NODE_ENV === "production" ? "__Host-indus-ure" : "indus-ure-session";
const ALERT_SMTP_URL = String(process.env.ALERT_SMTP_URL || "").trim();
const ALERT_EMAIL_FROM = String(process.env.ALERT_EMAIL_FROM || "").trim();
const ALERT_EMAIL_TO = String(process.env.ALERT_EMAIL_TO || "bojan@indus.si").trim();
let MONITOR_INTERVAL_MS = config().monitor.intervalSeconds * 1000;
const OPERATIONAL_MONITOR_ENABLED = process.env.DISABLE_OPERATIONAL_MONITOR !== "true";
const ARCHIVE_RETENTION_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
// A normal delete is intentionally reversible. Keeping a short, fixed
// retention period avoids turning the trash into a second long-term archive.
let DELETED_TODO_RETENTION_DAYS = config().history.trashDays;
let DELETED_TODO_RETENTION_MS = DELETED_TODO_RETENTION_DAYS * 24 * 60 * 60 * 1000;
// A small, privacy-conscious activity trail is kept alongside application
// state. It is deliberately not a raw HTTP/request-body log: passwords,
// OAuth/session material and attachment contents must never reach it.
let AUDIT_LOG_RETENTION_DAYS = config().history.auditDays;
let AUDIT_LOG_RETENTION_MS = AUDIT_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
let AUDIT_LOG_MAX_EVENTS = config().history.auditMaxEvents;
// Undo is intentionally a short, ordered safety net. It keeps business-state
// snapshots only: sessions, OAuth credentials, notifications and attachment
// payloads never enter the journal.
let UNDO_JOURNAL_LIMIT = config().history.undoActions;
const UNDO_JOURNAL_SCHEMA_VERSION = 2;
const UNDO_MAX_PATCH_BYTES = 512 * 1024;
// A per-event version view is intentionally compact and separate from Undo.
// It lets the boss inspect prior form content without retaining file payloads.
let TODO_REVISION_HISTORY_LIMIT = config().history.eventVersions;
const TODO_REVISION_TEXT_LIMIT = 12_000;
const UNDO_ARRAY_SNAPSHOT_KEYS = [
  "todos", "absences", "taskGroups", "taskGroupMembers", "entries", "debts", "advances", "personalPurchases",
  "clients", "billingLocks", "payrolls", "clientBills", "settlementCorrections"
];
const UNDO_VALUE_SNAPSHOT_KEYS = ["settings", "calendarToken"];
let MONITOR_MAX_RSS_MB = config().monitor.maxRssMb;
let MONITOR_DISK_WARNING_PERCENT = config().monitor.diskWarningPercent;
let REPORT_PDF_MAX_TOTAL_BYTES = config().reports.pdfTotalMb * 1048576;
let REPORT_GMAIL_MAX_ATTACHMENT_BYTES = config().reports.gmailAttachmentMb * 1048576;
let REPORT_GMAIL_MAX_TOTAL_BYTES = config().reports.gmailTotalMb * 1048576;
// A direct browser navigation is more reliable than a fetch-to-Blob download
// on mobile Firefox.  The ticket contains no report data, expires quickly and
// is bound to the session that created it.
let CLIENT_REPORT_DOWNLOAD_TICKET_TTL_MS = config().reports.downloadTicketMinutes * 60000;
const MAX_CLIENT_REPORT_DOWNLOAD_TICKETS = 200;
const WORKER_DIGEST_RUN_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;
// A late time-entry report is kept independently of the ordinary daily
// summary.  A worker may still correct yesterday's entry; the correction is
// never silently lost and Bojan receives the exact before/after record.
const LATE_TIME_ENTRY_REPORT_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;
const LATE_TIME_ENTRY_REPORT_SENDING_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_LATE_TIME_ENTRY_REPORTS = 10_000;
let auditLogStoreReady = null;
let workerDigestStoreReady = null;
let auditLogStoreCleanupAt = 0;
let mutationQueue = Promise.resolve();
let activeUndoCapture = null;
let undoSystemLock = null;
let monitorTimer = null;
let alertTransport = null;
const monitorAlertCooldowns = new Map();
const testLoginFailures = new Map();
const auditLogCooldowns = new Map();
const clientReportDownloadTickets = new Map();
const todoSharePdfDownloadTickets = new Map();
let archiveRetentionCleanupLastAt = 0;
let archiveRetentionCleanupPromise = null;
let lateTimeEntryReportDeliveryScheduled = false;
const execFileAsync = promisify(execFile);

const TODO_STATUS_DEFINITIONS = Object.freeze({
  open: { label: "Čaka", googleColorId: "8" },
  in_progress: { label: "V teku", googleColorId: "9" },
  execution: { label: "Zaklju\u010deno", googleColorId: "10" },
  order: { label: "Naro\u010di-projekt", googleColorId: "6" },
  order_car: { label: "Naroči Avto", googleColorId: "6" },
  order_warehouse: { label: "Naroči Sklad.", googleColorId: "6" },
  add_to_car: { label: "Dodaj v avto", googleColorId: "4" },
  // Keep the legacy ID intact: existing tasks become the distinct "Vrne naj"
  // state without a data migration.
  return_and_bill: { label: "Vrne naj", googleColorId: "4" },
  // A separate, darker orange settlement status. Keeping it in the server
  // registry makes validation and the read-only ICS calendar consistent.
  bill: { label: "Poračunaj", googleColorId: "6" },
  // Do not rename the old ID; only remove its legacy visual prefix.
  return: { label: "Vrni", googleColorId: "3" },
  meal: { label: "Malica", googleColorId: "5" },
  internal: { label: "Razno/Interno", googleColorId: "5" },
  drive: { label: "Vožnja", googleColorId: "7" },
  purchase: { label: "Nabava", googleColorId: "6" },
  note: { label: "Zapisek", googleColorId: "7" },
  material: { label: "Material", googleColorId: "7" }
});
const TODO_STATUSES = new Set(Object.keys(TODO_STATUS_DEFINITIONS));
const TIME_ENTRY_TODO_STATUSES = new Set(["execution", "meal", "drive", "purchase"]);
// An allowlist keeps time entries, delivery-only material and notes from
// accidentally becoming source projects. Covered against the browser list.
const PROJECT_HOURS_SOURCE_STATUSES = new Set(["open", "in_progress", "internal", "order", "order_car", "order_warehouse", "add_to_car", "return", "return_and_bill"]);
const ORDER_TODO_STATUSES = new Set(["order", "order_car", "order_warehouse"]);
const TODO_VEHICLES = new Set(["personal", "van"]);

function todoVehicle(value) {
  const vehicle = String(value || "");
  return TODO_VEHICLES.has(vehicle) ? vehicle : "personal";
}

const MAX_TODO_IMAGE_DATA_LENGTH = 700_000;
const MAX_TODO_PDF_DATA_LENGTH = 2_100_000;
const MAX_TODO_ATTACHMENTS_DATA_LENGTH = 5_000_000;
// Server-stored image/video attachments contain only metadata in the task
// record, so a field visit can safely keep a substantial photo set. Keep
// this in sync with the form limit in index.html.
// Storage safety ceiling: lowering the UI limit must never truncate saved files.
const MAX_TODO_ATTACHMENTS = 200;
const MAX_TODO_THUMBNAIL_DATA_LENGTH = 100_000;
// Video is streamed to the application's private media storage. Keep a finite
// limit so a slow or malicious upload cannot exhaust the server disk.
let MAX_VIDEO_BYTES = config().uploads.videoMaxMb * 1048576;
// Photos are streamed directly to the server and converted there. This keeps
// HEIC/HEIF usable even where the browser cannot decode it, while the saved
// JPEG remains small enough for the editor and report viewer.
let MAX_TODO_IMAGE_BYTES = config().uploads.imageMaxMb * 1048576;
let TODO_IMAGE_DISPLAY_MAX_SIDE = config().uploads.imageDisplayMaxSide;
let TODO_IMAGE_THUMBNAIL_MAX_SIDE = config().uploads.imageThumbnailMaxSide;
let TODO_IMAGE_PROCESS_TIMEOUT_MS = config().uploads.imageProcessTimeoutSeconds * 1000;
const IMAGE_PROCESSOR = String(process.env.INDUS_IMAGE_PROCESSOR || "vips").trim() || "vips";
let PENDING_ATTACHMENT_TTL_MS = config().uploads.pendingHours * 3600000;
const TODO_CREATE_RECEIPT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_TODO_CREATE_RECEIPTS = 10_000;

const { validImageDataUrl, validPdfDataUrl, validTodoAttachmentDataUrl, validTodoThumbnailDataUrl, limitTodoAttachmentsData, validTodoAttachmentId, validGoogleDriveId, googleDriveFileInfo, googleWorkspaceFileInfo, googleDriveDefaultName, cleanTodoDriveFiles, stampTodoDriveFiles, todoAttachmentContentId, pendingAttachmentMap, storeTodoAttachments, attachmentApiUrl, hydrateTodoAttachments } = require("./attachment-model").createAttachmentModel({
  MAX_TODO_IMAGE_DATA_LENGTH, MAX_TODO_PDF_DATA_LENGTH, MAX_TODO_ATTACHMENTS_DATA_LENGTH, MAX_TODO_THUMBNAIL_DATA_LENGTH, MAX_TODO_ATTACHMENTS, canManageTodo
});

const CLIENT_REFERENCE_MIGRATIONS = Object.freeze([
  Object.freeze({
    from: "GOSTINSTVO IN TURIZEM ANA KEPIC S.P.",
    to: "tina petrnel sp"
  })
]);

function clientIdentityTexts(client = {}) {
  return [client.clientId, client.id, client.name, client.search, client.taxId, client.registryNumber]
    .map(normalizedText)
    .filter(Boolean);
}

function clientMatchesReference(item, client) {
  if (!item || !client?.clientId) return false;
  const referenceId = String(item.clientId || "").trim();
  // Older rows can still contain a tax number, alias, or imported name in
  // `clientId`. Treat all recorded identities as a match so a client merge
  // cannot delete its source record while leaving legacy references orphaned.
  if (referenceId) return clientIdentityTexts(client).includes(normalizedText(referenceId));
  const referenceText = normalizedText(item.client || item.clientName || "");
  return Boolean(referenceText && clientIdentityTexts(client).includes(referenceText));
}

function migrationClientText(value) {
  // The business name may be stored as `s.p.`, `sp`, or with extra spacing.
  // This normalization is used only by the explicit migration list above.
  return normalizedText(value).replace(/[\s._,\-/]+/g, "");
}

function clientByMigrationText(clients, value) {
  const wanted = migrationClientText(value);
  if (!wanted) return null;
  return (clients || []).find((client) => clientIdentityTexts(client).some((text) => migrationClientText(text) === wanted)) || null;
}

function cleanTodoClientContactIds(value) {
  const source = Array.isArray(value) ? value : [];
  return [...new Set(source
    .map((id) => String(id || "").trim())
    .filter(isStableClientId))]
    .slice(0, 12);
}

function cleanTodoClientContactSnapshots(value) {
  return (Array.isArray(value) ? value : [])
    .map((contact) => ({
      name: String(contact?.name || contact?.contact || "").trim().replace(/\s+/g, " ").slice(0, 160),
      phone: String(contact?.phone || contact?.number || "").trim().replace(/\s+/g, " ").slice(0, 80),
      ...(String(contact?.email || "").trim() ? { email: String(contact.email).trim().slice(0, 254) } : {})
    }))
    .filter((contact) => contact.phone || contact.email)
    .slice(0, 12);
}

function contactPhoneKey(value) {
  return String(value || "").replace(/[^0-9+]/g, "");
}

function todoClientContactSelection(client, contactIds, legacyContacts = []) {
  const selectedIds = cleanTodoClientContactIds(contactIds);
  const available = normalizeClientContacts(client?.contacts, client?.phone);
  const byId = new Map(available.map((contact) => [contact.id, contact]));
  const invalidContactIds = selectedIds.filter((id) => !byId.has(id));
  let resolvedIds = selectedIds.filter((id) => byId.has(id));
  let invalidLegacyContacts = 0;
  if (!resolvedIds.length && !selectedIds.length && legacyContacts.length) {
    for (const requested of cleanTodoClientContactSnapshots(legacyContacts)) {
      const phone = contactPhoneKey(requested.phone);
      const match = available.find((contact) => (phone ? contactPhoneKey(contact.phone) === phone : normalizedText(contact.email) === normalizedText(requested.email))
        && (!requested.name || normalizedText(contact.name) === normalizedText(requested.name)));
      if (!match) {
        invalidLegacyContacts += 1;
        continue;
      }
      if (!resolvedIds.includes(match.id)) resolvedIds.push(match.id);
    }
  }
  return {
    clientContactIds: resolvedIds,
    clientContacts: resolvedIds.map((id) => byId.get(id)).filter(Boolean).map((contact) => ({ ...contact })),
    invalidContactIds,
    invalidLegacyContacts
  };
}

function applyTodoClientContactSelection(db, todo, { strict = false } = {}) {
  const requestedIds = cleanTodoClientContactIds(todo.clientContactIds);
  const legacyContacts = cleanTodoClientContactSnapshots(todo.clientContacts);
  const hasSelection = requestedIds.length || legacyContacts.length;
  const client = (db.clients || []).find((item) => String(item.clientId || item.id || "") === String(todo.clientId || "")) || null;
  if (!client) {
    if (strict && hasSelection) return { error: "Kontakt se lahko izbere samo pri izbrani stranki." };
    return { todo: { ...todo, clientContactIds: [], clientContacts: [] }, error: "" };
  }
  const selection = todoClientContactSelection(client, requestedIds, legacyContacts);
  if (strict && (selection.invalidContactIds.length || selection.invalidLegacyContacts)) {
    return { error: "Izbrani kontakt ne pripada izbrani stranki." };
  }
  return {
    todo: {
      ...todo,
      clientContactIds: selection.clientContactIds,
      clientContacts: selection.clientContacts
    },
    error: ""
  };
}

function clientContactMatchKey(contact = {}) {
  return `${normalizedText(contact.name || contact.contact || "")}\u0000${contactPhoneKey(contact.phone || contact.number || "")}\u0000${normalizedText(contact.email)}`;
}

function mergeMigratedClientContacts(sourceClient, targetClient) {
  const sourceContacts = normalizeClientContacts(sourceClient?.contacts, sourceClient?.phone);
  const mergedContacts = normalizeClientContacts(targetClient?.contacts, targetClient?.phone).map((contact) => ({ ...contact }));
  const contactIdMap = new Map();
  for (const sourceContact of sourceContacts) {
    const sourcePhone = contactPhoneKey(sourceContact.phone);
    const matching = mergedContacts.find((contact) => contact.id === sourceContact.id)
      || mergedContacts.find((contact) => clientContactMatchKey(contact) === clientContactMatchKey(sourceContact))
      || (sourcePhone ? mergedContacts.find((contact) => contactPhoneKey(contact.phone) === sourcePhone) : null)
      || (sourceContact.email ? mergedContacts.find(contact => normalizedText(contact.email) === normalizedText(sourceContact.email)) : null);
    if (matching) {
      if (!matching.phone && sourceContact.phone) matching.phone = sourceContact.phone;
      if (!matching.email && sourceContact.email) matching.email = sourceContact.email;
      contactIdMap.set(sourceContact.id, matching.id);
      continue;
    }
    const id = mergedContacts.some((contact) => contact.id === sourceContact.id) ? crypto.randomUUID() : sourceContact.id;
    mergedContacts.push({ ...sourceContact, id });
    contactIdMap.set(sourceContact.id, id);
  }
  const contacts = normalizeClientContacts(mergedContacts);
  const before = JSON.stringify({ contacts: targetClient.contacts || [], phone: targetClient.phone || "" });
  targetClient.contacts = contacts;
  targetClient.phone = contacts.find(contact => contact.phone)?.phone || "";
  return { contactIdMap, changed: before !== JSON.stringify({ contacts: targetClient.contacts, phone: targetClient.phone }) };
}

function rerouteClientReference(item, fromClient, toClient, contactIdMap = new Map()) {
  if (!clientMatchesReference(item, fromClient)) return false;
  item.clientId = toClient.clientId;
  if (Object.hasOwn(item, "client") || item.client) item.client = toClient.name;
  if (Object.hasOwn(item, "clientName") || item.clientName) item.clientName = toClient.name;
  if (Array.isArray(item.clientContactIds)) {
    item.clientContactIds = cleanTodoClientContactIds(item.clientContactIds.map((id) => contactIdMap.get(String(id)) || id));
  }
  if (Array.isArray(item.clientContacts)) {
    item.clientContacts = item.clientContacts.map((contact) => ({
      ...contact,
      id: contactIdMap.get(String(contact?.id || "")) || contact?.id || ""
    }));
  }
  return true;
}

// Explicit, one-off client merges. They are deliberately idempotent: no record
// is changed until both exact client identities exist, and after the source is
// removed a later boot is a no-op. This lets a release safely repair a restored
// database too, without relying on an SSH-only manual SQL command.
function applyClientReferenceMigrations(db) {
  let changed = false;
  const applied = [];
  for (const migration of CLIENT_REFERENCE_MIGRATIONS) {
    const source = clientByMigrationText(db.clients, migration.from);
    const target = clientByMigrationText(db.clients, migration.to);
    if (!source || !target || source.clientId === target.clientId) continue;
    // Preserve selected people on historical tasks before deleting the source
    // client: contacts either keep their UUID or are mapped to the equivalent
    // target contact by name/phone.
    const contactMerge = mergeMigratedClientContacts(source, target);
    let references = 0;
    for (const item of db.todos || []) if (rerouteClientReference(item, source, target, contactMerge.contactIdMap)) references += 1;
    for (const item of db.entries || []) if (rerouteClientReference(item, source, target, contactMerge.contactIdMap)) references += 1;
    for (const bill of db.clientBills || []) if (rerouteClientReference(bill, source, target, contactMerge.contactIdMap)) references += 1;
    for (const payroll of db.payrolls || []) {
      for (const line of payroll?.lines || []) {
        if (!clientMatchesReference(line, source)) continue;
        line.clientId = target.clientId;
        line.client = target.name;
        references += 1;
      }
    }
    db.clients = (db.clients || []).filter((client) => client.clientId !== source.clientId);
    changed = true;
    applied.push({ fromClientId: source.clientId, toClientId: target.clientId, references, contactsMerged: contactMerge.changed });
  }
  return { changed, applied };
}

function activeClientTodoReferences(db, client) {
  return (db.todos || []).filter((todo) => !todo.archivedAt && clientMatchesReference(todo, client));
}

function activeClientEntryReferences(db, client) {
  // `entries` are legacy calendar records. They have no archive marker, so an
  // open or unbilled record is still a live reference that must not be orphaned.
  return (db.entries || []).filter((entry) => !entry.archivedAt && entry.status !== "billed" && clientMatchesReference(entry, client));
}

function clientDeletionBlocker(db, clientId) {
  const id = String(clientId || "").trim();
  const client = (db.clients || []).find((item) => String(item.clientId || item.id || "") === id) || null;
  if (!client) return { client: null, error: "Stranka ne obstaja.", status: 404, activeTodoIds: [], activeEntryIds: [] };
  const activeTodos = activeClientTodoReferences(db, client);
  const activeEntries = activeClientEntryReferences(db, client);
  if (activeTodos.length || activeEntries.length) {
    return {
      client,
      error: `Stranke ni mogo\u010de izbrisati, dokler ima ${activeTodos.length + activeEntries.length} aktivnih dogodkov.`,
      status: 409,
      activeTodoIds: activeTodos.map((item) => String(item.id || "")).filter(Boolean),
      activeEntryIds: activeEntries.map((item) => String(item.id || "")).filter(Boolean)
    };
  }
  return { client, error: "", status: 200, activeTodoIds: [], activeEntryIds: [] };
}

function deleteClientIfSafe(db, clientId) {
  const blocker = clientDeletionBlocker(db, clientId);
  if (blocker.error) return { ...blocker, deleted: false };
  db.clients = (db.clients || []).filter((client) => client.clientId !== blocker.client.clientId);
  return { ...blocker, deleted: true };
}

function canDeleteClient(user) {
  return user?.role === "boss";
}

function pruneUnusedAdHocClients(db) {
  const used = new Set();
  for (const item of [...(db.todos || []), ...(db.entries || [])]) {
    const clientId = String(item?.clientId || "").trim();
    const clientName = String(item?.client || "").trim().toLowerCase();
    if (clientId) used.add(`id:${clientId}`);
    if (clientName) used.add(`name:${clientName}`);
  }
  const previous = Array.isArray(db.clients) ? db.clients : [];
  const retained = previous.filter((client) => {
    if (client?.source !== "ad-hoc") return true;
    const clientId = String(client.clientId || client.id || "").trim();
    const names = [client.name, client.search].map((value) => String(value || "").trim().toLowerCase()).filter(Boolean);
    return (clientId && used.has(`id:${clientId}`)) || names.some((name) => used.has(`name:${name}`));
  });
  if (retained.length === previous.length) return false;
  db.clients = retained;
  return true;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.pbkdf2Sync(String(password), salt, 120000, 32, "sha256").toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored) return false;
  if (!stored.includes(":")) return String(password) === String(stored);
  const [salt, hash] = stored.split(":");
  return hashPassword(password, salt) === `${salt}:${hash}`;
}

function configuredPasswordForUser(id) {
  if (id === "bojan") return configuredBojanPassword;
  if (id === "ibro") return configuredIbroPassword;
  return "";
}

function googleReady() {
  return Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
}

const defaultUsers = {
  bojan: {
    id: "bojan",
    email: "bojan@indus.si",
    name: "Bojan",
    role: "boss",
    passwordHash: hashPassword(initialBojanPassword),
    avatar: "",
    active: true,
    employmentType: "contractor",
    timeEntryForIds: ["bojan"]
  },
  ibro: {
    id: "ibro",
    email: "ibrahim.etemaj04@gmail.com",
    name: "Ibro",
    role: "worker",
    passwordHash: hashPassword(initialIbroPassword),
    avatar: "",
    active: true,
    employmentType: "contractor",
    timeEntryForIds: ["ibro"]
  }
};

const pendingGoogleLogins = new Map();
const pendingGoogleConnections = new Map();
let ENTRY_EDIT_LOCK_TTL_MS = config().locks.leaseSeconds * 1000;
const TODO_COMPLETION_REQUEST_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const entryEditLocks = new Map();
let TODO_EDIT_LOCK_TTL_MS = config().locks.leaseSeconds * 1000;
const todoEditLocks = new Map();
const todoHandovers = new (require("./edit-handover").EditHandover)();

function allowedGoogleUsers(db) {
  return Object.values(db.users || {}).filter((user) => user.email && user.active !== false);
}

function userByEmail(db, email) {
  const normalized = String(email || "").toLowerCase();
  return allowedGoogleUsers(db).find((user) => String(user.email || "").toLowerCase() === normalized);
}

function sessionTokenHash(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

// An address in the directory (or a connected Drive account) is not evidence
// of how this particular user signed in. Legacy unmarked sessions stay valid
// for Ure, but cannot be treated as Google sessions.
function googleSignedIn(session, user) {
  return Boolean(user?.id && user.active !== false && session?.userId === user.id
    && session.expiresAt > Date.now() && session.authMethod === "google"
    && session.googleLoginEmail && session.googleLoginEmail === String(user.email || "").toLowerCase());
}

function createSession(db, userId, now = Date.now()) {
  const token = crypto.randomBytes(32).toString("hex");
  if (!db.sessions || typeof db.sessions !== "object" || Array.isArray(db.sessions)) db.sessions = {};
  pruneExpiredSessions(db.sessions, now);
  db.sessions[sessionTokenHash(token)] = {
    userId,
    expiresAt: now + SESSION_TTL_MS,
    csrfToken: crypto.randomBytes(24).toString("hex")
  };
  return token;
}

function localTestRequestAllowed(req) {
  const remoteAddress = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
  return remoteAddress === "127.0.0.1" || remoteAddress === "::1" || (TEST_LOCAL_NETWORK === "192.168.50." && remoteAddress.startsWith(TEST_LOCAL_NETWORK));
}

function lanSupportRequestAllowed(req) {
  return Boolean(lanAuth.lanAddress(req, TEST_LOCAL_NETWORK));
}

function lanPasswordLoginEnabled(req) {
  return LAN_SUPPORT_LOGIN_ENABLED && lanSupportRequestAllowed(req)
    && (NODE_ENV !== "production" || req.socket.encrypted || req.headers["x-forwarded-proto"] === "https");
}

function lanSupportLoginEnabled(req) {
  return LAN_SUPPORT_LOGIN_ENABLED
    && LAN_SUPPORT_LOGIN_PASSWORD.length >= 24
    && lanSupportRequestAllowed(req);
}

function localTestLoginEnabled(req) {
  return (LOCAL_TEST_MODE && TEST_LOCAL_LOGIN_PASSWORD.length >= 16 && localTestRequestAllowed(req))
    || lanSupportLoginEnabled(req);
}

function localTestLoginKey(req) {
  return lanAuth.lanAddress(req, TEST_LOCAL_NETWORK) || String(req.socket?.remoteAddress || "unknown").replace(/^::ffff:/, "");
}

function localTestLoginRateAllowed(req, now = Date.now()) {
  const key = localTestLoginKey(req);
  const attempts = (testLoginFailures.get(key) || []).filter((at) => now - at < 10 * 60_000);
  testLoginFailures.set(key, attempts);
  return attempts.length < 6;
}

function recordLocalTestLoginFailure(req, now = Date.now()) {
  const key = localTestLoginKey(req);
  const attempts = (testLoginFailures.get(key) || []).filter((at) => now - at < 10 * 60_000);
  attempts.push(now);
  testLoginFailures.set(key, attempts);
}

function clearLocalTestLoginFailures(req) {
  testLoginFailures.delete(localTestLoginKey(req));
}

function validLocalTestPassword(value) {
  const received = Buffer.from(String(value || ""));
  const expected = Buffer.from(TEST_LOCAL_LOGIN_PASSWORD);
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

function validLanSupportPassword(value) {
  const received = Buffer.from(String(value || ""));
  const expected = Buffer.from(LAN_SUPPORT_LOGIN_PASSWORD);
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

function validLocalLoginPassword(req, value) {
  return lanSupportLoginEnabled(req) ? validLanSupportPassword(value) : validLocalTestPassword(value);
}
function sessionForToken(db, token, now = Date.now()) {
  if (!token) return null;
  const session = db.sessions?.[sessionTokenHash(token)];
  if (!session || Number(session.expiresAt) <= now) return null;
  return session;
}

function revokeSession(db, token) {
  if (!token || !db.sessions) return false;
  return delete db.sessions[sessionTokenHash(token)];
}

function requestCookies(req) {
  return Object.fromEntries(String(req.headers.cookie || "").split(";").map((part) => {
    const separator = part.indexOf("=");
    if (separator < 0) return ["", ""];
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    try { return [key, decodeURIComponent(value)]; } catch { return [key, ""]; }
  }).filter(([key]) => key));
}

function sessionCookieValue(req) {
  return requestCookies(req)[SESSION_COOKIE_NAME] || "";
}

function setSessionCookie(req, res, token) {
  const secure = NODE_ENV === "production" || String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (secure) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(req, res) {
  const secure = NODE_ENV === "production" || String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
  const parts = [`${SESSION_COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function isUnsafeRequest(req) {
  return !["GET", "HEAD", "OPTIONS"].includes(String(req.method || "GET").toUpperCase());
}

function validCsrf(req, session) {
  if (!isUnsafeRequest(req)) return true;
  const actual = String(req.headers["x-csrf-token"] || "");
  const expected = String(session?.csrfToken || "");
  if (!actual || !expected || actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function normalizeGoogleState(value) {
  const source = value && typeof value === "object" ? value : {};
  const state = {
    tokens: source.tokens || null,
    connectedAt: String(source.connectedAt || ""),
    driveScopeVersion: Number(source.driveScopeVersion || 0)
  };
  let changed = JSON.stringify(source) !== JSON.stringify(state);
  const legacyCalendarConnection = Number(source.scopeVersion || 0) !== 0
    || Boolean(source.calendarId || source.calendarName || source.archiveCalendarId || source.archiveCalendarName || source.syncToken);
  if (legacyCalendarConnection) {
    state.tokens = null;
    state.connectedAt = "";
    state.driveScopeVersion = 0;
    changed = true;
  }

  return { state, changed };
}
const AUDIT_LOG_PRIVATE_KEY = /(?:password|passwd|token|secret|cookie|authorization|credential|csrf|email|e-mail|dataurl|base64|^bytes$|^content$|^body$|^raw$|^binary$)/i;

function cleanAuditLogText(value, max = 180) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function auditLogTextLooksSensitive(value) {
  const text = String(value || "");
  return /@|^data:[^,]+;base64,|(?:bearer\s+|eyJ[a-zA-Z0-9_-]{8,}\.)|\b(?:password|passwd|token|secret|cookie|authorization|credential|csrf)\b/i.test(text);
}

function cleanAuditActorName(value, fallback = "system") {
  const text = cleanAuditLogText(value, 120);
  return text && !auditLogTextLooksSensitive(text) ? text : fallback;
}

function cleanAuditTargetId(value) {
  const text = cleanAuditLogText(value, 160);
  return auditLogTextLooksSensitive(text) ? "[redacted]" : text;
}

function auditLogKeyIsPrivate(key) {
  const normalized = String(key || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (AUDIT_LOG_PRIVATE_KEY.test(normalized)) return true;
  if (/(attachment|photo|file|image|video).*(data|content|bytes|base64|binary|body)/.test(normalized)) return true;
  return /^(access|refresh|id)?token$/.test(normalized);
}

function sanitizeAuditLogValue(value, key = "", depth = 0) {
  if (auditLogKeyIsPrivate(key)) return "[redacted]";
  if (depth > 3) return "[truncated]";
  if (value == null) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const text = cleanAuditLogText(value, 360);
    if (auditLogTextLooksSensitive(text)) return "[redacted]";
    return text;
  }
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeAuditLogValue(item, key, depth + 1));
  if (typeof value === "object") {
    const safe = {};
    for (const [childKey, childValue] of Object.entries(value).slice(0, 30)) {
      safe[cleanAuditLogText(childKey, 80) || "field"] = sanitizeAuditLogValue(childValue, childKey, depth + 1);
    }
    return safe;
  }
  return cleanAuditLogText(value, 180);
}

function auditLogTimestamp(value, fallback = 0) {
  const direct = value instanceof Date ? value.getTime() : (typeof value === "number" ? value : NaN);
  if (Number.isFinite(direct)) return direct;
  const timestamp = Date.parse(String(value || ""));
  return Number.isFinite(timestamp) ? timestamp : fallback;
}

function auditLogSeverity(value) {
  const severity = String(value || "info").toLowerCase();
  if (["info", "warning", "error", "security"].includes(severity)) return severity;
  return severity === "critical" ? "error" : "info";
}

function normalizedAuditLogEvent(raw, users = {}, now = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const timestamp = auditLogTimestamp(raw.createdAt || raw.occurredAt || raw.at, 0);
  if (!timestamp || timestamp < now - AUDIT_LOG_RETENTION_MS || timestamp > now + 5 * 60_000) return null;
  const actor = raw.actor && typeof raw.actor === "object" ? raw.actor : {};
  const actorId = cleanAuditLogText(raw.actorId || actor.id || raw.by || "system", 120) || "system";
  const actorName = cleanAuditActorName(raw.actorName || actor.name || raw.byName || users?.[actorId]?.name || actorId, actorId);
  const action = cleanAuditLogText(raw.action || raw.title || "unknown", 160) || "unknown";
  const targetType = cleanAuditLogText(raw.targetType || raw.context?.targetType || "", 80);
  const targetId = cleanAuditTargetId(raw.targetId || raw.context?.targetId || "");
  const sourceContext = raw.context !== undefined ? raw.context : (raw.details !== undefined ? raw.details : {});
  const context = sanitizeAuditLogValue(sourceContext, "context") || {};
  return {
    id: /^[a-zA-Z0-9_-]{8,128}$/.test(String(raw.id || "")) ? String(raw.id) : crypto.randomUUID(),
    createdAt: new Date(timestamp).toISOString(),
    occurredAt: new Date(timestamp).toISOString(),
    actorId,
    actorName,
    actor: { id: actorId, name: actorName },
    action,
    targetType,
    targetId,
    severity: auditLogSeverity(raw.severity),
    context: typeof context === "object" && !Array.isArray(context) ? context : { value: context }
  };
}

function purgeExpiredAuditLog(db, now = Date.now()) {
  if (!db || typeof db !== "object" || !Array.isArray(db.auditLog)) return 0;
  const current = Number(now instanceof Date ? now.getTime() : now);
  const cutoff = (Number.isFinite(current) ? current : Date.now()) - AUDIT_LOG_RETENTION_MS;
  const before = db.auditLog.length;
  db.auditLog = db.auditLog.filter((event) => auditLogTimestamp(event?.createdAt || event?.occurredAt || event?.at, 0) >= cutoff);
  return before - db.auditLog.length;
}

function normalizeAuditLog(raw, users = {}, now = Date.now()) {
  const values = Array.isArray(raw) ? raw : [];
  const normalized = values
    .map((event) => normalizedAuditLogEvent(event, users, now))
    .filter(Boolean)
    .sort((left, right) => auditLogTimestamp(right.createdAt) - auditLogTimestamp(left.createdAt))
    .slice(0, AUDIT_LOG_MAX_EVENTS);
  return normalized;
}

function buildAuditLogEvent({ actor = null, action = "", targetType = "", targetId = "", details, context, severity = "info", occurredAt } = {}, users = {}) {
  const actorId = cleanAuditLogText(actor?.id || actor?.actorId || "system", 120) || "system";
  const actorName = cleanAuditActorName(actor?.name || actor?.actorName || users?.[actorId]?.name || actorId, actorId);
  const createdAt = new Date(auditLogTimestamp(occurredAt, Date.now())).toISOString();
  return normalizedAuditLogEvent({
    id: crypto.randomUUID(),
    createdAt,
    actorId,
    actorName,
    action,
    targetType,
    targetId,
    severity,
    context: context !== undefined ? context : details
  }, users, Date.now());
}

function recordAuditLog(db, input = {}) {
  if (!db || typeof db !== "object") return null;
  if (!Array.isArray(db.auditLog)) db.auditLog = [];
  purgeExpiredAuditLog(db);
  const event = buildAuditLogEvent(input, db.users || {});
  if (!event) return null;
  db.auditLog.unshift(event);
  if (db.auditLog.length > AUDIT_LOG_MAX_EVENTS) db.auditLog.length = AUDIT_LOG_MAX_EVENTS;
  return JSON.parse(JSON.stringify(event));
}

function auditLogRelatedUserIds(event) {
  const related = new Set([String(event?.actorId || "")]);
  const context = event?.context && typeof event.context === "object" ? event.context : {};
  for (const key of ["userId", "workerId", "assigneeId", "createdBy", "updatedBy", "person"]) {
    if (context[key]) related.add(String(context[key]));
  }
  for (const key of ["assigneeIds", "userIds", "workerIds"]) {
    for (const id of Array.isArray(context[key]) ? context[key] : []) related.add(String(id));
  }
  return related;
}

function visibleAuditLogForUser(db, user) {
  if (!user) return [];
  const events = Array.isArray(db?.auditLog) ? db.auditLog : [];
  const actorId = String(user.id || "");
  return events
    .filter((event) => user.role === "boss" || auditLogRelatedUserIds(event).has(actorId))
    .sort((left, right) => auditLogTimestamp(right.createdAt) - auditLogTimestamp(left.createdAt))
    .map((event) => JSON.parse(JSON.stringify(event)));
}

function auditRequestSource(req) {
  const peer = String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "");
  const isLoopback = peer === "127.0.0.1" || peer === "::1";
  // Trust a proxy-supplied address only from the local Nginx hop. X-Real-IP is
  // a single value, unlike a user-controlled forwarding chain.
  const proxySource = isLoopback ? String(req?.headers?.["x-real-ip"] || "").trim().replace(/^::ffff:/, "") : "";
  const source = cleanAuditLogText(proxySource || peer || "unknown", 80) || "unknown";
  if (source === "unknown") return source;
  // HMAC keeps the same source correlatable for incident response while making
  // the database value unusable as a raw IP address or a reversible hash.
  return `source-${crypto.createHmac("sha256", AUDIT_LOG_HMAC_KEY).update(source).digest("hex").slice(0, 16)}`;
}

function auditRoute(pathname) {
  return String(pathname || "")
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "/:id")
    .replace(/\/[a-f0-9]{32,}/gi, "/:id")
    .replace(/\/(?:[A-Za-z0-9_-]{36,})/g, "/:id")
    .slice(0, 180);
}

function auditTargetFromPath(pathname) {
  const parts = String(pathname || "").split("/").filter(Boolean);
  const resources = {
    todos: "todo",
    entries: "entry",
    clients: "client",
    payrolls: "payroll",
    "client-bills": "client_bill",
    attachments: "attachment"
  };
  const index = parts.findIndex((part) => Object.hasOwn(resources, part));
  if (index < 0) return { targetType: "", targetId: "" };
  return {
    targetType: resources[parts[index]],
    targetId: cleanAuditTargetId(parts[index + 1] || "")
  };
}

function shouldAuditApiRequest(req, url, statusCode) {
  const pathname = String(url?.pathname || "");
  const status = Number(statusCode || 0);
  if (pathname === "/api/health" || pathname === "/api/test-mode") return false;
  if (pathname === "/api/audit-log" && status < 400) return false;
  if ([401, 403, 429].includes(status) || status >= 500) return true;
  if (!isUnsafeRequest(req)) return false;
  return !/^\/api\/(?:sync|sync-state|todos\/[^/]+\/lock|entries\/[^/]+\/lock)$/.test(pathname);
}

function scheduleAuditLog(input, { dedupeMs = 0 } = {}) {
  const event = { ...input };
  const fingerprint = `${event.action || ""}|${event.severity || ""}|${event.context?.source || ""}|${event.context?.route || ""}`;
  if (dedupeMs > 0) {
    const now = Date.now();
    const last = auditLogCooldowns.get(fingerprint);
    if (last && now - last.at < dedupeMs) return;
    const keepMs = event.action === "system.operational_alert" ? maxAlertCooldownMs : dedupeMs;
    auditLogCooldowns.set(fingerprint, { at: now, expiresAt: now + keepMs });
  }
  if (DATABASE_URL) {
    appendAuditLogToPostgres(event).catch((error) => console.error(`Revizijskega zapisa ni bilo mogoče shraniti: ${error.message || error}`));
    return;
  }
  runSerializedWork(async () => {
    const db = await readDbAsync();
    recordAuditLog(db, event);
    await writeDbAsync(db);
  }).catch((error) => console.error(`Revizijskega zapisa ni bilo mogoče shraniti: ${error.message || error}`));
}

function attachApiAuditTrail(req, res, url) {
  if (req.indusAuditTrailAttached) return;
  req.indusAuditTrailAttached = true;
  res.once("finish", () => {
    const status = Number(res.statusCode || 0);
    if (!shouldAuditApiRequest(req, url, status)) return;
    const target = auditTargetFromPath(url.pathname);
    const denied = [401, 403, 429].includes(status);
    const failed = status >= 500;
    scheduleAuditLog({
      actor: req.indusSessionUser || { id: denied ? "anonymous" : "system", name: denied ? "Neznan uporabnik" : "Sistem" },
      action: denied || failed ? `security.request.${status}` : `api.${String(req.method || "GET").toLowerCase()}`,
      targetType: target.targetType,
      targetId: target.targetId,
      severity: failed ? "error" : (denied ? "security" : "info"),
      context: {
        route: auditRoute(url.pathname),
        method: String(req.method || "GET").toUpperCase(),
        status,
        source: auditRequestSource(req)
      }
    }, { dedupeMs: denied || failed ? 2 * 60_000 : 0 });
  });
}

function workerDigestRunKey(workerId, date) {
  const userId = cleanUserId(workerId);
  const reportDate = isDateKey(date) ? String(date) : "";
  return userId && reportDate ? `${userId}:${reportDate}` : "";
}

function normalizeWorkerDigestRuns(input, now = Date.now()) {
  const oldest = now - WORKER_DIGEST_RUN_RETENTION_MS;
  const seen = new Set();
  return (Array.isArray(input) ? input : [])
    .map((item) => {
      const workerId = cleanUserId(item?.workerId);
      const date = isDateKey(item?.date) ? String(item.date) : "";
      const key = workerDigestRunKey(workerId, date);
      const sentAt = String(item?.sentAt || "");
      const sentAtMs = Date.parse(sentAt);
      const recipientEmail = String(item?.recipientEmail || "").trim().toLowerCase();
      if (!key || !Number.isFinite(sentAtMs) || sentAtMs < oldest || !validEmailAddress(recipientEmail) || seen.has(key)) return null;
      seen.add(key);
      return {
        key,
        workerId,
        date,
        recipientEmail,
        messageId: String(item?.messageId || "").trim().slice(0, 300),
        lineCount: Math.max(0, Math.min(10_000, Math.round(Number(item?.lineCount || 0)))),
        warningCount: Math.max(0, Math.min(10_000, Math.round(Number(item?.warningCount || 0)))),
        sentAt
      };
    })
    .filter(Boolean)
    .sort((left, right) => String(right.sentAt).localeCompare(String(left.sentAt)) || left.key.localeCompare(right.key));
}

function workerDigestRunFor(db, workerId, date) {
  const key = workerDigestRunKey(workerId, date);
  if (!key) return null;
  return (db?.workerDigestRuns || []).find((item) => item?.key === key) || null;
}

function recordWorkerDigestRun(db, report, details = {}) {
  const workerId = cleanUserId(report?.workerId);
  const date = isDateKey(report?.date) ? String(report.date) : "";
  const key = workerDigestRunKey(workerId, date);
  const recipientEmail = String(details.recipientEmail || "").trim().toLowerCase();
  if (!key || !validEmailAddress(recipientEmail)) return null;
  const record = {
    key,
    workerId,
    date,
    recipientEmail,
    messageId: String(details.messageId || "").trim().slice(0, 300),
    lineCount: Math.max(0, Math.round(Number(report?.lines?.length || 0))),
    warningCount: Math.max(0, Math.round(Number(report?.warnings?.length || 0))),
    sentAt: String(details.sentAt || new Date().toISOString())
  };
  db.workerDigestRuns = normalizeWorkerDigestRuns([
    ...(Array.isArray(db.workerDigestRuns) ? db.workerDigestRuns : []).filter((item) => item?.key !== key),
    record
  ]);
  return workerDigestRunFor(db, workerId, date);
}

function cleanLateTimeEntryReportText(value, max = 1_600) {
  return String(value || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .trim()
    .slice(0, max);
}

function lateTimeEntryReportAttachments(todo) {
  return [...(Array.isArray(todo?.photos) ? todo.photos : []), ...(Array.isArray(todo?.driveFiles) ? todo.driveFiles : [])]
    .map((item) => cleanLateTimeEntryReportText(item?.name || item?.comment || "priloga", 160))
    .filter(Boolean)
    .slice(0, 20);
}

function normalizeLateTimeEntryReportSnapshot(input, users = {}) {
  if (!input || typeof input !== "object") return null;
  const status = String(input.status || "");
  const date = isDateKey(input.date) ? String(input.date) : "";
  if (!TIME_ENTRY_TODO_STATUSES.has(status) || !date) return null;
  const workerId = cleanUserId(input.workerId || input.syncUser);
  const workerName = cleanLateTimeEntryReportText(input.workerName || users?.[workerId]?.name || workerId, 120);
  const attachments = [...new Set((Array.isArray(input.attachments) ? input.attachments : [])
    .map((item) => cleanLateTimeEntryReportText(item, 160))
    .filter(Boolean))].slice(0, 20);
  return {
    todoId: cleanLateTimeEntryReportText(input.todoId || input.id, 120),
    assignmentGroupId: cleanLateTimeEntryReportText(input.assignmentGroupId, 120),
    workerId,
    workerName,
    status,
    statusLabel: cleanLateTimeEntryReportText(input.statusLabel || TODO_STATUS_DEFINITIONS[status]?.label || status, 80),
    title: cleanLateTimeEntryReportText(input.title || "Brez naslova", 300),
    client: cleanLateTimeEntryReportText(input.client || "", 300),
    date,
    endDate: isDateKey(input.endDate) && String(input.endDate) >= date ? String(input.endDate) : date,
    start: /^\d{2}:\d{2}$/.test(String(input.start || "")) ? String(input.start) : "",
    end: /^\d{2}:\d{2}$/.test(String(input.end || "")) ? String(input.end) : "",
    billingHourlyRate: nonnegativeNumber(input.billingHourlyRate, null, 10_000),
    clientBillableMinutes: normalizedClientBillableMinutes(input.clientBillableMinutes),
    billingKm: nonnegativeNumber(input.billingKm, 0, 1_000_000),
    clientKm: nonnegativeNumber(input.clientKm, 0, 1_000_000),
    clientVehicle: todoVehicle(input.clientVehicle),
    workFromHome: Boolean(input.workFromHome),
    warranty: Boolean(input.warranty),
    notes: cleanLateTimeEntryReportText(input.notes, 1_600),
    material: cleanLateTimeEntryReportText(input.material, 1_600),
    attachments
  };
}

function lateTimeEntryReportSnapshot(todo, users = {}) {
  if (!todo || !TIME_ENTRY_TODO_STATUSES.has(String(todo.status || ""))) return null;
  const workerId = cleanUserId(todo.syncUser || todo.createdBy);
  return normalizeLateTimeEntryReportSnapshot({
    id: todo.id,
    assignmentGroupId: todo.assignmentGroupId,
    workerId,
    workerName: todo.syncUserName || users?.[workerId]?.name || todo.createdByName || workerId,
    status: todo.status,
    statusLabel: TODO_STATUS_DEFINITIONS[todo.status]?.label || todo.status,
    title: todo.title,
    client: todo.client,
    date: todo.date,
    endDate: todo.endDate,
    start: todo.start,
    end: todo.end,
    billingHourlyRate: todo.billingHourlyRate,
    clientBillableMinutes: todo.clientBillableMinutes,
    billingKm: todo.billingKm,
    clientKm: todo.clientKm,
    clientVehicle: todo.clientVehicle,
    workFromHome: todo.workFromHome,
    warranty: todo.warranty,
    notes: todo.notes,
    material: todo.material,
    attachments: lateTimeEntryReportAttachments(todo)
  }, users);
}

function normalizeLateTimeEntryReports(input, users = {}, now = Date.now()) {
  const oldest = now - LATE_TIME_ENTRY_REPORT_RETENTION_MS;
  const seen = new Set();
  return (Array.isArray(input) ? input : [])
    .map((item) => {
      const id = String(item?.id || "").trim();
      const createdAt = String(item?.createdAt || "");
      const createdAtMs = Date.parse(createdAt);
      const before = normalizeLateTimeEntryReportSnapshot(item?.before, users);
      const after = normalizeLateTimeEntryReportSnapshot(item?.after, users);
      if (!id || seen.has(id) || !Number.isFinite(createdAtMs) || createdAtMs < oldest || (!before && !after)) return null;
      seen.add(id);
      const status = ["queued", "sending", "sent"].includes(String(item?.status || "")) ? String(item.status) : "queued";
      const sendingAt = String(item?.sendingAt || "");
      const sendingAtMs = Date.parse(sendingAt);
      const staleSending = status === "sending" && (!Number.isFinite(sendingAtMs) || sendingAtMs < now - LATE_TIME_ENTRY_REPORT_SENDING_TIMEOUT_MS);
      const sentAt = String(item?.sentAt || "");
      const normalizedStatus = status === "sent" && Number.isFinite(Date.parse(sentAt)) ? "sent" : (staleSending ? "queued" : status);
      return {
        id,
        status: normalizedStatus,
        kind: cleanLateTimeEntryReportText(item?.kind || "spremenjeno", 80),
        actorId: cleanUserId(item?.actorId),
        actorName: cleanLateTimeEntryReportText(item?.actorName || users?.[cleanUserId(item?.actorId)]?.name || "Neznan uporabnik", 120),
        createdAt,
        sendingAt: normalizedStatus === "sending" ? sendingAt : "",
        sentAt: normalizedStatus === "sent" ? sentAt : "",
        messageId: cleanLateTimeEntryReportText(item?.messageId, 300),
        attempts: Math.max(0, Math.min(100, Math.round(Number(item?.attempts || 0)))),
        lastError: staleSending ? "Pošiljanje je bilo prekinjeno; čaka na ponovni poskus." : cleanLateTimeEntryReportText(item?.lastError, 600),
        before,
        after
      };
    })
    .filter(Boolean)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)) || left.id.localeCompare(right.id))
    .slice(0, MAX_LATE_TIME_ENTRY_REPORTS);
}

function lateTimeEntryMinutes(todo) {
  const parse = (value) => {
    if (value === "24:00") return 1440;
    const match = /^(\d{2}):(\d{2})$/.exec(String(value || ""));
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours > 23 || minutes > 59) return null;
    return hours * 60 + minutes;
  };
  const start = parse(todo?.start);
  const end = parse(todo?.end);
  return start === null || end === null || end <= start ? 0 : end - start;
}

function isWorkerEditingContext(user, editorWorkContext) {
  const context = String(editorWorkContext || "").trim();
  if (!/^worker:[a-z0-9_-]+$/i.test(context)) return false;
  // A worker only has their own worker view. The boss may intentionally use
  // any worker view, which is the explicit exception requested for this mail.
  return String(user?.role || "") === "boss" || context === `worker:${cleanUserId(user?.id)}`;
}

// Late-entry e-mails are a safety net for a manager, not an audit stream for
// ordinary edits. A report is meaningful only when a worker increases a past
// time entry; rate, text, mileage, shortening and boss-side corrections stay
// safely recorded in history without generating mail.
function shouldQueueLateTimeEntryReport({ before, after, user, editorWorkContext, now = new Date() } = {}) {
  const actorEmail = String(user?.email || "").trim().toLowerCase();
  // Do not send Bojan a notification about a correction he made himself.
  if (actorEmail && actorEmail === GOOGLE_DRIVE_OWNER_EMAIL) return false;
  if (!before || !after || !isWorkerEditingContext(user, editorWorkContext)) return false;
  const beforeSnapshot = lateTimeEntryReportSnapshot(before);
  const afterSnapshot = lateTimeEntryReportSnapshot(after);
  if (!beforeSnapshot || !afterSnapshot || !isDateKey(afterSnapshot.date)) return false;
  const referenceNow = now instanceof Date ? now : new Date(now);
  if (afterSnapshot.date >= serverDateKey(referenceNow)) return false;
  return lateTimeEntryMinutes(after) > lateTimeEntryMinutes(before);
}

function queueLateTimeEntryReport(db, { before, after, user, kind = "spremenjeno", editorWorkContext = "", now = new Date() } = {}) {
  const beforeSnapshot = lateTimeEntryReportSnapshot(before, db?.users);
  const afterSnapshot = lateTimeEntryReportSnapshot(after, db?.users);
  const relevant = afterSnapshot || beforeSnapshot;
  const referenceNow = now instanceof Date ? now : new Date(now);
  if (!relevant || !shouldQueueLateTimeEntryReport({ before, after, user, editorWorkContext, now: referenceNow })) return null;
  if (JSON.stringify(beforeSnapshot) === JSON.stringify(afterSnapshot)) return null;
  const report = {
    id: crypto.randomUUID(),
    status: "queued",
    kind: cleanLateTimeEntryReportText(kind, 80),
    actorId: cleanUserId(user?.id),
    actorName: cleanLateTimeEntryReportText(user?.name || user?.id || "Neznan uporabnik", 120),
    createdAt: referenceNow.toISOString(),
    sendingAt: "",
    sentAt: "",
    messageId: "",
    attempts: 0,
    lastError: "",
    before: beforeSnapshot,
    after: afterSnapshot
  };
  db.lateTimeEntryReports = normalizeLateTimeEntryReports([
    ...(Array.isArray(db?.lateTimeEntryReports) ? db.lateTimeEntryReports : []),
    report
  ], db?.users, referenceNow.getTime());
  return db.lateTimeEntryReports.find((item) => item.id === report.id) || null;
}

function lateTimeEntryReportSnapshotLines(snapshot) {
  if (!snapshot) return ["Vpis ne obstaja."];
  const dateRange = snapshot.endDate && snapshot.endDate !== snapshot.date
    ? `${reportPdfDate(snapshot.date)} – ${reportPdfDate(snapshot.endDate)}`
    : reportPdfDate(snapshot.date);
  const time = snapshot.start && snapshot.end ? `${snapshot.start}–${snapshot.end}` : "brez ure";
  const vehicle = snapshot.clientVehicle === "van" ? "kombi" : "osebni avto";
  const lines = [
    `Izvajalec: ${snapshot.workerName || snapshot.workerId || "-"}`,
    `Datum in ura: ${dateRange}, ${time}`,
    `Status: ${snapshot.statusLabel}`,
    `Opravilo: ${snapshot.title || "Brez naslova"}`,
    snapshot.client ? `Stranka: ${snapshot.client}` : "",
    `Urna postavka: ${snapshot.billingHourlyRate === null ? "-" : `${snapshot.billingHourlyRate} EUR/h`}`,
    `Kilometrina delavca: ${snapshot.billingKm} km`,
    `Stroški prevoza stranki: ${snapshot.clientKm} km (${vehicle})`,
    snapshot.workFromHome ? "Delo od doma: da" : "",
    snapshot.warranty ? "Garancija: da" : "",
    snapshot.notes ? `Opis del: ${snapshot.notes}` : "",
    snapshot.material ? `Material: ${snapshot.material}` : "",
    snapshot.attachments?.length ? `Priloge: ${snapshot.attachments.join(", ")}` : ""
  ];
  return lines.filter(Boolean);
}

function lateTimeEntryReportText(report) {
  const after = report?.after || report?.before || null;
  return [
    "Pozna sprememba vpisa ur",
    "",
    `Spremenil: ${report?.actorName || report?.actorId || "Neznan uporabnik"}`,
    `Vrsta spremembe: ${report?.kind || "spremenjeno"}`,
    `Zabeleženo: ${new Date(report?.createdAt || Date.now()).toLocaleString("sl-SI", { timeZone: "Europe/Ljubljana" })}`,
    after?.workerName ? `Izvajalec: ${after.workerName}` : "",
    "",
    "PREJ",
    ...lateTimeEntryReportSnapshotLines(report?.before).map((line) => `- ${line}`),
    "",
    "POTEM",
    ...lateTimeEntryReportSnapshotLines(report?.after).map((line) => `- ${line}`)
  ].filter((line, index, lines) => line || index === 0 || lines[index - 1] !== "").join("\n");
}

function gmailLateTimeEntryReportRaw({ to, report }) {
  const recipient = String(to || "").trim().toLowerCase();
  if (!validEmailAddress(recipient)) throw new Error("Poročila o pozni spremembi ni mogoče poslati brez veljavnega Bojanovega e-naslova.");
  const snapshot = report?.after || report?.before || {};
  const subject = `Pozna sprememba vpisa ur - ${snapshot.workerName || "delavec"} - ${reportPdfDate(snapshot.date)}`;
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`;
  const messageId = String(report?.id || crypto.randomUUID()).replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 100);
  const parts = [
    `To: ${recipient}`,
    `Subject: ${encodedSubject}`,
    `Message-ID: <indus-ure-late-${messageId}@ure.indus.si>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    mimeBase64(lateTimeEntryReportText(report))
  ];
  return Buffer.from(parts.join("\r\n")).toString("base64url");
}

async function deliverQueuedLateTimeEntryReports({ limit = 40 } = {}) {
  const db = await readDbAsync();
  const queued = (db.lateTimeEntryReports || []).filter((report) => report.status === "queued").slice(0, Math.max(1, limit));
  if (!queued.length) return { sent: [], pending: 0 };
  const owner = googleDriveOwner(db);
  const recipient = String(owner?.email || GOOGLE_DRIVE_OWNER_EMAIL || "").trim().toLowerCase();
  if (!validEmailAddress(recipient) || !googleReady() || !googleWorkspaceTokenAvailable(owner)) {
    await recordOperationalAlert({
      code: "late-time-entry-report-google-unavailable",
      severity: "warning",
      title: "Poročila o poznih vpisih ur čakajo",
      message: "Google Dokumenti, preglednice in Gmail niso povezani. Poročila bodo poslana samodejno po ponovni povezavi."
    });
    return { sent: [], pending: queued.length, unavailable: true };
  }
  const { google } = require("googleapis");
  const gmail = google.gmail({ version: "v1", auth: googleClient({ headers: {}, socket: {} }, owner.google.tokens) });
  const sent = [];
  for (const queuedReport of queued) {
    const report = (db.lateTimeEntryReports || []).find((item) => item.id === queuedReport.id);
    if (!report || report.status !== "queued") continue;
    report.status = "sending";
    report.sendingAt = new Date().toISOString();
    report.attempts = Math.max(0, Number(report.attempts || 0)) + 1;
    report.lastError = "";
    await writeDbAsync(db);
    try {
      const message = await gmail.users.messages.send({
        userId: "me",
        requestBody: { raw: gmailLateTimeEntryReportRaw({ to: recipient, report }) }
      });
      report.status = "sent";
      report.sentAt = new Date().toISOString();
      report.sendingAt = "";
      report.messageId = String(message.data?.id || "").slice(0, 300);
      await writeDbAsync(db);
      sent.push(report.id);
      scheduleAuditLog({
        actor: { id: "system", name: "Sistem" },
        action: "system.late_time_entry_report.sent",
        targetType: "late_time_entry_report",
        targetId: report.id,
        severity: "info",
        context: { workerId: report.after?.workerId || report.before?.workerId || "", date: report.after?.date || report.before?.date || "" }
      });
    } catch (error) {
      report.status = "queued";
      report.sendingAt = "";
      report.lastError = cleanLateTimeEntryReportText(error?.message || error, 600);
      await writeDbAsync(db);
      await recordOperationalAlert({
        code: "late-time-entry-report-failed",
        severity: "warning",
        title: "Poročilo o pozni spremembi ni bilo poslano",
        message: "Sprememba je varno shranjena in bo samodejno znova poslana. " + report.lastError
      });
      break;
    }
  }
  return { sent, pending: (db.lateTimeEntryReports || []).filter((report) => report.status === "queued").length };
}

function scheduleLateTimeEntryReportDelivery() {
  if (lateTimeEntryReportDeliveryScheduled) return;
  lateTimeEntryReportDeliveryScheduled = true;
  runSerializedWork(async () => {
    try {
      await deliverQueuedLateTimeEntryReports();
    } finally {
      lateTimeEntryReportDeliveryScheduled = false;
    }
  }).catch((error) => {
    lateTimeEntryReportDeliveryScheduled = false;
    console.error(`Poročil o poznih spremembah ni bilo mogoče poslati: ${error.message || error}`);
  });
}

function normalizeDb(db = {}) {
  let changed = false;

  if (!db.users) {
    db.users = defaultUsers;
    changed = true;
  }

  for (const [id, user] of Object.entries(defaultUsers)) {
    if (!db.users[id]) {
      db.users[id] = user;
      changed = true;
    } else if (!db.users[id].passwordHash && db.users[id].password) {
      db.users[id].passwordHash = hashPassword(db.users[id].password);
      delete db.users[id].password;
      changed = true;
    }
    if (!db.users[id].email) {
      db.users[id].email = user.email;
      changed = true;
    }
    const normalizedGoogle = normalizeGoogleState(db.users[id].google);
    db.users[id].google = normalizedGoogle.state;
    if (normalizedGoogle.changed) changed = true;
    if (db.users[id].avatar && !validImageDataUrl(db.users[id].avatar, 1_500_000)) {
      db.users[id].avatar = "";
      changed = true;
    }
    if (normalizeWorkerProfile(id, db.users[id], db.users)) changed = true;
    if (resetUserPasswords) {
      const configuredPassword = id === "bojan" ? configuredBojanPassword : configuredIbroPassword;
      if (configuredPassword) {
        db.users[id].passwordHash = hashPassword(configuredPassword);
        delete db.users[id].password;
        changed = true;
      }
    }
  }

  for (const [id, user] of Object.entries(db.users)) {
    if (Object.hasOwn(defaultUsers, id)) continue;
    if (!user || typeof user !== "object") {
      delete db.users[id];
      changed = true;
      continue;
    }
    if (user.id !== id) {
      user.id = id;
      changed = true;
    }
    if (!user.name) {
      user.name = id;
      changed = true;
    }
    if (!["boss", "worker"].includes(user.role)) {
      user.role = "worker";
      changed = true;
    }
    const normalizedGoogle = normalizeGoogleState(user.google);
    user.google = normalizedGoogle.state;
    if (normalizedGoogle.changed) changed = true;
    if (user.avatar && !validImageDataUrl(user.avatar, 1_500_000)) {
      user.avatar = "";
      changed = true;
    }
    if (normalizeWorkerProfile(id, user, db.users)) changed = true;
  }

  if (!db.sessions || typeof db.sessions !== "object" || Array.isArray(db.sessions)) {
    db.sessions = {};
    changed = true;
  }
  for (const [hash, session] of Object.entries(db.sessions)) {
    const valid = /^[a-f0-9]{64}$/.test(hash)
      && session && typeof session === "object"
      && Boolean(db.users[session.userId])
      && Number.isFinite(Number(session.expiresAt));
    if (!valid) {
      delete db.sessions[hash];
      changed = true;
    }
  }

  const normalizedAuditLog = normalizeAuditLog(db.auditLog, db.users);
  if (!Array.isArray(db.auditLog) || JSON.stringify(db.auditLog) !== JSON.stringify(normalizedAuditLog)) {
    db.auditLog = normalizedAuditLog;
    changed = true;
  }
  const normalizedUndoJournal = normalizeUndoJournal(db.undoJournal, db);
  if (!Array.isArray(db.undoJournal) || JSON.stringify(db.undoJournal) !== JSON.stringify(normalizedUndoJournal)) {
    db.undoJournal = normalizedUndoJournal;
    changed = true;
  }
  const hasTodoCreateReceipts = db.todoCreateReceipts && typeof db.todoCreateReceipts === "object" && !Array.isArray(db.todoCreateReceipts);
  const normalizedTodoCreateReceipts = normalizeTodoCreateReceipts(db.todoCreateReceipts, db.users);
  if (!hasTodoCreateReceipts || JSON.stringify(db.todoCreateReceipts) !== JSON.stringify(normalizedTodoCreateReceipts)) {
    db.todoCreateReceipts = normalizedTodoCreateReceipts;
    changed = true;
  }
  const hasWorkerDigestRuns = Array.isArray(db.workerDigestRuns);
  const normalizedWorkerDigestRuns = normalizeWorkerDigestRuns(db.workerDigestRuns);
  if (!hasWorkerDigestRuns || JSON.stringify(db.workerDigestRuns) !== JSON.stringify(normalizedWorkerDigestRuns)) {
    db.workerDigestRuns = normalizedWorkerDigestRuns;
    changed = true;
  }
  const hasLateTimeEntryReports = Array.isArray(db.lateTimeEntryReports);
  const normalizedLateTimeEntryReports = normalizeLateTimeEntryReports(db.lateTimeEntryReports, db.users);
  if (!hasLateTimeEntryReports || JSON.stringify(db.lateTimeEntryReports) !== JSON.stringify(normalizedLateTimeEntryReports)) {
    db.lateTimeEntryReports = normalizedLateTimeEntryReports;
    changed = true;
  }

  if (!Array.isArray(db.entries)) {
    db.entries = [];
    changed = true;
  }

  if (!Array.isArray(db.todos)) {
    db.todos = [];
    changed = true;
  }

  if (!db.attachments || typeof db.attachments !== "object" || Array.isArray(db.attachments)) {
    db.attachments = {};
    changed = true;
  }

  if (!Array.isArray(db.debts)) {
    db.debts = [];
    changed = true;
  }

  if (!Array.isArray(db.billingLocks)) {
    db.billingLocks = [];
    changed = true;
  }

  if (!Array.isArray(db.payrolls)) {
    db.payrolls = [];
    changed = true;
  }

  if (!Array.isArray(db.clientBills)) {
    db.clientBills = [];
    changed = true;
  }
  // Immutable corrections preserve confirmed accounts and record only a delta.
  if (!Array.isArray(db.settlementCorrections)) {
    db.settlementCorrections = [];
    changed = true;
  }

  if (Object.prototype.hasOwnProperty.call(db, "appIssues")) {
    delete db.appIssues;
    changed = true;
  }

  if (!db.settings || typeof db.settings !== "object") {
    db.settings = {};
    changed = true;
  }
  if (!db.settings.billing || typeof db.settings.billing !== "object") {
    db.settings.billing = {};
    changed = true;
  }
  const legacyKmRate = nonnegativeNumber(db.settings.billing?.kmRate, 0.22, 1_000);
  db.settings.billing = {
    ...db.settings.billing,
    hourlyRate: nonnegativeNumber(db.settings.billing?.hourlyRate, 15, 10_000),
    // Stara enotna tarifa se uporabi samo za prehod ob nadgradnji.
    kmRate: legacyKmRate,
    workerOwnVehicleKmRate: nonnegativeNumber(db.settings.billing?.workerOwnVehicleKmRate, legacyKmRate, 1_000),
    commuteKmPerDay: nonnegativeNumber(db.settings.billing?.commuteKmPerDay, 28, 1_000_000),
    mealPaidMinutes: Math.round(nonnegativeNumber(db.settings.billing?.mealPaidMinutes, 45, 240))
  };
  if (!db.settings.archive || typeof db.settings.archive !== "object") {
    db.settings.archive = {};
    changed = true;
  }
  const archiveRetentionMonths = Math.min(120, Math.max(1, Math.round(nonnegativeNumber(db.settings.archive?.retentionMonths, 12, 120))));
  if (db.settings.archive.retentionMonths !== archiveRetentionMonths) changed = true;
  db.settings.archive = { ...db.settings.archive, retentionMonths: archiveRetentionMonths };
  for (const user of Object.values(db.users)) {
    const currentRate = nonnegativeNumber(user.billing?.hourlyRate, null, 10_000);
    const exportTitle = String(user.billing?.exportTitle || "").trim().slice(0, 120);
    const commuteKmOneWay = nonnegativeNumber(user.billing?.commuteKmOneWay, 0, 1_000_000);
    if (!user.billing || currentRate === null || user.billing.exportTitle !== exportTitle || user.billing.commuteKmOneWay !== commuteKmOneWay) {
      user.billing = {
        ...(user.billing || {}),
        hourlyRate: currentRate ?? db.settings.billing.hourlyRate,
        exportTitle,
        commuteKmOneWay
      };
      changed = true;
    } else {
      user.billing.hourlyRate = currentRate;
    }
    const dailyReport = workerDailyReportSettings(db, user);
    if (JSON.stringify(user.dailyReport || {}) !== JSON.stringify(dailyReport)) {
      user.dailyReport = dailyReport;
      changed = true;
    }
  }

  if (!Array.isArray(db.clients)) {
    db.clients = [];
    changed = true;
  }

  const clientsBeforeNormalization = JSON.stringify(db.clients);
  const normalizedClients = db.clients
    .map((client) => normalizeStoredClient(client))
    .filter((client) => client.name);
  const clientsById = new Map();
  normalizedClients.forEach((client) => {
    if (!clientsById.has(client.clientId)) clientsById.set(client.clientId, client);
  });
  db.clients = [...clientsById.values()];
  if (JSON.stringify(db.clients) !== clientsBeforeNormalization) {
    changed = true;
  }
  if (applyClientReferenceMigrations(db).changed) changed = true;

  const clientByText = new Map();
  for (const client of db.clients) {
    [client.clientId, client.name, client.search, client.taxId, client.registryNumber].filter(Boolean).forEach((value) => {
      clientByText.set(String(value).toLowerCase(), client);
    });
  }
  const resolveClient = (value) => clientByText.get(String(value || "").trim().toLowerCase());

  if (!db.calendarToken || String(db.calendarToken).length < 24) {
    db.calendarToken = crypto.randomBytes(24).toString("hex");
    changed = true;
  }
  if (!db.calendarFeeds || typeof db.calendarFeeds !== "object") {
    db.calendarFeeds = {};
    changed = true;
  }
  for (const userId of Object.keys(db.users || {})) {
    if (!db.calendarFeeds[userId] || String(db.calendarFeeds[userId]).length < 24) {
      db.calendarFeeds[userId] = crypto.randomBytes(24).toString("hex");
      changed = true;
    }
  }
  if (!db.calendarFeeds.bossCombined || String(db.calendarFeeds.bossCombined).length < 24) {
    db.calendarFeeds.bossCombined = db.calendarToken;
    changed = true;
  }

  db.entries = db.entries.map((entry) => {
    const next = { ...entry };
    if (next.createdBy === "delavec") {
      next.createdBy = "ibro";
      next.createdByName = "Ibro";
      changed = true;
    }
    if (next.updatedBy === "delavec") {
      next.updatedBy = "ibro";
      next.updatedByName = "Ibro";
      changed = true;
    }
    if (next.createdBy === "sef") {
      next.createdBy = "bojan";
      next.createdByName = "Bojan";
      changed = true;
    }
    if (next.updatedBy === "sef") {
      next.updatedBy = "bojan";
      next.updatedByName = "Bojan";
      changed = true;
    }
    if (!Array.isArray(next.history)) {
      next.history = [];
      changed = true;
    }
    if (typeof next.people !== "string") {
      next.people = "";
      changed = true;
    }
    if (!next.syncUser) {
      next.syncUser = next.createdBy || "ibro";
      changed = true;
    }
    if (typeof next.googleEventId !== "string") {
      next.googleEventId = "";
      changed = true;
    }
    if (typeof next.googleUpdatedAt !== "string") {
      next.googleUpdatedAt = "";
      changed = true;
    }
    if (typeof next.googleSyncedLocalAt !== "string") {
      next.googleSyncedLocalAt = next.updatedAt || next.createdAt || "";
      changed = true;
    }
    if (typeof next.googleManagedByIndus !== "boolean") {
      next.googleManagedByIndus = false;
      changed = true;
    }
    if (typeof next.invoiceSent !== "boolean") {
      next.invoiceSent = false;
      changed = true;
    }
    if (typeof next.invoiceSettled !== "boolean") {
      next.invoiceSettled = false;
      changed = true;
    }
    if (typeof next.invoicePaid !== "boolean") {
      next.invoicePaid = false;
      changed = true;
    }
    if (typeof next.fromHome !== "boolean") {
      next.fromHome = false;
      changed = true;
    }
    if (next.clientId || next.client) {
      const client = resolveClient(next.clientId) || resolveClient(next.client);
      if (client?.clientId && (next.clientId !== client.clientId || next.client !== client.name)) {
        next.clientId = client.clientId;
        next.client = client.name;
        changed = true;
      }
    }
    if (typeof next.sourceTodoId !== "string") {
      next.sourceTodoId = "";
      changed = true;
    }
    return next;
  });

  db.billingLocks = db.billingLocks.map((lock) => ({
    id: lock.id || crypto.randomUUID(),
    from: String(lock.from || ""),
    to: String(lock.to || ""),
    note: String(lock.note || ""),
    createdBy: lock.createdBy || "system",
    createdByName: lock.createdByName || "",
    createdAt: lock.createdAt || new Date().toISOString()
  })).filter((lock) => /^\d{4}-\d{2}-\d{2}$/.test(lock.from) && /^\d{4}-\d{2}-\d{2}$/.test(lock.to));

  const payrollsBeforeNormalization = JSON.stringify(db.payrolls);
  db.payrolls = db.payrolls.map((payroll) => normalizePayroll(payroll, db)).filter(Boolean);
  if (JSON.stringify(db.payrolls) !== payrollsBeforeNormalization) changed = true;

  const clientBillsBeforeNormalization = JSON.stringify(db.clientBills);
  db.clientBills = db.clientBills.map((bill) => normalizeClientBill(bill, db)).filter(Boolean);
  if (JSON.stringify(db.clientBills) !== clientBillsBeforeNormalization) changed = true;

  db.todos = db.todos.map((todo, index) => {
    const next = { ...todo };
    const revisionHistory = normalizeTodoRevisionHistory(next.revisionHistory);
    if (JSON.stringify(next.revisionHistory || []) !== JSON.stringify(revisionHistory)) {
      next.revisionHistory = revisionHistory;
      changed = true;
    }
    const assignmentGroupId = String(next.assignmentGroupId || next.id || crypto.randomUUID()).trim();
    if (next.assignmentGroupId !== assignmentGroupId) {
      next.assignmentGroupId = assignmentGroupId;
      changed = true;
    }
    if (next.status === "ordered") {
      next.status = "order";
      next.ordered = true;
      changed = true;
    } else if (next.status === "billing") {
      next.status = "execution";
      changed = true;
    } else if (!TODO_STATUSES.has(next.status)) {
      next.status = "open";
      changed = true;
    }
    const normalizedDate = isDateKey(next.date) ? String(next.date) : "";
    if (next.date !== normalizedDate) {
      next.date = normalizedDate;
      changed = true;
    }
    const normalizedEndDate = normalizedDate
      ? (isDateKey(next.endDate) && String(next.endDate) >= normalizedDate ? String(next.endDate) : normalizedDate)
      : "";
    if (next.endDate !== normalizedEndDate) {
      next.endDate = normalizedEndDate;
      changed = true;
    }
    const calendarOnly = Boolean(!TIME_ENTRY_TODO_STATUSES.has(next.status) && next.calendarOnly && normalizedDate);
    if (next.calendarOnly !== calendarOnly) {
      next.calendarOnly = calendarOnly;
      changed = true;
    }
    if (typeof next.order !== "number") {
      next.order = index + 1;
      changed = true;
    }
    const orderBuckets = cleanTodoUserOrderBuckets(next.userOrderBuckets);
    if (JSON.stringify(next.userOrderBuckets || {}) !== JSON.stringify(orderBuckets)) {
      next.userOrderBuckets = orderBuckets;
      changed = true;
    }
    const completionRequests = cleanTodoCompletionRequests(next.completionRequests);
    if (JSON.stringify(next.completionRequests || []) !== JSON.stringify(completionRequests)) {
      next.completionRequests = completionRequests;
      changed = true;
    }
    // Older versions could assign a task-change marker to a time entry. Drop
    // those stale markers during normalisation, so they disappear permanently.
    const changeNotices = TIME_ENTRY_TODO_STATUSES.has(next.status)
      ? {}
      : cleanTodoChangeNotices(next.changeNotices, db.users);
    if (JSON.stringify(next.changeNotices || {}) !== JSON.stringify(changeNotices)) {
      next.changeNotices = changeNotices;
      changed = true;
    }
    if (typeof next.urgent !== "boolean") {
      next.urgent = false;
      changed = true;
    }
    const imported = !TIME_ENTRY_TODO_STATUSES.has(next.status) && Boolean(next.imported);
    if (next.imported !== imported) {
      next.imported = imported;
      changed = true;
    }
    // Material is a completed client-billing record without worker hours.
    // It must remain material after any normalisation/read-save cycle.
    if (next.done && !["execution", "material", "note"].includes(next.status)) {
      next.status = "execution";
      changed = true;
    }
    const completed = ["execution", "material", "note"].includes(next.status);
    const hoursNeedsReview = TIME_ENTRY_TODO_STATUSES.has(next.status) && Boolean(next.hoursNeedsReview);
    if (next.hoursNeedsReview !== hoursNeedsReview) {
      next.hoursNeedsReview = hoursNeedsReview;
      changed = true;
    }
    const workFromHome = TIME_ENTRY_TODO_STATUSES.has(next.status) && Boolean(next.workFromHome);
    if (next.workFromHome !== workFromHome) {
      next.workFromHome = workFromHome;
      changed = true;
    }
    const commuteEligible = TIME_ENTRY_TODO_STATUSES.has(next.status) && Boolean(next.commuteEligible);
    if (next.commuteEligible !== commuteEligible) {
      next.commuteEligible = commuteEligible;
      changed = true;
    }
    if (completed && next.urgent) {
      next.urgent = false;
      changed = true;
    }
    if (next.done !== completed) {
      next.done = completed;
      changed = true;
    }
    if (TIME_ENTRY_TODO_STATUSES.has(next.status) && next.calendarOnly) {
      next.calendarOnly = false;
      changed = true;
    }
    const ordered = ORDER_TODO_STATUSES.has(next.status) && Boolean(next.ordered);
    if (next.ordered !== ordered) {
      next.ordered = ordered;
      changed = true;
    }
    for (const field of ["start", "end"]) {
      if (typeof next[field] !== "string") {
        next[field] = "";
        changed = true;
      }
    }
    if (!next.syncUser) {
      next.syncUser = next.createdBy || "ibro";
      changed = true;
    }
    const sourceProjectTodoId = next.status === "execution"
      ? String(next.sourceProjectTodoId || "").trim().slice(0, 100)
      : "";
    if (next.sourceProjectTodoId !== sourceProjectTodoId) {
      next.sourceProjectTodoId = sourceProjectTodoId;
      changed = true;
    }
    const sourceProjectTitle = sourceProjectTodoId
      ? String(next.sourceProjectTitle || "").trim().slice(0, 300)
      : "";
    if (next.sourceProjectTitle !== sourceProjectTitle) {
      next.sourceProjectTitle = sourceProjectTitle;
      changed = true;
    }
    if (next.clientId || next.client) {
      const client = resolveClient(next.clientId) || resolveClient(next.client);
      if (client?.clientId && (next.clientId !== client.clientId || next.client !== client.name)) {
        next.clientId = client.clientId;
        next.client = client.name;
        changed = true;
      }
    }
    const clientContactsBefore = JSON.stringify({ ids: next.clientContactIds || [], contacts: next.clientContacts || [] });
    const resolvedContactSelection = applyTodoClientContactSelection(db, next);
    next.clientContactIds = resolvedContactSelection.todo.clientContactIds;
    next.clientContacts = resolvedContactSelection.todo.clientContacts;
    if (JSON.stringify({ ids: next.clientContactIds, contacts: next.clientContacts }) !== clientContactsBefore) changed = true;
    if (typeof next.googleEventId !== "string") {
      next.googleEventId = "";
      changed = true;
    }
    if (typeof next.googleUpdatedAt !== "string") {
      next.googleUpdatedAt = "";
      changed = true;
    }
    if (typeof next.googleSyncedLocalAt !== "string") {
      next.googleSyncedLocalAt = next.updatedAt || next.createdAt || "";
      changed = true;
    }
    if (typeof next.googleManagedByIndus !== "boolean") {
      next.googleManagedByIndus = false;
      changed = true;
    }
    if (typeof next.googleColorId !== "string") {
      next.googleColorId = "";
      changed = true;
    }
    if (typeof next.googleStatusLabel !== "string") {
      next.googleStatusLabel = "";
      changed = true;
    }
    for (const field of ["archiveGoogleEventId", "archivedAt", "archivedPayrollId", "archivedClientBillId", "clientBillId", "clientBilledAt"]) {
      if (typeof next[field] !== "string") {
        next[field] = "";
        changed = true;
      }
    }
    const trashedAt = Date.parse(String(next.trashedAt || ""));
    if (!Number.isFinite(trashedAt)) {
      for (const field of ["trashedAt", "trashedBy", "trashedByName"]) {
        if (Object.hasOwn(next, field)) {
          delete next[field];
          changed = true;
        }
      }
    } else {
      next.trashedAt = new Date(trashedAt).toISOString();
      next.trashedBy = cleanUserId(next.trashedBy) || "system";
      next.trashedByName = String(next.trashedByName || db.users?.[next.trashedBy]?.name || next.trashedBy).slice(0, 120);
    }
    const billingHourlyRate = nonnegativeNumber(next.billingHourlyRate, null, 10_000);
    if (next.billingHourlyRate !== billingHourlyRate) {
      next.billingHourlyRate = billingHourlyRate;
      changed = true;
    }
    const clientBillableMinutes = next.status === "execution" ? normalizedClientBillableMinutes(next.clientBillableMinutes) : null;
    if (next.clientBillableMinutes !== clientBillableMinutes) {
      next.clientBillableMinutes = clientBillableMinutes;
      changed = true;
    }
    const billingKm = nonnegativeNumber(next.billingKm, 0, 1_000_000);
    if (next.billingKm !== billingKm) {
      next.billingKm = billingKm;
      changed = true;
    }
    const clientKm = nonnegativeNumber(next.clientKm, 0, 1_000_000);
    if (next.clientKm !== clientKm) {
      next.clientKm = clientKm;
      changed = true;
    }
    const clientVehicle = todoVehicle(next.clientVehicle);
    if (next.clientVehicle !== clientVehicle) {
      next.clientVehicle = clientVehicle;
      changed = true;
    }
    if (next.clientKmRate !== 0) {
      next.clientKmRate = 0;
      changed = true;
    }
    if (!Array.isArray(next.photos)) {
      next.photos = [];
      changed = true;
    }
    if (!Array.isArray(next.driveFiles)) {
      next.driveFiles = [];
      changed = true;
    }
    const driveFilesBefore = JSON.stringify(next.driveFiles);
    next.driveFiles = cleanTodoDriveFiles(next.driveFiles);
    if (JSON.stringify(next.driveFiles) !== driveFilesBefore) changed = true;
    const photosBefore = JSON.stringify(next.photos);
    next.photos = storeTodoAttachments(db, next, {
      id: next.createdBy || "system",
      name: next.createdByName || ""
    }, { normalizing: true }).photos;
    if (JSON.stringify(next.photos) !== photosBefore) changed = true;
    return next;
  });

  // Manual priority used to be stored separately for every user.  Keep those
  // legacy values for rollback, but establish one authoritative rank and
  // bucket per logical task so the boss and all assigned workers see the same
  // relative priority.
  const bossOrderUserId = Object.values(db.users || {}).find((user) => user?.role === "boss")?.id || "";
  const todoGroupsForSharedOrder = new Map();
  for (const todo of db.todos) {
    const groupId = String(todo.assignmentGroupId || todo.id || "");
    if (!groupId) continue;
    const group = todoGroupsForSharedOrder.get(groupId) || [];
    group.push(todo);
    todoGroupsForSharedOrder.set(groupId, group);
  }
  for (const group of todoGroupsForSharedOrder.values()) {
    group.sort((left, right) => String(left.id || "").localeCompare(String(right.id || "")));
    const finite = (values) => values.map(Number).filter(Number.isFinite);
    const existingSharedOrders = finite(group.map((todo) => todo.sharedManualOrder));
    const bossLegacyOrders = bossOrderUserId
      ? finite(group.map((todo) => todo.userOrders?.[bossOrderUserId]))
      : [];
    const fallbackOrders = finite(group.map((todo) => todo.order));
    const sharedOrder = existingSharedOrders.length
      ? Math.min(...existingSharedOrders)
      : bossLegacyOrders.length
        ? Math.min(...bossLegacyOrders)
        : fallbackOrders.length
          ? Math.min(...fallbackOrders)
          : 0;
    const explicitBucket = group.map((todo) => todo.sharedManualBucket).find((bucket) => ["sorted", "unsorted"].includes(bucket));
    const bossLegacyBucket = bossOrderUserId
      ? group.map((todo) => todo.userOrderBuckets?.[bossOrderUserId]).find((bucket) => ["sorted", "unsorted"].includes(bucket))
      : "";
    const anyLegacyUnsorted = group.some((todo) => Object.values(todo.userOrderBuckets || {}).includes("unsorted"));
    const groupDomain = todoManualOrderDomain(group[0]);
    const sharedBucket = groupDomain === "active"
      ? (explicitBucket || bossLegacyBucket || (anyLegacyUnsorted ? "unsorted" : "sorted"))
      : "sorted";
    for (const todo of group) {
      if (todo.sharedManualOrder !== sharedOrder) {
        todo.sharedManualOrder = sharedOrder;
        changed = true;
      }
      if (todo.sharedManualBucket !== sharedBucket) {
        todo.sharedManualBucket = sharedBucket;
        changed = true;
      }
    }
  }
  if (pruneUnusedTodoAttachments(db)) changed = true;

  db.debts = db.debts.map((debt) => {
    const type = ["advance", "personal_purchase", "client_receipt"].includes(debt.type) ? debt.type : "debt";
    const person = cleanUserId(debt.person) || (["advance", "personal_purchase", "client_receipt"].includes(type) ? "" : (["ibro", "bojan"].includes(debt.person) ? debt.person : "ibro"));
    const next = {
      id: debt.id || crypto.randomUUID(),
      type,
      month: /^\d{4}-\d{2}$/.test(String(debt.month || "")) ? String(debt.month) : new Date().toISOString().slice(0, 7),
      date: isDateKey(debt.date) ? String(debt.date) : "",
      // sourceDate retains when the worker collected the money, while date is
      // the period where it is financially credited. For old confirmed
      // payrolls those dates can intentionally differ.
      sourceDate: isDateKey(debt.sourceDate) ? String(debt.sourceDate) : "",
      person,
      amount: Number(debt.amount || 0),
      reason: String(debt.reason || "").trim(),
      projectTodoId: String(debt.projectTodoId || ""),
      clientBillId: String(debt.clientBillId || ""),
      photos: Array.isArray(debt.photos) ? debt.photos : [],
      createdBy: debt.createdBy || "system",
      createdByName: debt.createdByName || "",
      createdAt: debt.createdAt || new Date().toISOString(),
      updatedBy: debt.updatedBy || debt.createdBy || "system",
      updatedByName: debt.updatedByName || debt.createdByName || "",
      updatedAt: debt.updatedAt || debt.createdAt || new Date().toISOString()
    };
    if (["advance", "personal_purchase"].includes(type)) next.photos = storeTodoAttachments(db, next, { id: next.createdBy, name: next.createdByName }, { normalizing: true }).photos;
    return next;
  }).filter((debt) => debt.amount || debt.reason);

  if (reconcileTodoArchives(db).changed) changed = true;
  return { db, changed };
}

const {
  ensureDb,
  readDb,
  writeDb,
  getPgPool,
  getPgStore,
  getFocusedPgPool,
  getFocusedPgStore,
  initialDatabaseState,
  ensurePostgresDb,
  readDbAsync,
  readRequestDb,
  migratePostgresNormalization,
  writeDbAsync
} = require("./storage").createStorage({
  DATABASE_URL,
  MEDIA_DIR,
  dataDir,
  dbFile,
  defaultUsers,
  normalizeDb,
  ensureAuditLogStore,
  ensureWorkerDigestRunStore,
  appendUndoJournalForMutation: (...args) => appendUndoJournalForMutation(...args),
  undoProtectedAttachmentIds: (...args) => undoProtectedAttachmentIds(...args),
  onCommitted: () => { if (NODE_ENV === "production" && process.env.DISABLE_GOOGLE_CALENDAR_SYNC !== "true") googlePlanningCalendar.schedule(); }
});

async function ensureAuditLogStore() {
  if (!DATABASE_URL) return;
  if (auditLogStoreReady) return auditLogStoreReady;
  auditLogStoreReady = (async () => {
    await getPgPool().query(`
      create table if not exists indus_audit_log (
        id text primary key,
        actor_id text not null default '',
        actor_name text not null default '',
        action text not null default '',
        target_type text not null default '',
        target_id text not null default '',
        severity text not null default 'info',
        context jsonb not null default '{}'::jsonb,
        created_at timestamptz not null default now()
      );
      create index if not exists indus_audit_log_created_idx on indus_audit_log (created_at desc);
      create index if not exists indus_audit_log_actor_idx on indus_audit_log (actor_id, created_at desc);
    `);
  })();
  try {
    await auditLogStoreReady;
  } catch (error) {
    auditLogStoreReady = null;
    throw error;
  }
}

async function ensureWorkerDigestRunStore() {
  if (!DATABASE_URL) return;
  if (workerDigestStoreReady) return workerDigestStoreReady;
  workerDigestStoreReady = (async () => {
    await getPgPool().query(`
      create table if not exists indus_worker_digest_runs (
        worker_id text not null,
        report_date date not null,
        status text not null default 'sending',
        recipient_email text not null default '',
        message_id text not null default '',
        data jsonb not null default '{}'::jsonb,
        created_at timestamptz not null default now(),
        sent_at timestamptz,
        primary key (worker_id, report_date)
      );
      create index if not exists indus_worker_digest_runs_sent_idx on indus_worker_digest_runs (sent_at desc);
    `);
  })();
  try {
    await workerDigestStoreReady;
  } catch (error) {
    workerDigestStoreReady = null;
    throw error;
  }
}

function workerDigestRunData(report, recipientEmail) {
  return {
    lineCount: Math.max(0, Math.round(Number(report?.lines?.length || 0))),
    warningCount: Math.max(0, Math.round(Number(report?.warnings?.length || 0))),
    recipientEmail: String(recipientEmail || "").trim().toLowerCase(),
    portalUrl: String(report?.portalUrl || "").slice(0, 2_000)
  };
}

async function workerDigestDeliveryStatus(db, workerId, date) {
  if (!DATABASE_URL) return workerDigestRunFor(db, workerId, date);
  await ensureWorkerDigestRunStore();
  const result = await getPgPool().query(
    `select worker_id, report_date, status, recipient_email, message_id, sent_at, data
       from indus_worker_digest_runs where worker_id = $1 and report_date = $2::date`,
    [cleanUserId(workerId), String(date || "")]
  );
  if (!result.rowCount) return null;
  const row = result.rows[0];
  return {
    key: workerDigestRunKey(row.worker_id, String(row.report_date || "").slice(0, 10)),
    workerId: String(row.worker_id || ""),
    date: String(row.report_date || "").slice(0, 10),
    status: String(row.status || ""),
    recipientEmail: String(row.recipient_email || ""),
    messageId: String(row.message_id || ""),
    sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : "",
    ...((row.data && typeof row.data === "object") ? row.data : {})
  };
}

async function reserveWorkerDigestDelivery(db, report, recipientEmail) {
  const workerId = cleanUserId(report?.workerId);
  const date = isDateKey(report?.date) ? String(report.date) : "";
  if (!workerDigestRunKey(workerId, date)) throw new Error("Dnevni povzetek nima veljavnega delavca ali datuma.");
  if (!DATABASE_URL) return { reserved: !workerDigestRunFor(db, workerId, date), run: workerDigestRunFor(db, workerId, date) };
  await ensureWorkerDigestRunStore();
  const result = await getPgPool().query(
    `insert into indus_worker_digest_runs
       (worker_id, report_date, status, recipient_email, data, created_at)
     values ($1, $2::date, 'sending', $3, $4::jsonb, now())
     on conflict (worker_id, report_date) do update
       set status = 'sending', recipient_email = excluded.recipient_email, message_id = '', data = excluded.data, created_at = now(), sent_at = null
       where indus_worker_digest_runs.status <> 'sent'
         and indus_worker_digest_runs.created_at < now() - interval '2 hours'
     returning worker_id, report_date`,
    [workerId, date, String(recipientEmail || "").trim().toLowerCase(), JSON.stringify(workerDigestRunData(report, recipientEmail))]
  );
  return { reserved: Boolean(result.rowCount), run: result.rowCount ? null : await workerDigestDeliveryStatus(db, workerId, date) };
}

async function completeWorkerDigestDelivery(db, report, recipientEmail, messageId) {
  const workerId = cleanUserId(report?.workerId);
  const date = isDateKey(report?.date) ? String(report.date) : "";
  if (!DATABASE_URL) return recordWorkerDigestRun(db, report, { recipientEmail, messageId });
  await ensureWorkerDigestRunStore();
  const result = await getPgPool().query(
    `update indus_worker_digest_runs
        set status = 'sent', recipient_email = $3, message_id = $4, data = $5::jsonb, sent_at = now()
      where worker_id = $1 and report_date = $2::date and status = 'sending'
      returning worker_id, report_date, recipient_email, message_id, sent_at`,
    [workerId, date, String(recipientEmail || "").trim().toLowerCase(), String(messageId || "").slice(0, 300), JSON.stringify(workerDigestRunData(report, recipientEmail))]
  );
  if (!result.rowCount) throw new Error("Dnevnega povzetka po po\u0161iljanju ni bilo mogo\u010de evidentirati.");
  return workerDigestDeliveryStatus(db, workerId, date);
}

async function releaseWorkerDigestDelivery(report) {
  if (!DATABASE_URL) return;
  const workerId = cleanUserId(report?.workerId);
  const date = isDateKey(report?.date) ? String(report.date) : "";
  if (!workerDigestRunKey(workerId, date)) return;
  await ensureWorkerDigestRunStore();
  await getPgPool().query(
    "delete from indus_worker_digest_runs where worker_id = $1 and report_date = $2::date and status = 'sending'",
    [workerId, date]
  );
}

async function purgeExpiredWorkerDigestRuns(db) {
  if (!DATABASE_URL) return Array.isArray(db?.workerDigestRuns) ? db.workerDigestRuns.length : 0;
  await ensureWorkerDigestRunStore();
  const result = await getPgPool().query("delete from indus_worker_digest_runs where coalesce(sent_at, created_at) < now() - interval '400 days'");
  return result.rowCount || 0;
}
async function purgeExpiredPersistedAuditLog({ force = false } = {}) {
  if (!DATABASE_URL) return 0;
  if (!force && Date.now() - auditLogStoreCleanupAt < 60 * 60_000) return 0;
  await ensureAuditLogStore();
  const result = await getPgPool().query("delete from indus_audit_log where created_at < now() - interval '30 days'");
  auditLogStoreCleanupAt = Date.now();
  return result.rowCount || 0;
}
async function appendAuditLogToPostgres(input) {
  if (!DATABASE_URL) return null;
  const event = buildAuditLogEvent(input);
  if (!event) return null;
  await ensureAuditLogStore();
  await getPgPool().query(
    `insert into indus_audit_log
      (id, actor_id, actor_name, action, target_type, target_id, severity, context, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz)`,
    [event.id, event.actorId, event.actorName, event.action, event.targetType, event.targetId, event.severity, JSON.stringify(event.context), event.createdAt]
  );
  await purgeExpiredPersistedAuditLog();
  return event;
}

async function persistedAuditLogForUser(user, limit = 500) {
  if (!DATABASE_URL || !user) return [];
  await ensureAuditLogStore();
  const safeLimit = Math.max(1, Math.min(AUDIT_LOG_MAX_EVENTS, Number(limit) || 500));
  const result = await getPgPool().query(
    `select id, actor_id, actor_name, action, target_type, target_id, severity, context, created_at
       from indus_audit_log
      where created_at >= now() - interval '30 days'
      order by created_at desc, id desc
      limit $1`,
    [safeLimit]
  );
  const db = {
    auditLog: normalizeAuditLog(result.rows.map((row) => ({
      id: row.id,
      actorId: row.actor_id,
      actorName: row.actor_name,
      action: row.action,
      targetType: row.target_type,
      targetId: row.target_id,
      severity: row.severity,
      context: row.context,
      createdAt: row.created_at
    })))
  };
  return visibleAuditLogForUser(db, user);
}

function securityHeaders(extra = {}, nonce = "") {
  const scriptSource = nonce ? `'self' 'nonce-${nonce}'` : "'self'";
  const styleSource = nonce ? `'self' 'nonce-${nonce}'` : "'self'";
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(self), microphone=(), geolocation=()",
    "Content-Security-Policy": `default-src 'self'; base-uri 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data: blob:; object-src 'none'; worker-src 'self'; script-src ${scriptSource}; style-src ${styleSource}`,
    ...(NODE_ENV === "production" ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
    ...extra
  };
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, securityHeaders({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  }));
  res.end(JSON.stringify(data));
}

function absoluteBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const proto = req.headers["x-forwarded-proto"] || (req.socket.encrypted ? "https" : "http");
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  return `${proto}://${host}`;
}

function validEmailAddress(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function safeAppReturnTo(value) {
  const path = String(value || "").trim();
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return "/";
  return path.slice(0, 2_000);
}

function sendText(res, status, text, type) {
  res.writeHead(status, securityHeaders({
    "Content-Type": type.includes("charset=") ? type : `${type}; charset=utf-8`,
    "Cache-Control": "no-store"
  }));
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // Edited images may carry a rendered JPEG plus a local original and
    // drawing instructions. Do not raise the limit on unrelated endpoints.
    const formPath = new URL(req.url, "http://local").pathname;
    const photoForm = req.method === "POST" && /^\/api\/(todos|advances|personal-purchases)$/.test(formPath)
      || req.method === "PUT" && /^\/api\/(todos|advances|personal-purchases)\/[^/]+$/.test(formPath);
    const limit = photoForm ? 16 * 1024 ** 2 : 6_000_000;
    let body = "", size = 0;
    // A multi-byte character in a caption can span two network packets.
    req.setEncoding("utf8");
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("Zahteva je bila prekinjena.")));
    req.on("data", (chunk) => {
      if (size > limit) return;
      size += photoForm ? Buffer.byteLength(chunk) : chunk.length;
      if (size > limit) {
        body = "";
        reject(Object.assign(new Error("Zahteva je prevelika."), { status: 413 }));
        return;
      }
      body += chunk;
    });
    req.on("end", () => {
      if (size > limit) return;
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(Object.assign(new Error("Neveljaven JSON."), { status: 400 }));
      }
    });
  });
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email || "",
    name: user.name,
    role: user.role,
    avatar: user.avatar || "",
    avatarInitial: user.avatarInitial || "",
    avatarColor: user.avatarColor || "",
    employmentType: user.employmentType || "contractor",
    workerKind: workerAccess.kind(user),
    timeEntryPermissionsConfigured: user.timeEntryPermissionsConfigured === true,
    timeEntryForIds: user.timeEntryPermissionsConfigured === true && Array.isArray(user.timeEntryForIds) ? user.timeEntryForIds : [user.id]
  };
}
function publicDirectoryUser(user) {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    workerKind: workerAccess.kind(user),
    avatarInitial: user.avatarInitial || "",
    avatarColor: user.avatarColor || "",
    employmentType: user.employmentType || "contractor",
    exportTitle: String(user.billing?.exportTitle || "")
  };
}

function visibleEntriesForUser(db, user) {
  const entries = db.entries || [];
  if (user.role === "boss") return entries;
  return entries.filter((entry) => (entry.syncUser || entry.createdBy) === user.id);
}

function todoAssignmentItems(db, todo) {
  if (!todo) return [];
  const groupId = String(todo.assignmentGroupId || "");
  if (!groupId) return [todo];
  const grouped = (db.todos || []).filter((item) => item.assignmentGroupId === groupId);
  return grouped.length ? grouped : [todo];
}

function todoAssignmentAssigneeIds(db, todo) {
  return [...new Set(todoAssignmentItems(db, todo)
    .map((item) => cleanUserId(item.syncUser || item.createdBy))
    .filter(Boolean))];
}

// A change marker belongs to the recipient, not to the task globally.  This
// keeps a co-worker's unread change visible even after another user reorders
// the task or opens their own assignment copy.
const TODO_CHANGE_NOTICE_FIELDS = new Set([
  "created", "manual", "client", "assignment", "title", "notes", "material",
  "status", "schedule", "attachments", "worker-billing", "client-billing"
]);

function cleanTodoChangeNotice(input, users = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const by = cleanUserId(input.by);
  const at = String(input.at || "");
  if (!by || !users?.[by] || !Number.isFinite(Date.parse(at))) return null;
  const fields = [...new Set((Array.isArray(input.fields) ? input.fields : [])
    .map((field) => String(field || "").trim())
    .filter((field) => TODO_CHANGE_NOTICE_FIELDS.has(field)))].slice(0, 16);
  if (!fields.length) return null;
  return {
    at: new Date(at).toISOString(),
    by,
    byName: String(input.byName || users[by]?.name || by).trim().slice(0, 120),
    kind: ["created", "manual", "updated"].includes(input.kind) ? input.kind : "updated",
    fields
  };
}

function cleanTodoChangeNotices(input, users = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const notices = {};
  for (const [userId, raw] of Object.entries(input)) {
    const id = cleanUserId(userId);
    if (!id || !users?.[id] || users[id].active === false) continue;
    const notice = cleanTodoChangeNotice(raw, users);
    // Old automatic markers are no longer inbox items. Audit history remains.
    if (notice?.kind === "manual") notices[id] = notice;
  }
  return notices;
}

function todoChangeNoticeForUser(todo, user) {
  // A time entry is an accounting record, not a task to be marked for other
  // participants. Its late-entry report and audit history stay available,
  // but it must never receive the green task-change marker.
  if (!todo || !user || TIME_ENTRY_TODO_STATUSES.has(String(todo.status || ""))) return null;
  const notice = cleanTodoChangeNotice(todo.changeNotices?.[user.id], { [user.id]: user, [todo.changeNotices?.[user.id]?.by]: { name: todo.changeNotices?.[user.id]?.byName || "" } });
  return notice?.kind === "manual" ? notice : null;
}

function todoChangeNoticeFields(previous = {}, next = {}, { created = false, manual = false, assignmentsChanged = false } = {}) {
  if (created) return ["created"];
  if (manual) return ["manual"];
  const equal = (fields) => JSON.stringify(fields.map((field) => previous?.[field] ?? null))
    === JSON.stringify(fields.map((field) => next?.[field] ?? null));
  const fields = [];
  if (!equal(["clientId", "client", "clientContactIds", "clientContacts"])) fields.push("client");
  if (!equal(["title"])) fields.push("title");
  if (!equal(["notes"])) fields.push("notes");
  if (!equal(["material", "materialAmount", "externalDelivery"])) fields.push("material");
  if (!equal(["status", "urgent", "ordered", "warranty", "imported", "calendarOnly", "workFromHome", "commuteEligible"])) fields.push("status");
  if (!equal(["date", "endDate", "start", "end"])) fields.push("schedule");
  if (!equal(["photos", "driveFiles"])) fields.push("attachments");
  if (!equal(["billingHourlyRate", "billingKm"])) fields.push("worker-billing");
  if (!equal(["clientBillableMinutes", "clientKm", "clientVehicle"])) fields.push("client-billing");
  if (assignmentsChanged) fields.push("assignment");
  return fields;
}

function todoChangeNoticeRecipientIds(db, todos, actor) {
  const recipients = new Set();
  for (const todo of todos || []) {
    const id = cleanUserId(todo?.syncUser || todo?.createdBy);
    if (id && db.users?.[id]?.active !== false) recipients.add(id);
  }
  for (const user of Object.values(db.users || {})) {
    if (user?.role === "boss" && user.active !== false) recipients.add(user.id);
  }
  recipients.delete(cleanUserId(actor?.id));
  return [...recipients];
}

function recordTodoChangeNotices(db, todos, actor, fields, kind = "updated", at = new Date().toISOString()) {
  if (kind !== "manual") return [];
  const taskTodos = (todos || []).filter((todo) => !TIME_ENTRY_TODO_STATUSES.has(String(todo?.status || "")));
  // Time entries have their own audit and late-entry paths; never add a task
  // marker that could remain permanently visible for a worker.
  if (!taskTodos.length) return [];
  const normalizedFields = [...new Set((Array.isArray(fields) ? fields : [])
    .map((field) => String(field || "").trim())
    .filter((field) => TODO_CHANGE_NOTICE_FIELDS.has(field)))];
  if (!normalizedFields.length) return [];
  const recipients = todoChangeNoticeRecipientIds(db, taskTodos, actor);
  if (!recipients.length) return [];
  const notice = {
    at: new Date(at).toISOString(),
    by: cleanUserId(actor?.id) || "system",
    byName: String(actor?.name || actor?.id || "Sistem").slice(0, 120),
    kind: ["created", "manual"].includes(kind) ? kind : "updated",
    fields: normalizedFields
  };
  for (const todo of taskTodos) {
    todo.changeNotices = cleanTodoChangeNotices(todo.changeNotices, db.users);
    for (const recipientId of recipients) todo.changeNotices[recipientId] = { ...notice, fields: [...notice.fields] };
  }
  return recipients;
}

function clearTodoChangeNoticesForUser(db, todo, user) {
  let changed = false;
  for (const assignmentTodo of todoAssignmentItems(db, todo)) {
    const notices = cleanTodoChangeNotices(assignmentTodo.changeNotices, db.users);
    if (notices[user.id]) {
      delete notices[user.id];
      changed = true;
    }
    assignmentTodo.changeNotices = notices;
  }
  return changed;
}

function todoSharedManualOrder(todo) {
  const value = Number(todo?.sharedManualOrder);
  return Number.isFinite(value) ? value : Number(todo?.order || 0);
}

function todoSharedManualBucket(todo) {
  return todo?.sharedManualBucket === "unsorted" ? "unsorted" : "sorted";
}

function todoManualOrderDomain(todo) {
  if (!todo || todo.done || TIME_ENTRY_TODO_STATUSES.has(todo.status)) return "";
  if (todo.urgent) return "urgent";
  if (ORDER_TODO_STATUSES.has(todo.status) || todo.status === "add_to_car") return "ordering";
  return "active";
}

function sharedManualTodoGroups(db, { domain = "", scope = "" } = {}) {
  const groups = new Map();
  const membership = new Map((db.taskGroupMembers || []).map(member => [member.id, member.groupId]));
  for (const todo of db.todos || []) {
    if (isTrashedTodo(todo)) continue;
    const groupId = String(todo.assignmentGroupId || todo.id || "");
    if (!groupId || (membership.get(groupId) || "") !== scope) continue;
    const current = groups.get(groupId) || { id: groupId, todos: [] };
    current.todos.push(todo);
    groups.set(groupId, current);
  }
  if (!scope) for (const entry of taskGroups.index(db).values()) {
    const card = taskGroups.card(entry.group);
    groups.set(card.id, { id: card.id, todos: [card], org: entry });
  }
  const records = [...groups.values()].map((group) => {
    group.todos.sort((left, right) => String(left.id || "").localeCompare(String(right.id || "")));
    group.todo = group.todos[0];
    group.domain = todoManualOrderDomain(group.todo);
    group.bucket = todoSharedManualBucket(group.todo);
    group.order = todoSharedManualOrder(group.todo);
    return group;
  }).filter((group) => !domain || group.domain === domain);
  records.sort((left, right) => {
    const bucket = Number(left.bucket === "sorted") - Number(right.bucket === "sorted");
    if (bucket) return bucket;
    const order = left.order - right.order;
    return order || left.id.localeCompare(right.id);
  });
  return records;
}

function userCanReorderSharedTodoGroup(user, group) {
  if (group?.org) return taskGroups.maySeeGroup(group.org, user);
  return user?.role === "boss" || group?.todos?.some((todo) => cleanUserId(todo.syncUser || todo.createdBy) === user?.id);
}

function sharedManualOrderBefore(db, { domain = "active", bucket = "unsorted" } = {}) {
  const values = sharedManualTodoGroups(db, { domain })
    .filter((group) => group.bucket === bucket)
    .map((group) => group.order)
    .filter(Number.isFinite);
  return (values.length ? Math.min(...values) : 0) - 1;
}

function writePlanningDate(todo, schedule, user, action, now) {
  const next = { ...todo, date: schedule.date, endDate: schedule.endDate, updatedAt: now,
    updatedBy: user.id, updatedByName: user.name, history: [...(todo.history || []), audit(user, action)] };
  next.revisionHistory = appendTodoRevision(todo, next, user, action, now);
  Object.assign(todo, next);
}

// An event can have several assignments, including an archived first row
// that supplies its shared fields in PostgreSQL. Validate the entire change
// before touching any row. Never use the viewer's filtered member list.
function prepareGroupSchedule(db, user, members, group, lockToken = "") {
  if (!group?.date) return {};
  const previous = taskGroups.scheduleIndex(db);
  const schedules = new Map();
  for (const todo of members) {
    if (!taskGroups.active(todo)) continue;
    const target = taskGroups.withGroupDate(todo, group);
    if (!taskGroups.sameDates(todo, target) || !taskGroups.sameDates(taskGroups.effectiveTodo(todo, previous), target)) {
      schedules.set(taskGroups.eventId(todo), target);
    }
  }
  if (!schedules.size) return {};
  const copies = db.todos.filter(todo => schedules.has(taskGroups.eventId(todo)));
  if (copies.some(todo => todoEditLockConflict(todo.id, user, lockToken))) {
    return { status: 409, error: "Nekdo trenutno ureja opravilo v skupini. Poskusi pozneje." };
  }
  if (copies.some(todo => !taskGroups.eligible(todo)) || payrollLockForTodos(db, copies) || clientBillLockForTodos(db, copies)) {
    return { status: 403, error: "Datuma ni mogoče spremeniti zaradi zaključenega opravila ali potrjenega obračuna." };
  }
  return { apply() {
    const now = new Date().toISOString();
    for (const todo of copies) {
      const target = schedules.get(taskGroups.eventId(todo));
      writePlanningDate(todo, target, user, "prevzet datum skupine: " + target.date, now);
    }
  } };
}

function timelineDates(db, previous, requestedDate, start, end) {
  const schedule = taskGroups.effectiveTodo({ ...previous, start, end }, taskGroups.scheduleIndex(db));
  const date = isDateKey(requestedDate) ? String(requestedDate) : schedule.date;
  const dateChanged = date !== schedule.date;
  const shift = dateChanged && schedule.date ? Math.round((Date.parse(date) - Date.parse(schedule.date)) / 86400000) : 0;
  return { date, endDate: shiftDateKey(todoEndDate(schedule), shift) || date, dateChanged };
}

function applyMonthPlacement(db, user, input) {
  return require("./month-placement").place(db, user, input, {
    locked: todo => todoAssignmentEditLockConflict(db, todo, user),
    validate(row, date) {
      if (row.folder) return; // prepareGroupSchedule checks every affected assignment.
      if (payrollLockForTodos(db, row.copies) || clientBillLockForTodos(db, row.copies)) {
        return { status: 403, error: "Premik ni mogoč zaradi potrjenega obračuna." };
      }
      const error = validateTodo({ ...row.todo, date, endDate: date }, { db, previousTodo: row.todo });
      if (error) return { status: 400, error };
    },
    reschedule(row, date, destination) {
      if (row.folder) {
        const group = row.folder.group;
        const next = taskGroupRecord(db, user, { date, endDate: date }, sharedManualOrderBefore, group);
        const result = prepareGroupSchedule(db, user, row.folder.todos, next);
        if (result.error) return result;
        result.apply?.();
        Object.assign(group, next);
        return;
      }
      const now = new Date().toISOString();
      const schedule = destination ? taskGroups.withGroupDate(row.todo, destination) : { date, endDate: date };
      const action = "prestavljen na " + schedule.date + " v koledarju";
      for (const todo of row.copies) writePlanningDate(todo, schedule, user, action, now);
    }
  });
}

function applySharedManualTodoOrder(db, user, input = {}) {
  const sourceId = String(input.sourceId || "").trim();
  const targetId = String(input.targetId || "").trim();
  const placement = input.placement === "after" ? "after" : "before";
  const requestedBucket = input.targetBucket === "unsorted" ? "unsorted" : input.targetBucket === "sorted" ? "sorted" : "";
  const locks = input.editLockTokens && typeof input.editLockTokens === "object" ? input.editLockTokens : {};
  const byTodoId = new Map((db.todos || []).map((todo) => [String(todo.id || ""), todo]));
  const sourceTodo = byTodoId.get(sourceId);
  const sourceEvent = sourceTodo ? taskGroups.eventId(sourceTodo) : sourceId;
  const previousMembers = db.taskGroupMembers || [];
  const fromGroupId = previousMembers.find(member => member.id === sourceEvent)?.groupId || "";
  const isMove = Object.hasOwn(input, "targetGroupId");
  const scope = isMove ? String(input.targetGroupId || "") : fromGroupId;
  if (isMove) {
    if (!taskGroups.active(sourceTodo) || !userCanReorderSharedTodoGroup(user, { todos: todoAssignmentItems(db, sourceTodo) })) {
      return { status: 403, error: "V skupino lahko premakneš le aktivno opravilo, ki ga smeš razvrščati." };
    }
    if (String(input.fromGroupId || "") !== fromGroupId) return { status: 409, error: "Opravilo je medtem zamenjalo skupino. Osveži pogled." };
    if (scope && !taskGroups.maySeeGroup(taskGroups.index(db).get(scope), user)) return { status: 404, error: "Ciljna skupina ni na voljo." };
  }
  const destinationGroup = scope && (db.taskGroups || []).find(group => group.id === scope);
  const nextMembers = isMove && fromGroupId !== scope
    ? [...previousMembers.filter(member => member.id !== sourceEvent), ...(destinationGroup
      ? [{ id: sourceEvent, groupId: scope }] : [])] : previousMembers;
  const allGroups = sharedManualTodoGroups({ ...db, taskGroupMembers: nextMembers }, { scope });
  const groupsById = new Map(allGroups.map(group => [group.id, group]));
  const source = groupsById.get(sourceEvent);
  if (!source || !source.domain) return { error: "Izbranega opravila ni mogoče ročno razvrščati." };
  if (!userCanReorderSharedTodoGroup(user, source)) return { status: 403, error: "Tega vrstnega reda ne smeš spreminjati." };
  for (const todo of source.todos) {
    if (source.org) continue;
    const lock = todoAssignmentEditLockConflict(db, todo, user, String(locks[sourceId] || locks[todo.id] || ""));
    if (lock) return { status: 409, error: `Opravilo trenutno ureja ${lock.lockedByName || lock.lockedById}.`, lock };
  }

  const targetTodo = targetId ? byTodoId.get(targetId) : null;
  const target = groupsById.get(targetTodo ? taskGroups.eventId(targetTodo) : targetId);
  if (targetId && (!target || target.id === source.id || target.domain !== source.domain)) {
    return { status: 400, error: "Opravili nista v isti skupini ročnega vrstnega reda." };
  }
  if (target && !userCanReorderSharedTodoGroup(user, target)) return { status: 403, error: "Tega vrstnega reda ne smeš spreminjati." };
  if (target) {
    for (const todo of target.todos) {
      if (target.org) continue;
      const lock = todoAssignmentEditLockConflict(db, todo, user, String(locks[todo.id] || ""));
      if (lock) return { status: 409, error: `Opravilo trenutno ureja ${lock.lockedByName || lock.lockedById}.`, lock };
    }
  }

  const domainGroups = allGroups.filter((group) => group.domain === source.domain);
  const sourceBucket = source.bucket;
  const destinationBucket = source.domain === "active"
    ? (target ? target.bucket : (requestedBucket || sourceBucket))
    : "sorted";
  const buckets = source.domain === "active" ? ["unsorted", "sorted"] : ["sorted"];
  const groupsByBucket = new Map(buckets.map((bucket) => [bucket, domainGroups.filter((group) => group.bucket === bucket)]));
  const canSee = (group) => userCanReorderSharedTodoGroup(user, group);
  const resultByBucket = new Map();

  if (sourceBucket === destinationBucket) {
    const base = [...(groupsByBucket.get(sourceBucket) || [])];
    const visible = base.filter(canSee);
    const sourceIndex = visible.findIndex((group) => group.id === source.id);
    if (sourceIndex < 0) return { status: 403, error: "Tega vrstnega reda ne smeš spreminjati." };
    const desired = visible.slice();
    desired.splice(sourceIndex, 1);
    let insertAt = target ? desired.findIndex((group) => group.id === target.id) : (placement === "after" ? desired.length : 0);
    if (insertAt < 0) return { status: 400, error: "Ciljno opravilo ni v tvojem pogledu." };
    if (target && placement === "after") insertAt += 1;
    desired.splice(insertAt, 0, source);
    let visibleIndex = 0;
    resultByBucket.set(sourceBucket, base.map((group) => canSee(group) ? desired[visibleIndex++] : group));
  } else {
    const sourceBase = [...(groupsByBucket.get(sourceBucket) || [])].filter((group) => group.id !== source.id);
    resultByBucket.set(sourceBucket, sourceBase);
    const destinationBase = [...(groupsByBucket.get(destinationBucket) || [])];
    const visible = destinationBase.filter(canSee);
    let insertAt = target ? visible.findIndex((group) => group.id === target.id) : (placement === "after" ? visible.length : 0);
    if (insertAt < 0) return { status: 400, error: "Ciljno opravilo ni v tvojem pogledu." };
    if (target && placement === "after") insertAt += 1;
    const desired = visible.slice();
    desired.splice(insertAt, 0, source);
    const desiredExisting = desired.filter((group) => group.id !== source.id);
    let visibleIndex = 0;
    const merged = destinationBase.map((group) => canSee(group) ? desiredExisting[visibleIndex++] : group);
    const before = desired[insertAt + 1];
    const after = desired[insertAt - 1];
    const baseIndex = before
      ? merged.findIndex((group) => group.id === before.id)
      : after
        ? merged.findIndex((group) => group.id === after.id) + 1
        : (placement === "after" ? merged.length : 0);
    merged.splice(Math.max(0, baseIndex), 0, source);
    resultByBucket.set(destinationBucket, merged);
  }
  for (const bucket of buckets) if (!resultByBucket.has(bucket)) resultByBucket.set(bucket, groupsByBucket.get(bucket) || []);

  const now = new Date().toISOString();
  if (nextMembers !== previousMembers) {
    const schedule = destinationGroup?.date ? destinationGroup : (db.taskGroups || []).find(group => group.id === fromGroupId);
    const result = prepareGroupSchedule(db, user, source.todos, schedule, String(locks[sourceId] || ""));
    if (result.error) return result;
    result.apply?.();
    db.taskGroupMembers = nextMembers;
  }
  for (const bucket of buckets) {
    const records = resultByBucket.get(bucket) || [];
    records.forEach((group, index) => {
      if (group.org) {
        group.org.group.sharedManualBucket = bucket;
        group.org.group.sharedManualOrder = index + 1;
        return;
      }
      for (const todo of group.todos) {
        todo.sharedManualBucket = bucket;
        todo.sharedManualOrder = index + 1;
      }
    });
  }
  if (source.org) return { changed: true, sourceGroupId: source.id };
  const sourceHistory = [...(source.todo.history || []), audit(user, "spremenjen skupni vrstni red")];
  for (const todo of source.todos) {
    todo.sharedManualOrderUpdatedAt = now;
    todo.sharedManualOrderUpdatedBy = user.id;
    todo.sharedManualOrderUpdatedByName = user.name;
    todo.history = sourceHistory;
  }
  return { changed: true, sourceGroupId: source.id };
}
function isTrashedTodo(todo) {
  return Boolean(String(todo?.trashedAt || "").trim());
}

function trashedTodoExpiresAt(todo) {
  const deletedAt = Date.parse(String(todo?.trashedAt || ""));
  return Number.isFinite(deletedAt) ? new Date(deletedAt + DELETED_TODO_RETENTION_MS).toISOString() : "";
}

function trashTodoGroup(db, todo, actor, now = new Date().toISOString()) {
  const assignmentItems = todoAssignmentItems(db, todo);
  const ids = new Set(assignmentItems.map((item) => String(item.id || "")).filter(Boolean));
  const name = String(actor?.name || actor?.id || "Sistem");
  db.todos = (db.todos || []).map((item) => !ids.has(String(item.id || "")) ? item : {
    ...item,
    trashedAt: now,
    trashedBy: String(actor?.id || "system"),
    trashedByName: name,
    updatedAt: now,
    updatedBy: String(actor?.id || "system"),
    updatedByName: name,
    history: [...(item.history || []), audit(actor || { id: "system", name }, "premaknjeno v Izbrisano")]
  });
  return (db.todos || []).filter((item) => ids.has(String(item.id || "")));
}

function restoreTrashedTodoGroup(db, todo, actor, now = new Date().toISOString()) {
  const assignmentItems = todoAssignmentItems(db, todo);
  const ids = new Set(assignmentItems.map((item) => String(item.id || "")).filter(Boolean));
  const name = String(actor?.name || actor?.id || "Sistem");
  db.todos = (db.todos || []).map((item) => !ids.has(String(item.id || "")) ? item : (() => {
    const restored = {
      ...item,
      updatedAt: now,
      updatedBy: String(actor?.id || "system"),
      updatedByName: name,
      history: [...(item.history || []), audit(actor || { id: "system", name }, "obnovljeno iz Izbrisano")]
    };
    delete restored.trashedAt;
    delete restored.trashedBy;
    delete restored.trashedByName;
    return restored;
  })());
  return (db.todos || []).filter((item) => ids.has(String(item.id || "")));
}

function managedDriveFilesForTodos(todos) {
  return [...new Map((todos || []).flatMap((todo) => todo.driveFiles || [])
    .filter((file) => Boolean(file?.managed)
      && String(file.ownerEmail || "").trim().toLowerCase() === GOOGLE_DRIVE_OWNER_EMAIL
      && validGoogleDriveId(file.fileId))
    .map((file) => [String(file.fileId), file])).values()];
}

function trashedTodoRetentionCandidates(db, now = Date.now()) {
  const currentMs = Number(now instanceof Date ? now.getTime() : now);
  const cutoff = (Number.isFinite(currentMs) ? currentMs : Date.now()) - DELETED_TODO_RETENTION_MS;
  const lockedTodos = lockedPayrollLineTodoIds(db);
  const billed = confirmedClientBillByEvent(db);
  const allByGroup = new Map();
  for (const todo of db.todos || []) {
    const groupId = String(todo.assignmentGroupId || todo.id || "");
    if (!groupId) continue;
    const group = allByGroup.get(groupId) || [];
    group.push(todo);
    allByGroup.set(groupId, group);
  }
  const groups = [];
  for (const [id, todos] of allByGroup) {
    // A legacy or restored snapshot can contain a deleted row that is still
    // locked. Never let the scheduled purge bypass a financial hold.
    if (billed.has(id)) continue;
    const fullyTrashedAndExpired = todos.length > 0 && todos.every((todo) => {
      const deletedAt = Date.parse(String(todo.trashedAt || ""));
      return isTrashedTodo(todo) && Number.isFinite(deletedAt) && deletedAt <= cutoff
        && !lockedTodos.has(String(todo.id || "")) && !pendingCorrectionsForTodo(db, todo).length;
    });
    if (!fullyTrashedAndExpired) continue;
    groups.push({ id, todos, managedDriveFiles: managedDriveFilesForTodos(todos) });
  }
  return { cutoffAt: new Date(cutoff).toISOString(), groups };
}

function purgeExpiredTrashedTodoGroups(db, now = Date.now(), approvedGroups = null) {
  const candidates = trashedTodoRetentionCandidates(db, now).groups;
  // Without caller-approved groups, preserve app-managed Drive files. The
  // scheduler deletes only files it owns and then explicitly approves a group.
  const requestedIds = Array.isArray(approvedGroups)
    ? new Set(approvedGroups.map((group) => String(group?.id || "")).filter(Boolean))
    : new Set(candidates.filter((group) => !group.managedDriveFiles.length).map((group) => group.id));
  const expiredIds = new Set(candidates.map((group) => group.id).filter((id) => requestedIds.has(id)));
  if (!expiredIds.size) return { groups: 0, todos: 0, attachments: 0, adHocClients: 0 };
  const beforeTodos = (db.todos || []).length;
  const beforeAttachments = Object.keys(db.attachments || {}).length;
  const beforeClients = (db.clients || []).length;
  db.todos = (db.todos || []).filter((todo) => !expiredIds.has(String(todo.assignmentGroupId || todo.id || "")));
  pruneUnusedTodoAttachments(db);
  pruneUnusedAdHocClients(db);
  return {
    groups: expiredIds.size,
    todos: beforeTodos - db.todos.length,
    attachments: beforeAttachments - Object.keys(db.attachments || {}).length,
    adHocClients: beforeClients - (db.clients || []).length
  };
}

function visibleTrashedTodosForUser(db, user) {
  const visible = (db.todos || []).filter((todo) => isTrashedTodo(todo)
    && (user.role === "boss" || todo.syncUser === user.id || todo.createdBy === user.id));
  const events = new Map();
  for (const todo of visible) {
    const key = String(todo.assignmentGroupId || todo.id || "");
    const current = events.get(key);
    if (!current || String(todo.trashedAt || "") > String(current.trashedAt || "")) events.set(key, todo);
  }
  const assignees = assignmentIndex(db.todos);
  return [...events.values()]
    .sort((left, right) => String(right.trashedAt || "").localeCompare(String(left.trashedAt || "")))
    .map((todo) => {
      const hydrated = hydrateTodoAttachments(db, {
        ...todo, assigneeIds: todo.assignmentGroupId ? [...assignees.get(todo.assignmentGroupId)] : todoAssignmentAssigneeIds(db, todo)
      });
      // Restoring uses the server copy. Never ship revision snapshots in the bin.
      const { completionRequests, changeNotices, history, revisionHistory, ...publicTodo } = hydrated;
      return { ...publicTodo, restoreUntil: trashedTodoExpiresAt(todo) };
    });
}

const WORKER_SETTLEMENT_FIELDS = ["billingHourlyRate", "billingKm", "workFromHome"];
const CLIENT_SETTLEMENT_FIELDS = ["clientBillableMinutes", "clientKm", "clientVehicle", "warranty", "notes", "material"];
function settlementEditPolicy(todo, user, clientLocked, workerLocked) {
  return {
    clientLocked, workerLocked,
    fields: user.role === "boss" && (clientLocked || workerLocked)
      ? [...(!workerLocked && TIME_ENTRY_TODO_STATUSES.has(todo.status) ? WORKER_SETTLEMENT_FIELDS : []),
        ...(!clientLocked ? CLIENT_SETTLEMENT_FIELDS : [])] : []
  };
}
function todoSettlementEdit(db, todo, user) {
  const clientLocked = Boolean(clientBillLockForTodos(db, [todo]));
  const workerLocked = Boolean(payrollLockForTodos(db, [todo]));
  return settlementEditPolicy(todo, user, clientLocked, workerLocked);
}
function rejectPayrollTodoChange(db, todos, res) {
  if (!payrollLockForTodos(db, todos)) return false;
  sendJson(res, 403, { error: "Podatki delavca in skupni podatki so zaklenjeni s potrjenim obračunom delavca. Urejaš lahko samo še odprte podatke za stranko." });
  return true;
}

// Request-local indexes: never cache a lock or an assignment across mutations.
function assignmentIndex(todos) {
  const assignees = new Map();
  for (const todo of todos || []) {
    if (!todo.assignmentGroupId) continue;
    const worker = cleanUserId(todo.syncUser || todo.createdBy);
    if (!assignees.has(todo.assignmentGroupId)) assignees.set(todo.assignmentGroupId, new Set());
    if (worker) assignees.get(todo.assignmentGroupId).add(worker);
  }
  return assignees;
}

function todoListIndexes(db) {
  const assignees = assignmentIndex(db.todos);
  const payrollLocks = new Map(), workerCorrections = new Map(), clientCorrections = new Map();
  for (const payroll of db.payrolls || []) {
    if (!["archiving", "confirmed", "paid"].includes(payroll.status) || !payroll.workerId) continue;
    for (const line of payroll.lines || []) {
      const id = String(line?.todoId || "");
      if (!id) continue;
      if (!payrollLocks.has(id)) payrollLocks.set(id, new Set());
      payrollLocks.get(id).add(String(payroll.workerId));
    }
  }
  for (const item of db.settlementCorrections || []) {
    if (item?.status !== "pending" || !["worker", "client"].includes(item.type)) continue;
    const worker = item.type === "worker";
    const map = worker ? workerCorrections : clientCorrections;
    const id = String((worker ? item.todoId : item.eventId) || "");
    if (!map.has(id)) map.set(id, []);
    map.get(id).push({ id: item.id, delta: item.delta, effectiveDate: item.effectiveDate });
  }
  return { assignees, payrollLocks, workerCorrections, clientCorrections, bills: confirmedClientBillByEvent(db) };
}

function visibleTodosForUser(db, user, { includeHistoryFor = null } = {}) {
  const schedules = taskGroups.scheduleIndex(db);
  const idx = todoListIndexes(db);
  const todos = (db.todos || []).filter((todo) => !isTrashedTodo(todo));
  const visible = user.role === "boss"
    ? todos
    : todos.filter((todo) => todo.syncUser === user.id || todo.createdBy === user.id);
  return visible.map((todo) => {
    const hydrated = hydrateTodoAttachments(db, {
      ...taskGroups.effectiveTodo(todo, schedules),
      assigneeIds: todo.assignmentGroupId ? [...idx.assignees.get(todo.assignmentGroupId)] : todoAssignmentAssigneeIds(db, todo)
    });
    const { completionRequests, history, revisionHistory, changeNotices, ...publicTodo } = hydrated;
    const eventId = todoBillingEventId(todo);
    const bill = idx.bills.get(eventId);
    const workerLocked = idx.payrollLocks.get(String(todo.id))?.has(payrollWorkerForTodo(todo)) || false;
    const worker = idx.workerCorrections.get(String(todo.id)) || [];
    const client = idx.clientCorrections.get(eventId) || [];
    return {
      ...publicTodo,
      changeNotice: todoChangeNoticeForUser(todo, user),
      // A boss can switch into an individual worker's view.  Preserve the
      // worker's private marker for that *view* as well, otherwise a task
      // marked for Ibro looked unmarked while Bojan was looking at Ibro's
      // manual list.  The client never receives this map for a worker.
      ...(user.role === "boss" && !TIME_ENTRY_TODO_STATUSES.has(String(todo.status || ""))
        ? { changeNoticesByUser: cleanTodoChangeNotices(todo.changeNotices, db.users) }
        : {}),
      ...(user.role === "boss" ? (includeHistoryFor?.has(todo.id) ? { history, revisionHistory } : { historyDeferred: true }) : {}),
      clientSettlement: clientSettlementFromBill(bill),
      settlementEdit: settlementEditPolicy(todo, user, Boolean(bill), workerLocked),
      settlement: { pending: Boolean(worker.length || client.length), worker, client }
    };
  });
}

// The normal list endpoint intentionally prepares every visible task.  Links
// in e-mail, however, open exactly one task.  Keeping that lookup focused
// avoids hydrating every attachment and assignment before the editor appears.
function visibleTodoForUser(db, user, id) {
  const todoId = String(id || "");
  const todo = (db.todos || []).find((item) => String(item?.id || "") === todoId);
  if (!todo || isTrashedTodo(todo) || !canManageTodo(user, todo)) return null;
  const hydrated = hydrateTodoAttachments(db, {
    ...taskGroups.effectiveTodo(todo, taskGroups.scheduleIndex(db)),
    assigneeIds: todoAssignmentAssigneeIds(db, todo)
  });
  const { completionRequests, history, revisionHistory, changeNotices, ...publicTodo } = hydrated;
  const corrections = pendingCorrectionsForTodo(db, todo);
  return {
    ...publicTodo,
    changeNotice: todoChangeNoticeForUser(todo, user),
    ...(user.role === "boss" && !TIME_ENTRY_TODO_STATUSES.has(String(todo.status || ""))
      ? { changeNoticesByUser: cleanTodoChangeNotices(todo.changeNotices, db.users) }
      : {}),
    ...(user.role === "boss" ? { history, revisionHistory } : {}),
    clientSettlement: clientSettlementForTodo(db, todo),
    settlementEdit: todoSettlementEdit(db, todo, user),
    settlement: corrections.length ? { pending: true, worker: corrections.filter((item) => item.type === "worker").map((item) => ({ id: item.id, delta: item.delta, effectiveDate: item.effectiveDate })), client: corrections.filter((item) => item.type === "client").map((item) => ({ id: item.id, delta: item.delta, effectiveDate: item.effectiveDate })) } : { pending: false, worker: [], client: [] }
  };
}

function hydrateDebtAttachments(db, debt) {
  return hydrateTodoAttachments(db, { ...debt, photos: debt.photos || [] });
}

function visibleDebtsForUser(db, user) {
  const debts = db.debts || [];
  const visible = user.role === "boss" ? debts : debts.filter((debt) => debt.person === user.id);
  return visible.map((debt) => hydrateDebtAttachments(db, debt));
}

function visibleAdvancesForUser(db, user) {
  return visibleDebtsForUser(db, user).filter((debt) => debt.type === "advance");
}

function visiblePersonalPurchasesForUser(db, user) {
  return visibleDebtsForUser(db, user).filter((debt) => debt.type === "personal_purchase");
}

// A worker can occasionally receive a payment from the client while doing the
// work. This is not an advance and it is not payment for hours: it is a
// separate, auditable credit on that worker's settlement.
function visibleClientReceiptsForUser(db, user) {
  return visibleDebtsForUser(db, user).filter((debt) => debt.type === "client_receipt");
}

function canManageEntry(user, entry) {
  if (!entry) return false;
  if (user.role === "boss") return true;
  return (entry.syncUser || entry.createdBy) === user.id;
}

function publicEntryEditLock(lock) {
  return {
    entryId: lock.entryId,
    lockedById: lock.userId,
    lockedByName: lock.userName,
    expiresAt: new Date(lock.expiresAt).toISOString()
  };
}

function activeEntryEditLock(entryId, now = Date.now()) {
  const id = String(entryId || "");
  const lock = entryEditLocks.get(id);
  if (!lock) return null;
  if (lock.expiresAt <= now) {
    entryEditLocks.delete(id);
    return null;
  }
  return lock;
}

function acquireEntryEditLock(entryId, user, lockToken = "", now = Date.now()) {
  const id = String(entryId || "");
  const active = activeEntryEditLock(id, now);
  if (active && (active.userId !== user.id || active.token !== String(lockToken || ""))) {
    return { ok: false, lock: publicEntryEditLock(active) };
  }
  const lock = {
    entryId: id,
    userId: user.id,
    userName: user.name || user.id,
    token: active?.token || crypto.randomBytes(18).toString("hex"),
    expiresAt: now + ENTRY_EDIT_LOCK_TTL_MS
  };
  entryEditLocks.set(id, lock);
  return { ok: true, token: lock.token, lock: publicEntryEditLock(lock) };
}

function entryEditLockConflict(entryId, user, lockToken = "", now = Date.now()) {
  const active = activeEntryEditLock(entryId, now);
  if (!active) return null;
  if (active.userId === user.id && active.token === String(lockToken || "")) return null;
  return publicEntryEditLock(active);
}

function releaseEntryEditLock(entryId, user, lockToken = "", now = Date.now()) {
  const active = activeEntryEditLock(entryId, now);
  if (!active) return true;
  if (active.userId !== user.id || active.token !== String(lockToken || "")) return false;
  entryEditLocks.delete(String(entryId || ""));
  return true;
}

function publicTodoEditLock(lock) {
  return {
    todoId: lock.todoId,
    lockedById: lock.userId,
    lockedByName: lock.userName,
    expiresAt: new Date(lock.expiresAt).toISOString()
  };
}

function activeTodoEditLock(todoId, now = Date.now()) {
  const id = String(todoId || "");
  const lock = todoEditLocks.get(id);
  if (!lock) return null;
  if (lock.expiresAt <= now) {
    todoEditLocks.delete(id);
    return null;
  }
  return lock;
}

function acquireTodoEditLock(todoId, user, lockToken = "", now = Date.now()) {
  const id = String(todoId || "");
  const active = activeTodoEditLock(id, now);
  if (active && (active.userId !== user.id || active.token !== String(lockToken || ""))) {
    return { ok: false, lock: publicTodoEditLock(active) };
  }
  const lock = {
    todoId: id,
    userId: user.id,
    userName: user.name || user.id,
    token: active?.token || crypto.randomBytes(18).toString("hex"),
    expiresAt: now + TODO_EDIT_LOCK_TTL_MS
  };
  todoEditLocks.set(id, lock);
  return { ok: true, token: lock.token, lock: publicTodoEditLock(lock) };
}

function todoEditLockConflict(todoId, user, lockToken = "", now = Date.now()) {
  const active = activeTodoEditLock(todoId, now);
  if (!active) return null;
  if (active.userId === user.id && active.token === String(lockToken || "")) return null;
  return publicTodoEditLock(active);
}

function ownsTodoAssignmentEditLock(db, todo, user, lockToken = "", now = Date.now()) {
  const token = String(lockToken || "");
  const items = todoAssignmentItems(db, todo);
  return Boolean(token && items.length && items.every((item) => {
    const lock = activeTodoEditLock(item.id, now);
    return lock?.userId === user.id && lock.token === token;
  }));
}

function releaseTodoEditLock(todoId, user, lockToken = "", now = Date.now()) {
  const active = activeTodoEditLock(todoId, now);
  if (!active) return true;
  if (active.userId !== user.id || active.token !== String(lockToken || "")) return false;
  todoEditLocks.delete(String(todoId || ""));
  return true;
}

function todoAssignmentEditLockConflict(db, todo, user, lockToken = "", now = Date.now()) {
  for (const item of todoAssignmentItems(db, todo)) {
    const conflict = todoEditLockConflict(item.id, user, lockToken, now);
    if (conflict) return conflict;
  }
  return null;
}

function acquireTodoEditLockGroup(todoId, assignmentIds, user, lockToken = "", now = Date.now()) {
  const ids = [...new Set((assignmentIds || []).map((id) => String(id || "")).filter(Boolean))];
  const targetId = String(todoId || "");
  if (targetId && !ids.includes(targetId)) ids.push(targetId);
  for (const id of ids) {
    const conflict = todoEditLockConflict(id, user, lockToken, now);
    if (conflict) return { ok: false, lock: conflict };
  }
  const existing = ids.map((id) => activeTodoEditLock(id, now)).find(Boolean);
  const token = existing?.token || crypto.randomBytes(18).toString("hex");
  for (const id of ids) {
    todoEditLocks.set(id, {
      todoId: id,
      userId: user.id,
      userName: user.name || user.id,
      token,
      expiresAt: now + TODO_EDIT_LOCK_TTL_MS
    });
  }
  const lock = activeTodoEditLock(targetId, now);
  return { ok: true, token, lock: publicTodoEditLock(lock) };
}

function releaseTodoEditLockGroup(todoId, assignmentIds, user, lockToken = "", now = Date.now()) {
  const ids = [...new Set((assignmentIds || []).map((id) => String(id || "")).filter(Boolean))];
  const targetId = String(todoId || "");
  if (targetId && !ids.includes(targetId)) ids.push(targetId);
  return ids.map((id) => releaseTodoEditLock(id, user, lockToken, now)).every(Boolean);
}

function acquireTodoAssignmentEditLock(db, todo, user, lockToken = "", now = Date.now()) {
  const items = todoAssignmentItems(db, todo);
  const conflict = todoAssignmentEditLockConflict(db, todo, user, lockToken, now);
  if (conflict) return { ok: false, lock: conflict };
  return acquireTodoEditLockGroup(todo.id, items.map((item) => item.id), user, lockToken, now);
}

function releaseTodoAssignmentEditLock(db, todo, user, lockToken = "", now = Date.now()) {
  return releaseTodoEditLockGroup(todo.id, todoAssignmentItems(db, todo).map((item) => item.id), user, lockToken, now);
}

function canManageTodo(user, todo) {
  if (!todo) return false;
  if (user.role === "boss") return true;
  return todo.syncUser === user.id || todo.createdBy === user.id;
}

// A source project is not user-entered decoration: it is the durable link
// between a completed hour entry and the task from which it was created.
// New links are accepted only from a task the user can actually open. Later
// edits retain the stored snapshot, even if that original task was deleted.
function preserveTimeEntrySourceProject(db, user, todo, previous = null) {
  if (todo.status !== "execution") {
    return { todo: { ...todo, sourceProjectTodoId: "", sourceProjectTitle: "" }, error: "" };
  }
  const priorId = previous?.status === "execution" ? String(previous.sourceProjectTodoId || "").trim() : "";
  if (previous) {
    if (!priorId && todo.sourceProjectTodoId) {
      return { todo, error: "Izvornega opravila za obstoječ vpis ur ni mogoče naknadno nastaviti." };
    }
    const source = priorId ? (db.todos || []).find((item) => item.id === priorId) : null;
    return {
      todo: {
        ...todo,
        sourceProjectTodoId: priorId,
        sourceProjectTitle: priorId ? String(previous.sourceProjectTitle || source?.title || "").trim().slice(0, 300) : ""
      },
      error: ""
    };
  }
  const sourceId = String(todo.sourceProjectTodoId || "").trim();
  if (!sourceId) return { todo, error: "" };
  const source = (db.todos || []).find((item) => item.id === sourceId);
  if (!source || isTrashedTodo(source) || !canManageTodo(user, source)
      || !PROJECT_HOURS_SOURCE_STATUSES.has(source.status)) {
    return { todo, error: "Izvorno opravilo ni na voljo za vpis ur." };
  }
  return {
    todo: { ...todo, sourceProjectTodoId: source.id, sourceProjectTitle: String(source.title || "").trim().slice(0, 300) },
    error: ""
  };
}
function sourceTodoForNewEntry(db, user, entry) {
  const sourceTodoId = String(entry.sourceTodoId || "");
  const todo = (db.todos || []).find((item) => item.id === sourceTodoId);
  if (!todo || isTrashedTodo(todo) || !canManageTodo(user, todo)) return null;
  if (!todo.date || todo.date !== entry.date) return null;
  if ((db.entries || []).some((item) => item.sourceTodoId === sourceTodoId)) return null;
  return todo;
}

function cleanUserId(value) {
  const id = String(value || "").trim();
  return /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id) ? id : "";
}

const EMPLOYMENT_TYPES = new Set(["contractor", "employee"]);

function timeEntryTargetIds(db, user) {
  if (!user || typeof user !== "object") return [];
  const users = db?.users && typeof db.users === "object" ? db.users : {};
  return workerAccess.targets(Object.values(users), user).map(worker => worker.id);
}

function canRecordHoursFor(db, user, workerId) {
  const targetId = cleanUserId(workerId);
  if (!user || user.active === false || !targetId || !db?.users?.[targetId] || db.users[targetId].active === false) return false;
  if (user.role === "boss") return true;
  return timeEntryTargetIds(db, user).includes(targetId);
}

function normalizeWorkerProfile(id, user, users = {}) {
  if (!user || typeof user !== "object") return false;
  let changed = false;
  const workerKind = workerAccess.kind(user);
  if (user.workerKind !== workerKind) { user.workerKind = workerKind; changed = true; }
  const active = user.role === "boss" ? true : user.active !== false;
  if (user.active !== active) {
    user.active = active;
    changed = true;
  }
  const employmentType = EMPLOYMENT_TYPES.has(String(user.employmentType || ""))
    ? String(user.employmentType)
    : "contractor";
  if (user.employmentType !== employmentType) {
    user.employmentType = employmentType;
    changed = true;
  }
  // Old values are inert until the boss explicitly saves the new permissions.
  // An explicit empty allowlist must stay empty (do not silently add self).
  const configured = user.timeEntryPermissionsConfigured === true;
  const ids = active ? [...new Set([...(configured ? [] : [id]), ...(Array.isArray(user.timeEntryForIds) ? user.timeEntryForIds : [])]
    .map(cleanUserId)
    .filter(targetId => Boolean(users[targetId]) && users[targetId].active !== false))] : [];
  if (JSON.stringify(user.timeEntryForIds || []) !== JSON.stringify(ids)) {
    user.timeEntryForIds = ids;
    changed = true;
  }
  return changed;
}

function auditLogCsvCell(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return '"' + String(text).replaceAll('"', '""') + '"';
}

function auditLogCsv(events = []) {
  const header = ["Čas", "Uporabnik", "Dejanje", "Vrsta", "ID", "Stopnja", "Kontekst"];
  const rows = events.map((event) => [
    event.createdAt || "",
    event.actorName || event.actorId || "",
    event.action || "",
    event.targetType || "",
    event.targetId || "",
    event.severity || "info",
    event.context || {}
  ]);
  return "\uFEFF" + [header, ...rows].map((row) => row.map(auditLogCsvCell).join(",")).join("\r\n") + "\r\n";
}

function xlsxXml(value) {
  return String(value ?? "").replace(/[&<>\"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;"
  })[character]);
}

function xlsxColumnName(index) {
  let value = "";
  for (let number = index; number > 0; number = Math.floor((number - 1) / 26)) value = String.fromCharCode(65 + ((number - 1) % 26)) + value;
  return value;
}

function xlsxDateSerial(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) return "";
  return Math.round((Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) - Date.UTC(1899, 11, 30)) / 86400000);
}

function xlsxTimeSerial(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ""));
  if (!match) return "";
  return (Number(match[1]) * 60 + Number(match[2])) / 1440;
}

function xlsxCell(reference, value, style = 0, formula = "") {
  const styleAttribute = style ? ` s="${style}"` : "";
  if (formula) return `<c r="${reference}"${styleAttribute}><f>${xlsxXml(formula)}</f>${Number.isFinite(value) ? `<v>${value}</v>` : ""}</c>`;
  if (typeof value === "number" && Number.isFinite(value)) return `<c r="${reference}"${styleAttribute}><v>${value}</v></c>`;
  if (value === null || value === undefined || value === "") return `<c r="${reference}"${styleAttribute}/>`;
  return `<c r="${reference}" t="inlineStr"${styleAttribute}><is><t${/^\s|\s$/.test(String(value)) ? " xml:space=\"preserve\"" : ""}>${xlsxXml(value)}</t></is></c>`;
}

function xlsxSheetXml(rows = [], columns = []) {
  const dimension = `A1:${xlsxColumnName(Math.max(1, columns.length))}${Math.max(1, rows.length)}`;
  const columnXml = columns.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join("");
  const rowXml = rows.map((row, rowIndex) => `<row r="${rowIndex + 1}">${row.map((cell, columnIndex) => xlsxCell(`${xlsxColumnName(columnIndex + 1)}${rowIndex + 1}`, cell.value, cell.style, cell.formula)).join("")}</row>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="${dimension}"/><sheetViews><sheetView workbookViewId="0" showGridLines="0"><selection activeCell="A1" sqref="A1"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="18"/><cols>${columnXml}</cols><sheetData>${rowXml}</sheetData><autoFilter ref="A5:${xlsxColumnName(Math.max(1, columns.length))}${Math.max(5, rows.length)}"/></worksheet>`;
}

function dailyReportBossEmail(db) {
  const boss = Object.values(db?.users || {}).find((user) => user?.role === "boss" && user.active !== false);
  return String(boss?.email || GOOGLE_DRIVE_OWNER_EMAIL || "").trim().toLowerCase();
}

function workerDailyReportSettings(db, worker) {
  const settings = worker?.dailyReport && typeof worker.dailyReport === "object" ? worker.dailyReport : {};
  const requestedRecipient = String(settings.recipientEmail || "").trim().toLowerCase();
  const fallbackRecipient = dailyReportBossEmail(db);
  return {
    // Keep the established daily-report behaviour for existing workers, while
    // allowing the boss to turn it off per worker.
    emailEnabled: settings.emailEnabled !== false,
    recipientEmail: validEmailAddress(requestedRecipient) ? requestedRecipient : fallbackRecipient,
    includeZeroHours: settings.includeZeroHours === true
  };
}

function shouldSendWorkerDailyReport(report, settings) {
  if (!settings?.emailEnabled || !validEmailAddress(settings.recipientEmail)) return false;
  return Boolean(settings.includeZeroHours)
    || Number(report?.totals?.hours || 0) > 0
    // A warning has operational value even when the calculated total is zero.
    || (report?.warnings || []).length > 0;
}

function workerHasBusinessData(db, userId) {
  const targetId = cleanUserId(userId);
  if (!targetId) return false;
  const refersToUser = (value) => {
    if (!value || typeof value !== "object") return false;
    for (const [key, candidate] of Object.entries(value)) {
      if (["syncUser", "createdBy", "updatedBy", "trashedBy", "workerId", "person", "creditedWorkerId", "archivedBy", "userId", "assigneeId"].includes(key) && String(candidate || "") === targetId) return true;
      if (["assigneeIds", "recipientUserIds", "userIds", "workerIds"].includes(key) && Array.isArray(candidate) && candidate.map(String).includes(targetId)) return true;
      if (candidate && typeof candidate === "object" && refersToUser(candidate)) return true;
    }
    return false;
  };
  return [db.entries, db.todos, db.absences, db.debts, db.advances, db.personalPurchases, db.payrolls, db.clientBills, db.billingLocks, db.auditLog]
    .some((collection) => Array.isArray(collection) && collection.some(refersToUser));
}

function applyWorkerProfileEdit(db, user, id, body) {
  const worker = db.users?.[id];
  if (!worker) {
    throw Object.assign(new Error("Delavec ne obstaja."), { status: 404 });
  }
  const name = String(body.name || "").trim().replace(/\s+/g, " ").slice(0, 120);
  const email = String(body.email || "").trim().toLowerCase();
  if (!name) {
    throw Object.assign(new Error("Vpiši ime delavca."), { status: 400 });
  }
  if (email && !validEmailAddress(email)) {
    throw Object.assign(new Error("Google e-pošta ni pravilna."), { status: 400 });
  }
  if (email && Object.values(db.users || {}).some((candidate) => candidate.id !== id && String(candidate.email || "").toLowerCase() === email)) {
    throw Object.assign(new Error("Ta Google e-pošta je že dodeljena drugemu delavcu."), { status: 409 });
  }
  const active = worker.role === "boss" ? true : body.active !== false;
  const avatarInitial = String(body.avatarInitial ?? worker.avatarInitial ?? "");
  const avatarColor = String(body.avatarColor ?? worker.avatarColor ?? "");
  if ((avatarInitial && !/^[ABCČDEFGHIJKLMNOPRSŠTUVZŽabcčdefghijklmnoprsštuvzž]$/.test(avatarInitial))
      || (avatarColor && !/^#[0-9a-f]{6}$/i.test(avatarColor))) {
    throw Object.assign(new Error("Izberi eno črko slovenske abecede in veljavno barvo."), { status: 400 });
  }
  const permissionsProvided = Object.hasOwn(body, "timeEntryForIds");
  if (permissionsProvided && (!Array.isArray(body.timeEntryForIds)
      || body.timeEntryForIds.some(targetId => typeof targetId !== "string" || !cleanUserId(targetId)
        || !Object.hasOwn(db.users, targetId) || (db.users[targetId].active === false && !(targetId === id && active))))) {
    throw Object.assign(new Error("Za vpis ur izberi samo aktivne delavce."), { status: 400 });
  }
  const timeEntryForIds = permissionsProvided ? [...new Set(body.timeEntryForIds)]
    : Array.isArray(worker.timeEntryForIds) ? worker.timeEntryForIds : [id];
  const previousTimeEntryForIds = timeEntryTargetIds(db, worker);
  const billing = body.billing === undefined ? null : normalizeWorkerBillingInput(db, id, body.billing);
  if (body.billing !== undefined && !billing) {
    throw Object.assign(new Error("Vnesi veljavno urno postavko, kilometrino in pot v službo."), { status: 400 });
  }
  const currentDailyReport = workerDailyReportSettings(db, worker);
  const requestedDailyReport = body.dailyReport && typeof body.dailyReport === "object" ? body.dailyReport : currentDailyReport;
  const reportEmailEnabled = requestedDailyReport.emailEnabled !== false;
  const requestedReportRecipient = String(requestedDailyReport.recipientEmail || "").trim().toLowerCase();
  const reportRecipientEmail = requestedReportRecipient || dailyReportBossEmail(db);
  if (reportEmailEnabled && !validEmailAddress(reportRecipientEmail)) {
    throw Object.assign(new Error("Vpiši veljaven e-poštni naslov za dnevna poročila."), { status: 400 });
  }
  if (requestedReportRecipient && !validEmailAddress(requestedReportRecipient)) {
    throw Object.assign(new Error("E-poštni naslov za dnevna poročila ni pravilen."), { status: 400 });
  }
  worker.name = name;
  worker.email = email;
  worker.active = active;
  worker.avatarInitial = avatarInitial;
  worker.avatarColor = avatarColor;
  worker.employmentType = "contractor";
  if (billing) worker.billing = billing;
  worker.timeEntryForIds = active ? timeEntryForIds : [];
  if (permissionsProvided && worker.role !== "boss") worker.timeEntryPermissionsConfigured = true;
  worker.dailyReport = {
    emailEnabled: reportEmailEnabled,
    recipientEmail: reportRecipientEmail,
    includeZeroHours: requestedDailyReport.includeZeroHours === true
  };
  for (const candidate of Object.values(db.users || {})) {
    if (!candidate || candidate.id === id) continue;
    if (!active && Array.isArray(candidate.timeEntryForIds)) candidate.timeEntryForIds = candidate.timeEntryForIds.filter((targetId) => targetId !== id);
  }
  normalizeWorkerProfile(id, worker, db.users);
  recordAuditLog(db, {
    actor: user,
    action: "spremenjen delavec",
    targetType: "worker",
    targetId: id,
    context: { userId: id, name, hasGoogleLogin: Boolean(email), active: worker.active, employmentType: worker.employmentType, previousTimeEntryForIds, timeEntryForIds: timeEntryTargetIds(db, worker), dailyReport: worker.dailyReport }
  });
}

function publicWorkerManagementUser(db, user) {
  return {
    id: user.id,
    name: user.name || user.id,
    email: user.email || "",
    role: user.role || "worker",
    workerKind: workerAccess.kind(user),
    active: user.active !== false,
    lanPasswordConfigured: Boolean(user.lanPasswordHash),
    avatarInitial: user.avatarInitial || "",
    avatarColor: user.avatarColor || "",
    employmentType: user.employmentType || "contractor",
    timeEntryPermissionsConfigured: user.timeEntryPermissionsConfigured === true,
    timeEntryForIds: timeEntryTargetIds(db, user),
    dailyReport: workerDailyReportSettings(db, user),
    billing: {
      hourlyRate: defaultHourlyRateForUser(db, user.id),
      commuteKmOneWay: commuteKmOneWayForUser(db, user.id),
      commuteKmRate: workerCommuteKmRateForUser(db, user.id),
      exportTitle: String(user.billing?.exportTitle || ""),
      workerOwnVehicleKmRate: workerKmRateForUser(db, user.id)
    }
  };
}
function nonnegativeNumber(value, fallback = null, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === "" || value === null || value === undefined) return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= maximum ? number : fallback;
}

const PAYROLL_STATUSES = new Set(["draft", "archiving", "confirmed", "paid"]);
const PAYROLL_PAID_TODO_STATUSES = new Set(TIME_ENTRY_TODO_STATUSES);
const CLIENT_BILL_STATUSES = new Set(["confirmed"]);

function isDateKey(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));
}
function serverDateKey(now = new Date()) {
  const fields = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Ljubljana", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(now).reduce((result, part) => ({ ...result, [part.type]: part.value }), {});
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function canManageFinancialEntry(user, entry, now = new Date()) {
  if (!user || !entry) return false;
  if (user.role === "boss") return true;
  return entry.person === user.id && entry.date === serverDateKey(now);
}

function financialEntryAccessError(user, entry, label) {
  if (user?.role === "boss") return "";
  if (entry?.person !== user?.id) return `Lahko urejas samo svoj ${label}.`;
  return `Delavec lahko ${label} popravi ali izbriše samo na dan vnosa.`;
}

const { payrollRange, payrollNextDate, payrollSequenceError, isPayrollMonth, payrollPeriodEnded, scheduledPayrollMinutesForTodo, payrollMinutesForTodo, payrollLineForTodo, commuteKmOneWayForUser, withDailyCommuteInPayroll, payrollTotals, payrollAdvances, payrollPersonalPurchases, payrollClientReceipts, payrollWorkerForTodo, normalizePayroll, finalizePayrollAmounts, lockedPayrollLineTodoIds, lockedPayrollFinancialIds, buildPayrollSnapshot, payrollForUser, payrollLockForTodos } = require("./payroll-rules").createPayrollRules({
  isDateKey, nonnegativeNumber, defaultHourlyRateForUser, cleanUserId, signedNumber: (...args) => signedNumber(...args), isTrashedTodo, correctionPayrollLine: (...args) => correctionPayrollLine(...args), PAYROLL_STATUSES, PAYROLL_PAID_TODO_STATUSES
});

// Confirmed payrolls/client bills are immutable.  A later edit produces a
// correction row; the following account contains just that difference.

// Customer-billable time is deliberately independent from the worker's
// attendance. null means automatic mode: it follows the actual worker
// duration. A number is a boss-approved manual amount, rounded to the same
// quarter-hour precision as the time picker. We keep the value in minutes so
// zero remains an intentional, unambiguous customer charge.

function defaultHourlyRateForUser(db, userId) {
  return nonnegativeNumber(
    db.users?.[userId]?.billing?.hourlyRate,
    nonnegativeNumber(db.settings?.billing?.hourlyRate, 15, 10_000),
    10_000
  );
}

function normalizeWorkerBillingInput(db, id, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const billing = { ...(db.users?.[id]?.billing || {}), commuteKmRate: workerCommuteKmRateForUser(db, id) };
  const fields = { hourlyRate: 10_000, commuteKmOneWay: 1_000_000, workerOwnVehicleKmRate: 1_000, commuteKmRate: 1_000 };
  for (const [key, maximum] of Object.entries(fields)) {
    if (!Object.hasOwn(input, key)) continue;
    if (!["number", "string"].includes(typeof input[key]) || String(input[key]).trim() === "") return null;
    const value = nonnegativeNumber(input[key], null, maximum);
    if (value === null) return null;
    billing[key] = value;
  }
  if (Object.hasOwn(input, "exportTitle")) billing.exportTitle = String(input.exportTitle || "").trim().slice(0, 120);
  return billing;
}

function publicAppSettings(db) {
  const { pendingAttachments, ...settings } = db.settings || {};
  return settings;
}

function quickCreateBootstrapFromDb(db, user) {
  const activeUsers = Object.values(db.users || {}).filter((worker) => worker.active !== false);
  return {
    clients: db.clients || [],
    users: activeUsers.map(publicDirectoryUser),
    workers: activeUsers
      .filter((worker) => user.role === "boss" || worker.id === user.id)
      .map((worker) => ({
        id: worker.id,
        name: worker.name,
        role: worker.role,
        hourlyRate: defaultHourlyRateForUser(db, worker.id),
        exportTitle: String(worker.billing?.exportTitle || ""),
        commuteKmOneWay: commuteKmOneWayForUser(db, worker.id),
        commuteKmRate: workerCommuteKmRateForUser(db, worker.id),
        workerOwnVehicleKmRate: workerKmRateForUser(db, worker.id)
      })),
    settings: publicAppSettings(db)
  };
}

function todoEditableSnapshot(todo) {
  const status = String(todo?.status || "");
  const isTimeEntry = TIME_ENTRY_TODO_STATUSES.has(status);
  const isCompleted = status === "execution";
  const isMaterial = status === "material";
  const isNote = status === "note";
  const files = (items) => (Array.isArray(items) ? items : []).map((item) => ({
    id: String(item?.id || ""),
    attachmentId: String(item?.attachmentId || ""),
    ...(item?.imageEdit ? { imageEdit: item.imageEdit } : {}),
    fileId: String(item?.fileId || ""),
    url: String(item?.url || ""),
    name: String(item?.name || ""),
    comment: String(item?.comment || ""),
    data: String(item?.data || ""),
    thumbnailData: String(item?.thumbnailData || "")
  }));
  return JSON.stringify({
    title: String(todo?.title || ""), date: String(todo?.date || ""), endDate: String(todo?.endDate || todo?.date || ""), calendarOnly: Boolean(!isTimeEntry && todo?.calendarOnly && todo?.date), start: String(todo?.start || ""), end: String(todo?.end || ""),
    client: String(todo?.client || ""), clientId: String(todo?.clientId || ""), clientContactIds: cleanTodoClientContactIds(todo?.clientContactIds), clientContacts: cleanTodoClientContactSnapshots(todo?.clientContacts), notes: String(todo?.notes || ""), material: String(todo?.material || ""), materialAmount: isMaterial ? nonnegativeNumber(todo?.materialAmount, 0, 1_000_000) : 0, externalDelivery: isMaterial && Boolean(todo?.externalDelivery),
    status, urgent: Boolean(todo?.urgent), ordered: Boolean(todo?.ordered), warranty: status !== "meal" && !isMaterial && !isNote && Boolean(todo?.warranty),
    sourceProjectTodoId: String(todo?.sourceProjectTodoId || ""), sourceProjectTitle: String(todo?.sourceProjectTitle || ""), billingHourlyRate: isTimeEntry ? nonnegativeNumber(todo?.billingHourlyRate, null, 10_000) : null,
    clientBillableMinutes: isCompleted ? normalizedClientBillableMinutes(todo?.clientBillableMinutes) : null,
    billingKm: isTimeEntry ? nonnegativeNumber(todo?.billingKm, null, 1_000_000) : null, workFromHome: isTimeEntry && Boolean(todo?.workFromHome), clientKm: isCompleted ? nonnegativeNumber(todo?.clientKm, null, 1_000_000) : null,
    clientVehicle: isCompleted ? todoVehicle(todo?.clientVehicle) : "", driveFiles: files(todo?.driveFiles), photos: files(todo?.photos)
  });
}

function importedTodoWasEdited(previous, next, { assignmentsChanged = false } = {}) {
  return Boolean(previous?.imported) && (assignmentsChanged || todoEditableSnapshot(previous) !== todoEditableSnapshot(next));
}
function todoForUserRole(user, db, previous, todo) {
  const previousRate = nonnegativeNumber(previous?.billingHourlyRate, null, 10_000);
  const previousKm = nonnegativeNumber(previous?.billingKm, 0, 1_000_000);
  const previousClientKm = nonnegativeNumber(previous?.clientKm, 0, 1_000_000);
  const previousClientBillableMinutes = normalizedClientBillableMinutes(previous?.clientBillableMinutes);
  const requestedClientBillableMinutes = normalizedClientBillableMinutes(todo?.clientBillableMinutes);
  const previousClientVehicle = todoVehicle(previous?.clientVehicle);
  const requestedClientVehicle = todoVehicle(todo.clientVehicle);
  const isCompleted = todo.status === "execution";
  const isMeal = todo.status === "meal";
  const isMaterial = todo.status === "material";
  const isNote = todo.status === "note";
  const isClientOnly = isMaterial || isNote;
  const isPaidTime = TIME_ENTRY_TODO_STATUSES.has(todo.status);
  const canSetClientMileage = isCompleted;
  const defaultRate = defaultHourlyRateForUser(db, todo.syncUser || previous?.syncUser || user.id);
  const preserveImported = Boolean(previous?.imported) && !Boolean(todo.promoteImported);
  if (user.role !== "boss") {
    return {
      ...todo,
      billingHourlyRate: isClientOnly ? null : (isPaidTime ? previousRate ?? defaultRate : previousRate),
      billingKm: isMeal || isClientOnly ? 0 : isPaidTime ? nonnegativeNumber(todo.billingKm, previousKm, 1_000_000) : previousKm,
      workFromHome: isPaidTime && !isClientOnly && Boolean(todo.workFromHome),
      commuteEligible: isPaidTime && Boolean(previous?.commuteEligible ?? todo.commuteEligible),
      warranty: isMeal || isClientOnly ? false : Boolean(todo.warranty),
      imported: preserveImported,
      clientBillableMinutes: isCompleted ? previousClientBillableMinutes : null,
      clientKm: isMeal || isClientOnly ? 0 : canSetClientMileage ? nonnegativeNumber(todo.clientKm, previousClientKm, 1_000_000) : previousClientKm,
      clientVehicle: isMeal || isClientOnly ? "personal" : canSetClientMileage ? requestedClientVehicle : previousClientVehicle,
      clientKmRate: 0
    };
  }
  return {
    ...todo,
    billingHourlyRate: isClientOnly ? null : (isPaidTime ? nonnegativeNumber(todo.billingHourlyRate, previousRate ?? defaultRate, 10_000) : previousRate),
    billingKm: isMeal || isClientOnly ? 0 : isPaidTime ? nonnegativeNumber(todo.billingKm, previousKm, 1_000_000) : previousKm,
    workFromHome: isPaidTime && !isClientOnly && Boolean(todo.workFromHome),
    commuteEligible: isPaidTime && Boolean(previous?.commuteEligible ?? todo.commuteEligible),
    warranty: isMeal || isClientOnly ? false : Boolean(todo.warranty),
    imported: !isPaidTime && preserveImported,
    clientBillableMinutes: isCompleted ? requestedClientBillableMinutes : null,
    clientKm: isMeal || isClientOnly ? 0 : canSetClientMileage ? nonnegativeNumber(todo.clientKm, previousClientKm, 1_000_000) : previousClientKm,
    clientVehicle: isMeal || isClientOnly ? "personal" : requestedClientVehicle,
    clientKmRate: 0
  };
}
function syncUserForRequest(user, requested, fallback = "", users = defaultUsers) {
  const allowed = new Set(Object.entries(users || {}).filter(([, candidate]) => candidate?.active !== false).map(([id]) => id));
  const wanted = cleanUserId(requested);
  const previous = cleanUserId(fallback);
  if (user.role === "boss") {
    if (allowed.has(wanted)) return wanted;
    if (allowed.has(previous)) return previous;
    return user.id;
  }
  return user.id;
}

function todoAssigneeForUpdate(user, requested, fallback = "", users = defaultUsers) {
  const allowed = new Set(Object.entries(users || {}).filter(([, candidate]) => candidate?.active !== false).map(([id]) => id));
  const wanted = cleanUserId(requested);
  const previous = cleanUserId(fallback);
  if (allowed.has(wanted)) return wanted;
  if (allowed.has(previous)) return previous;
  return allowed.has(user.id) ? user.id : "";
}

function todoAssigneesForRequest(user, requested, users = defaultUsers) {
  const allowed = new Set(Object.entries(users || {}).filter(([, candidate]) => candidate?.active !== false).map(([id]) => id));
  const values = Array.isArray(requested) ? requested : [requested];
  const assignees = [...new Set(values
    .map(cleanUserId)
    .filter((id) => allowed.has(id)))];
  if (assignees.length) return assignees;
  return allowed.has(user.id) ? [user.id] : [];
}

function entryForUserRole(user, entry, previous = null) {
  if (user.role === "boss") return entry;
  const previousStatus = previous?.status || "";
  const status = previousStatus === "billed"
    ? "billed"
    : entry.status === "billed" ? "unbilled" : entry.status;
  return {
    ...entry,
    syncUser: user.id,
    status,
    invoiceSent: Boolean(previous?.invoiceSent),
    invoiceSettled: Boolean(previous?.invoiceSettled),
    invoicePaid: Boolean(previous?.invoicePaid)
  };
}

function entryIsLocked(db, entry) {
  return (db.billingLocks || []).some((lock) => entry.date >= lock.from && entry.date <= lock.to);
}

function lockedFieldChanged(oldEntry, newEntry) {
  return oldEntry.start !== newEntry.start
    || oldEntry.end !== newEntry.end
    || Number(oldEntry.km || 0) !== Number(newEntry.km || 0)
    || Boolean(oldEntry.fromHome) !== Boolean(newEntry.fromHome);
}

function attachResolvedClient(db, item, { createAdHoc = false, user = null } = {}) {
  if (!item.client && !item.clientId) return item;
  const wanted = String(item.clientId || item.client || "").trim().toLowerCase();
  let client = (db.clients || []).find((row) => [row.clientId, row.id, row.name, row.search, row.taxId]
    .filter(Boolean)
    .some((value) => String(value).trim().toLowerCase() === wanted));
  if (!client && createAdHoc && item.client) {
    const alias = String(item.client).trim();
    client = normalizeStoredClient({
      name: alias,
      search: alias,
      source: "ad-hoc",
      needsReview: true,
      createdBy: user?.id || "system",
      createdAt: new Date().toISOString()
    });
    db.clients.push(client);
  }
  if (!client?.clientId) return item;
  return { ...item, clientId: client.clientId || client.id, client: client.name };
}

function sessionTokenFromRequest(req) {
  return sessionCookieValue(req);
}

async function getSessionUser(req) {
  if (req.indusSessionUser !== undefined) return req.indusSessionUser;
  const token = sessionTokenFromRequest(req);
  let session, user;
  if (DATABASE_URL) {
    await ensurePostgresDb();
    const record = await getFocusedPgStore().sessionUser(sessionTokenHash(token));
    session = record?.session || null;
    user = record?.user || null;
  } else {
    const db = await readRequestDb(req);
    session = sessionForToken(db, token);
    user = session && db.users[session.userId]?.active !== false ? (db.users[session.userId] || null) : null;
  }
  req.indusSession = session || null;
  req.indusSessionToken = token;
  req.indusSessionUser = user;
  if (activeUndoCapture?.req === req && req.indusSessionUser) {
    activeUndoCapture.actor = { id: req.indusSessionUser.id, name: req.indusSessionUser.name || req.indusSessionUser.id };
  }
  return req.indusSessionUser;
}

async function requireUser(req, res) {
  const user = await getSessionUser(req);
  if (!user) {
    sendJson(res, 401, { error: "Prijava je potekla. Prijavi se še enkrat." });
    return null;
  }
  if (!validCsrf(req, req.indusSession)) {
    sendJson(res, 403, { error: "Varnostna potrditev seje manjka. Osvezi stran in poskusi znova." });
    return null;
  }
  return user;
}

// Identity/bootstrap endpoints and focused e-mail links must not load the
// complete PostgreSQL state. Other authenticated routes likewise read only
// the session/user; business routes obtain one request-scoped snapshot later.
async function requireUserForLightweightSession(req, res) {
  if (!DATABASE_URL) return requireUser(req, res);
  await ensurePostgresDb();
  const token = sessionTokenFromRequest(req);
  // Keep login/session verification independent of a simultaneous full
  // application snapshot. A task editor calls this before it can become
  // writable, so waiting for historic task hydration here feels like a frozen
  // modal even though the lock itself is free.
  const record = await getFocusedPgStore().sessionWithRevision(sessionTokenHash(token));
  if (!record) {
    sendJson(res, 401, { error: "Prijava je potekla. Prijavi se še enkrat." });
    return null;
  }
  req.indusSession = record.session;
  req.indusDb = { syncRevision: record.revision };
  req.indusSessionToken = token;
  req.indusSessionUser = record.user;
  if (!validCsrf(req, record.session)) {
    sendJson(res, 403, { error: "Varnostna potrditev seje manjka. Osvezi stran in poskusi znova." });
    return null;
  }
  return record.user;
}

// Kept as named wrappers so the route intent stays obvious at call sites.
async function requireUserForSyncState(req, res) {
  return requireUserForLightweightSession(req, res);
}

async function requireUserForFocusedTodo(req, res) {
  return requireUserForLightweightSession(req, res);
}

function audit(user, action) {
  return {
    action,
    by: user.id,
    byName: user.name,
    at: new Date().toISOString()
  };
}

function todoRevisionSnapshot(todo = {}) {
  const text = (value, limit = TODO_REVISION_TEXT_LIMIT) => String(value || "").slice(0, limit);
  return {
    client: text(todo.client, 300),
    clientId: text(todo.clientId, 160),
    status: text(todo.status, 80),
    title: text(todo.title, 500),
    notes: text(todo.notes),
    material: text(todo.material),
    ...(todo.reportWorkerTitle ? { reportWorkerTitle: text(todo.reportWorkerTitle, 120) } : {}),
    ...(todo.reportWorkerName ? { reportWorkerName: text(todo.reportWorkerName, 120) } : {}),
    date: text(todo.date, 16),
    endDate: text(todo.endDate, 16),
    start: text(todo.start, 12),
    end: text(todo.end, 12),
    urgent: Boolean(todo.urgent),
    warranty: Boolean(todo.warranty),
    clientBillableMinutes: Number.isFinite(Number(todo.clientBillableMinutes)) ? Number(todo.clientBillableMinutes) : null,
    billingKm: Number(todo.billingKm || 0),
    clientKm: Number(todo.clientKm || 0),
    clientVehicle: text(todo.clientVehicle, 24),
    photos: (Array.isArray(todo.photos) ? todo.photos : []).map((photo) => ({
      id: text(photo?.id || photo?.attachmentId, 160),
      name: text(photo?.name || photo?.displayName, 500),
      comment: text(photo?.comment, 1_000),
      mimeType: text(photo?.mimeType, 160)
    })),
    driveFiles: (Array.isArray(todo.driveFiles) ? todo.driveFiles : []).map((file) => ({
      fileId: text(file?.fileId, 160),
      name: text(file?.name, 500),
      kind: text(file?.kind, 80)
    }))
  };
}

function normalizeTodoRevisionHistory(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((record) => record && typeof record === "object" && record.snapshot && typeof record.snapshot === "object")
    .map((record) => ({
      id: /^[a-f0-9-]{16,80}$/i.test(String(record.id || "")) ? String(record.id) : crypto.randomUUID(),
      at: Number.isFinite(Date.parse(record.at)) ? String(record.at) : new Date().toISOString(),
      by: cleanUserId(record.by) || "system",
      byName: cleanAuditActorName(record.byName, "Sistem"),
      action: cleanAuditLogText(record.action || "spremenjeno opravilo", 220),
      snapshot: todoRevisionSnapshot(record.snapshot)
    }))
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
    .slice(-TODO_REVISION_HISTORY_LIMIT);
}

function appendTodoRevision(previousTodo, nextTodo, user, action, at = new Date().toISOString()) {
  const before = todoRevisionSnapshot(previousTodo);
  const after = todoRevisionSnapshot(nextTodo);
  const existing = normalizeTodoRevisionHistory(previousTodo?.revisionHistory);
  if (JSON.stringify(before) === JSON.stringify(after)) return existing;
  return normalizeTodoRevisionHistory([...existing, {
    id: crypto.randomUUID(),
    at,
    by: user?.id,
    byName: user?.name,
    action,
    snapshot: before
  }]);
}

function roundTimeToQuarterHour(value, allowMidnight = false) {
  const time = String(value || "").trim();
  // Keep invalid input for validation instead of rounding it into a valid shift.
  const minutes = timeOfDayMinutes(time, allowMidnight);
  if (minutes === null) return time;
  const rounded = Math.min(allowMidnight ? 1440 : 23 * 60 + 45, Math.round(minutes / 15) * 15);
  return `${String(Math.floor(rounded / 60)).padStart(2, "0")}:${String(rounded % 60).padStart(2, "0")}`;
}

function cleanEntry(input) {
  const entry = {
    date: String(input.date || ""),
    start: roundTimeToQuarterHour(input.start),
    end: roundTimeToQuarterHour(input.end, true),
    client: String(input.client || "").trim(),
    clientId: String(input.clientId || "").trim(),
    status: ["billed", "warranty", "unbilled", "errand", "vacation"].includes(input.status) ? input.status : "unbilled",
    work: String(input.work || "").trim(),
    material: String(input.material || "").trim(),
    people: String(input.people || "").trim(),
    syncUser: cleanUserId(input.syncUser),
    km: Number(input.km || 0),
    materialCost: Number(input.materialCost || 0),
    notes: String(input.notes || "").trim(),
    invoiceSent: Boolean(input.invoiceSent),
    invoiceSettled: Boolean(input.invoiceSettled),
    invoicePaid: Boolean(input.invoicePaid),
    fromHome: Boolean(input.fromHome),
    sourceTodoId: String(input.sourceTodoId || "").trim().slice(0, 100)
  };
  if (["errand", "vacation"].includes(entry.status)) {
    entry.client = "";
    entry.clientId = "";
  }
  if (entry.status === "vacation") {
    entry.start = entry.start || "00:00";
    entry.end = entry.end || "23:59";
    entry.km = 0;
  }
  return entry;
}

function validateEntry(entry) {
  if (!entry.date || !entry.start || !entry.end) return "Manjka datum ali čas.";
  if (!["errand", "vacation"].includes(entry.status) && !entry.client) return "Manjka stranka.";
  if (!["errand", "vacation"].includes(entry.status) && !entry.clientId) return "Stranke ni bilo mogoče identificirati.";
  if (!taskGroups.dateOk(entry.date)) return "Datum ni pravilen.";
  if (timeOfDayMinutes(entry.start) === null || timeOfDayMinutes(entry.end, true) === null) return "Čas ni pravilen.";
  if (entry.end <= entry.start) return "Ura do mora biti kasneje kot ura od.";
  return "";
}

function cleanTodoUserOrderBuckets(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  return Object.fromEntries(Object.entries(input)
    .map(([userId, bucket]) => [cleanUserId(userId), String(bucket || "")])
    .filter(([userId, bucket]) => userId && ["sorted", "unsorted"].includes(bucket)));
}

function cleanTodoCompletionRequests(input, now = Date.now()) {
  const seen = new Set();
  return (Array.isArray(input) ? input : [])
    .map((request) => {
      const recipientUserIds = [...new Set((Array.isArray(request?.recipientUserIds) ? request.recipientUserIds : [request?.recipientUserId])
        .map(cleanUserId).filter(Boolean))].slice(0, 20);
      const recipientEmails = [...new Set((Array.isArray(request?.recipientEmails) ? request.recipientEmails : [request?.recipientEmail])
        .map((email) => String(email || "").trim().toLowerCase()).filter(Boolean))].slice(0, 20);
      return {
        id: String(request?.id || "").trim(),
        tokenHash: String(request?.tokenHash || "").trim().toLowerCase(),
        recipientUserIds,
        recipientEmails,
        // Ohranimo tudi stari obliki polj, da stare povezave ostanejo veljavne.
        recipientUserId: recipientUserIds[0] || "",
        recipientEmail: recipientEmails[0] || "",
        requestedBy: cleanUserId(request?.requestedBy),
        requestedByName: String(request?.requestedByName || "").trim().slice(0, 120),
        comment: String(request?.comment || "").trim().slice(0, 2_000),
        createdAt: String(request?.createdAt || ""),
        expiresAt: Number(request?.expiresAt || 0)
      };
    })
    .filter((request) => request.id
      && /^[a-f0-9]{64}$/.test(request.tokenHash)
      && request.recipientUserIds.length
      && request.recipientEmails.length
      && request.recipientEmails.every((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      && request.requestedBy
      && request.expiresAt > now
      && !seen.has(request.id)
      && (seen.add(request.id) || true));
}

// Zahteve za dopolnitev pripadajo logi?nemu (skupno dodeljenemu) opravilu,
// ne posamezni kopiji za delavca. Kopije obdr?imo na vseh pripadajo?ih
// dogodkih, da stare povezave ostanejo uporabne tudi po spremembi dodelitve.
function todoCompletionRequestsForAssignment(db, todo, now = Date.now()) {
  const requestsByToken = new Map();
  for (const assignmentTodo of todoAssignmentItems(db, todo)) {
    for (const request of cleanTodoCompletionRequests(assignmentTodo.completionRequests, now)) {
      if (!requestsByToken.has(request.tokenHash)) requestsByToken.set(request.tokenHash, request);
    }
  }
  return [...requestsByToken.values()];
}

function findActiveTodoCompletionRequest(db, requestedTodoId, tokenHash, now = Date.now()) {
  if (!/^[a-f0-9]{64}$/.test(String(tokenHash || ""))) return null;
  const requestedId = String(requestedTodoId || "");
  const todos = Array.isArray(db?.todos) ? db.todos : [];
  const candidates = [];
  const requestedTodo = todos.find((item) => item.id === requestedId);
  if (requestedTodo && !isTrashedTodo(requestedTodo)) candidates.push(requestedTodo);
  for (const todo of todos) {
    if (todo === requestedTodo || isTrashedTodo(todo)) continue;
    candidates.push(todo);
  }
  for (const todo of candidates) {
    const request = cleanTodoCompletionRequests(todo.completionRequests, now)
      .find((item) => item.tokenHash === tokenHash);
    if (request) return { todo, request };
  }
  return null;
}

function cleanClientMutationId(value) {
  const id = String(value || "").trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ? id : "";
}

function stableJsonForHash(value) {
  if (Array.isArray(value)) return `[${value.map(stableJsonForHash).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJsonForHash(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function todoCreateRequestHash(input = {}) {
  const request = input && typeof input === "object" && !Array.isArray(input) ? { ...input } : {};
  delete request.clientMutationId;
  delete request.baseUpdatedAt;
  return crypto.createHash("sha256").update(stableJsonForHash(request)).digest("hex");
}

function todoCreateReceiptKey(userId, mutationId) {
  return `${cleanUserId(userId)}:${cleanClientMutationId(mutationId)}`;
}

function normalizeTodoCreateReceipts(input, users, now = Date.now()) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const oldest = now - TODO_CREATE_RECEIPT_TTL_MS;
  const receipts = [];
  for (const receipt of Object.values(source)) {
    const userId = cleanUserId(receipt?.userId);
    const mutationId = cleanClientMutationId(receipt?.mutationId);
    const requestHash = String(receipt?.requestHash || "").toLowerCase();
    const createdAt = String(receipt?.createdAt || "");
    const createdAtMs = Date.parse(createdAt);
    const assignmentGroupId = String(receipt?.assignmentGroupId || "").trim().slice(0, 100);
    const todoIds = [...new Set((Array.isArray(receipt?.todoIds) ? receipt.todoIds : []).map((id) => String(id || "").trim()).filter(Boolean))].slice(0, 20);
    const assigneeIds = [...new Set((Array.isArray(receipt?.assigneeIds) ? receipt.assigneeIds : []).map(cleanUserId).filter((id) => Boolean(users?.[id])))].slice(0, 20);
    if (!userId || !users?.[userId] || !mutationId || receipt?.kind !== "todo-create" || !/^[a-f0-9]{64}$/.test(requestHash) || !Number.isFinite(createdAtMs) || createdAtMs < oldest || createdAtMs > now + 60_000 || !assignmentGroupId || !todoIds.length || !assigneeIds.length) continue;
    receipts.push({ userId, mutationId, kind: "todo-create", requestHash, assignmentGroupId, todoIds, assigneeIds, createdAt });
  }
  receipts.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  return Object.fromEntries(receipts.slice(0, MAX_TODO_CREATE_RECEIPTS).map((receipt) => [todoCreateReceiptKey(receipt.userId, receipt.mutationId), receipt]));
}

function capitalizeTodoText(value) {
  const text = String(value || "").trim();
  return text.replace(/^(\s*)(\p{L})/u, (_, leading, letter) => `${leading}${letter.toLocaleUpperCase("sl-SI")}`);
}

function cleanSubmittedPhotos(photos, limit) {
  if (photos.length > limit) throw Object.assign(new Error(`Največ je ${limit} prilog.`), { status: 400 });
  const cleaned = photos.map(photo => {
    if (!photo || (photo.data ? !validTodoAttachmentDataUrl(photo.data) : !validTodoAttachmentId(photo.attachmentId))) {
      throw Object.assign(new Error("Priloga ni veljavna. Izberi jo znova."), {
        status: 400, code: "ATTACHMENT_UNAVAILABLE", photoId: String(photo?.id || "")
      });
    }
    return {
      id: photo.id || crypto.randomUUID(),
      name: String(photo.name || "priloga").slice(0, 120),
      attachmentId: String(photo.attachmentId || ""),
      ...(photo.imageEdit != null ? { imageEdit: photo.imageEdit } : {}),
      uploadId: String(photo.uploadId || ""),
      comment: String(photo.comment || "").trim().slice(0, 500),
      data: String(photo.data || ""),
      thumbnailData: String(photo.thumbnailData || ""),
      createdBy: photo.createdBy || "",
      createdByName: photo.createdByName || "",
      createdAt: photo.createdAt || new Date().toISOString()
    };
  });
  if (limitTodoAttachmentsData(cleaned).length !== cleaned.length) {
    throw Object.assign(new Error("Priloge so skupaj prevelike."), { status: 413 });
  }
  return cleaned;
}

function cleanTodo(input) {
  const status = input.status === "billing" ? "execution" : TODO_STATUSES.has(input.status) ? input.status : "open";
  const isMeal = status === "meal";
  const isMaterial = status === "material";
  const isNote = status === "note";
  const isClientOnly = isMaterial || isNote;
  const isTimeEntry = TIME_ENTRY_TODO_STATUSES.has(status);
  const sourceProjectTodoId = status === "execution" ? String(input.sourceProjectTodoId || "").trim().slice(0, 100) : "";
  const sourceProjectTitle = sourceProjectTodoId ? String(input.sourceProjectTitle || "").trim().slice(0, 300) : "";
  const photos = Array.isArray(input.photos) ? input.photos : [];
  return {
    title: isMeal ? "Malica" : capitalizeTodoText(input.title),
    date: String(input.date || ""),
    endDate: String(input.endDate || input.date || ""),
    calendarOnly: Boolean(!isTimeEntry && !isClientOnly && input.calendarOnly && input.date),
    start: roundTimeToQuarterHour(input.start),
    end: roundTimeToQuarterHour(input.end, true),
    client: isMeal ? "" : String(input.client || "").trim(),
    clientId: isMeal ? "" : String(input.clientId || "").trim(),
    clientContactIds: isMeal ? [] : cleanTodoClientContactIds(input.clientContactIds),
    // These are only a display snapshot; the API re-derives them from the
    // selected contact IDs and the resolved client before persistence.
    clientContacts: isMeal ? [] : cleanTodoClientContactSnapshots(input.clientContacts),
    notes: isMeal ? "" : capitalizeTodoText(input.notes),
    material: isMeal ? "" : capitalizeTodoText(input.material),
    status,
    order: Number.isFinite(Number(input.order)) ? Number(input.order) : 0,
    // Older tasks without this field are intentionally shown as sorted.
    userOrderBuckets: cleanTodoUserOrderBuckets(input.userOrderBuckets),
    completionRequests: cleanTodoCompletionRequests(input.completionRequests),
    urgent: isMeal || isTimeEntry || isClientOnly || input.status === "billing" ? false : Boolean(input.urgent),
    imported: !isTimeEntry && Boolean(input.imported),
    ordered: ORDER_TODO_STATUSES.has(status) && Boolean(input.ordered),
    warranty: !isMeal && !isClientOnly && Boolean(input.warranty),
    syncUser: cleanUserId(input.syncUser),
    sourceProjectTodoId,
    sourceProjectTitle,
    done: status === "execution" || isClientOnly,
    hoursNeedsReview: isTimeEntry && Boolean(input.hoursNeedsReview),
    workFromHome: isTimeEntry && Boolean(input.workFromHome),
    commuteEligible: isTimeEntry && Boolean(input.commuteEligible),
    billingHourlyRate: isClientOnly ? null : nonnegativeNumber(input.billingHourlyRate, null, 10_000),
    clientBillableMinutes: status === "execution" ? normalizedClientBillableMinutes(input.clientBillableMinutes) : null,
    billingKm: isMeal || isClientOnly ? 0 : nonnegativeNumber(input.billingKm, null, 1_000_000),
    clientKm: isMeal || isClientOnly ? 0 : nonnegativeNumber(input.clientKm, null, 1_000_000),
    clientVehicle: isMeal || isClientOnly ? "personal" : todoVehicle(input.clientVehicle),
    materialAmount: isMaterial ? nonnegativeNumber(input.materialAmount, 0, 1_000_000) : 0,
    externalDelivery: isMaterial && Boolean(input.externalDelivery),
    clientKmRate: 0,
    driveFiles: isMeal ? [] : cleanTodoDriveFiles(input.driveFiles),
    photos: isMeal ? [] : cleanSubmittedPhotos(photos, MAX_TODO_ATTACHMENTS)
  };
}
function reconcileClientContacts(inputContacts, existingContacts = []) {
  const rawContacts = Array.isArray(inputContacts) ? inputContacts : [];
  const incoming = normalizeClientContacts(rawContacts);
  const existing = normalizeClientContacts(existingContacts);
  const usedExistingIds = new Set();
  const rawForContact = (contact) => rawContacts.find((item) => clientContactMatchKey(item) === clientContactMatchKey(contact)) || {};
  return normalizeClientContacts(incoming.map((contact) => {
    const raw = rawForContact(contact);
    const requestedId = isStableClientId(raw?.id) ? String(raw.id).trim() : "";
    const sameId = requestedId ? existing.find((item) => item.id === requestedId && !usedExistingIds.has(item.id)) : null;
    const samePerson = existing.find((item) => !usedExistingIds.has(item.id) && clientContactMatchKey(item) === clientContactMatchKey(contact));
    const phone = contactPhoneKey(contact.phone);
    const samePhone = phone ? existing.filter((item) => !usedExistingIds.has(item.id) && contactPhoneKey(item.phone) === phone) : [];
    const sameEmail = contact.email ? existing.filter(item => !usedExistingIds.has(item.id) && normalizedText(item.email) === normalizedText(contact.email)) : [];
    const match = sameId || samePerson || (samePhone.length === 1 ? samePhone[0] : null) || (sameEmail.length === 1 ? sameEmail[0] : null);
    if (match) {
      usedExistingIds.add(match.id);
      return { ...contact, id: match.id };
    }
    // A client update must not accept an arbitrary new UUID as a way to
    // replace another person's identity. Newly added contacts get a server ID.
    return requestedId ? { ...contact, id: crypto.randomUUID() } : contact;
  }));
}

function cleanClient(input = {}, { existingClient = null } = {}) {
  const taxId = normalizeTaxId(input.taxId || input.clientId || input.id);
  const registryNumber = normalizeRegistryNumber(input.registryNumber || existingClient?.registryNumber);
  const requestedId = String(input.clientId || input.id || "").trim();
  const hasContacts = Array.isArray(input.contacts);
  const hasLegacyPhone = Object.hasOwn(input, "phone");
  const existingContacts = normalizeClientContacts(existingClient?.contacts, existingClient?.phone);
  let contacts;
  if (hasContacts) {
    contacts = reconcileClientContacts(input.contacts, existingContacts);
  } else if (hasLegacyPhone) {
    const primaryPhone = String(input.phone || "").trim();
    if (!primaryPhone) {
      contacts = existingContacts.filter(contact => contact.email).map(contact => ({ ...contact, phone: "" }));
    } else if (existingContacts.length) {
      const primaryIndex = existingContacts.findIndex(contact => contact.phone);
      contacts = primaryIndex >= 0 ? existingContacts.map((contact, index) => index === primaryIndex ? { ...contact, phone: primaryPhone } : contact)
        : [...existingContacts, ...normalizeClientContacts([{ name: "", phone: primaryPhone }])];
    } else {
      contacts = normalizeClientContacts([{ name: "", phone: primaryPhone }]);
    }
  } else {
    contacts = existingContacts;
  }
  return normalizeStoredClient({
    id: requestedId,
    clientId: requestedId,
    name: String(input.name || "").trim(),
    search: String(input.search || input.name || "").trim(),
    email: String(input.email || "").trim(),
    phone: contacts.find(contact => contact.phone)?.phone || "",
    contacts,
    address: String(input.address || "").trim(),
    city: String(input.city || "").trim(),
    postal: String(input.postal || "").trim(),
    country: String(input.country || "").trim(),
    taxId,
    registryNumber,
    vatPayer: Boolean(input.vatPayer),
    hiddenFromNewTasks: input.hiddenFromNewTasks === undefined
      ? existingClient?.hiddenFromNewTasks === true : input.hiddenFromNewTasks === true,
    source: input.source || existingClient?.source || (registryNumber ? "ajpes" : (taxId ? "local" : "ad-hoc")),
    needsReview: input.needsReview === undefined ? (existingClient?.needsReview ?? !taxId) : Boolean(input.needsReview),
    createdBy: input.createdBy || existingClient?.createdBy || "system",
    createdAt: input.createdAt || existingClient?.createdAt,
    updatedAt: input.updatedAt || existingClient?.updatedAt
  });
}

function ajpesRecordValue(record, field) {
  return String(record?.[field] || "").trim().replace(/\s+/g, " ");
}

function ajpesRecordToClientDraft(record = {}) {
  const registryNumber = normalizeRegistryNumber(ajpesRecordValue(record, "Mati\u010dna \u0161tevilka"));
  const houseNumber = [
    ajpesRecordValue(record, "Hi\u0161na \u0161t"),
    ajpesRecordValue(record, "Hi\u0161na \u0161t  dodatek")
  ].filter(Boolean).join(" ");
  const address = [ajpesRecordValue(record, "Ulica"), houseNumber].filter(Boolean).join(" ");
  const rawCountry = ajpesRecordValue(record, "Dr\u017eava");
  const country = normalizedText(rawCountry) === "slovenija" ? "Slovenija" : rawCountry;
  return {
    registryNumber,
    name: ajpesRecordValue(record, "Popolno ime"),
    search: ajpesRecordValue(record, "Popolno ime"),
    address,
    postal: ajpesRecordValue(record, "Po\u0161tna \u0161t"),
    city: ajpesRecordValue(record, "Po\u0161ta") || ajpesRecordValue(record, "Naselje"),
    country,
    legalForm: ajpesRecordValue(record, "Pravnoorganizacijska oblika"),
    registryOffice: ajpesRecordValue(record, "Registrski organ")
  };
}

function ajpesLookupError(message, status = 502) {
  const error = new Error(message);
  error.status = status;
  error.publicMessage = message;
  return error;
}

async function searchAjpesPublicRegister(value, { fetchImpl = globalThis.fetch } = {}) {
  const query = String(value || "").trim().replace(/\s+/g, " ");
  if (query.length < 2) throw ajpesLookupError("Vpi\u0161i vsaj dva znaka za iskanje po AJPES-u.", 400);
  if (query.length > 120) throw ajpesLookupError("Iskalni niz AJPES je predolg.", 400);
  if (typeof fetchImpl !== "function") throw ajpesLookupError("AJPES iskalnik na stre\u017eniku trenutno ni na voljo.");

  const requestUrl = new URL(OPSI_PRS_SEARCH_URL);
  requestUrl.searchParams.set("resource_id", OPSI_PRS_RESOURCE_ID);
  requestUrl.searchParams.set("q", query);
  requestUrl.searchParams.set("limit", "8");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AJPES_LOOKUP_TIMEOUT_MS);
  try {
    const response = await fetchImpl(requestUrl, {
      headers: { accept: "application/json" },
      signal: controller.signal
    });
    if (!response?.ok) throw ajpesLookupError("AJPES iskalnik trenutno ni dosegljiv. Poskusi znova.");
    const payload = await response.json();
    if (!payload?.success || !Array.isArray(payload?.result?.records)) {
      throw ajpesLookupError("AJPES je vrnil neveljaven odgovor. Poskusi znova.");
    }
    return payload.result.records
      .map(ajpesRecordToClientDraft)
      .filter((client) => client.registryNumber && client.name);
  } catch (error) {
    if (error?.status) throw error;
    if (error?.name === "AbortError") throw ajpesLookupError("AJPES iskanje je trajalo predolgo. Poskusi znova.", 504);
    throw ajpesLookupError("AJPES iskalnik trenutno ni dosegljiv. Poskusi znova.");
  } finally {
    clearTimeout(timeout);
  }
}

function cleanDebt(input) {
  return {
    month: String(input.month || "").trim(),
    person: ["ibro", "bojan"].includes(input.person) ? input.person : "ibro",
    amount: Number(input.amount || 0),
    reason: String(input.reason || "").trim()
  };
}

function cleanAdvance(input) {
  const photos = Array.isArray(input.photos) ? input.photos : [];
  return {
    type: "advance",
    person: cleanUserId(input.person || input.workerId),
    date: String(input.date || "").trim(),
    amount: Number(input.amount || 0),
    reason: String(input.reason || input.comment || "").trim().slice(0, 2_000),
    projectTodoId: String(input.projectTodoId || "").trim().slice(0, 100),
    photos: cleanSubmittedPhotos(photos, 8)
  };
}

function cleanPersonalPurchase(input) {
  return { ...cleanAdvance(input), type: "personal_purchase", projectTodoId: "" };
}

function validatePersonalPurchase(purchase, db) {
  const error = validateAdvance(purchase, db);
  return error ? error.replace("založenega denarja", "osebnega nakupa") : "";
}

function validateAdvance(advance, db) {
  if (!advance.person || !db.users?.[advance.person]) return "Izberi delavca.";
  if (!isDateKey(advance.date)) return "Datum založenega denarja ni pravilen.";
  if (!Number.isFinite(advance.amount) || advance.amount <= 0) return "Vnesi znesek.";
  if (!advance.reason) return "Vnesi komentar.";
  if ((advance.photos || []).some((photo) => !validTodoAttachmentDataUrl(photo.data) && !validTodoAttachmentId(photo.attachmentId))) return "Priloga ni veljavna slika ali PDF.";
  return "";
}

function validateClient(client) {
  if (!client.name) return "Manjka naziv stranke.";
  if (client.taxId && !isUsableTaxId(client.taxId)) return "Dav\u010dna \u0161tevilka ni veljavna.";
  const contacts = normalizeClientContacts(client.contacts, client.phone);
  if (contacts.some(contact => contact.email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(contact.email))) return "E-poštni naslov kontaktne osebe ni veljaven.";
  if (contacts.length > 1 && contacts.some((contact) => !contact.name)) {
    return "Ob več kontaktih vpiši ime kontakta pri vsakem.";
  }
  return "";
}
function validateDebt(debt) {
  if (!/^\d{4}-\d{2}$/.test(debt.month)) return "Mesec dolga ni pravilen.";
  if (!Number.isFinite(debt.amount) || debt.amount <= 0) return "Vnesi znesek dolga.";
  if (!debt.reason) return "Vnesi zakaj je nastal dolg.";
  return "";
}

function validateTodo(todo, { requireClientId = false, db = null, previousTodo = null } = {}) {
  if (!todo.title) return "Manjka opis opravila.";
  const requiresHoursClient = TIME_ENTRY_TODO_STATUSES.has(todo.status) && todo.status !== "meal";
  if (requiresHoursClient && !String(todo.client || "").trim() && !String(todo.clientId || "").trim()) {
    return "Za vpis ur izberi stranko.";
  }
  if (requiresHoursClient && requireClientId) {
    const clientExists = todo.clientId && (!db || (db.clients || []).some((client) => String(client.clientId || client.id || "") === String(todo.clientId)));
    if (!clientExists) return "Stranke ni bilo mogoče identificirati.";
  }
  if (requireClientId && todo.client && !todo.clientId) return "Stranke ni bilo mogoče identificirati.";
  if (["material", "note"].includes(todo.status) && !todo.clientId) return todo.status === "note" ? "Za zapisek izberi stranko." : "Za vpis materiala izberi stranko.";
  if (todo.date && !taskGroups.dateOk(todo.date)) return "Datum opravila ni pravilen.";
  if (todo.endDate && !taskGroups.dateOk(todo.endDate)) return "Datum do opravila ni pravilen.";
  if (todo.endDate && !todo.date) return "Za datum do vnesi tudi datum od.";
  if (todo.date && todo.endDate && todo.endDate < todo.date) return "Datum do ne more biti pred datumom od.";
  if (Boolean(todo.start) !== Boolean(todo.end)) return "Vnesi obe uri: od in do.";
  if ((todo.start || todo.end) && !todo.date) return "Za opravilo z uro vnesi tudi datum.";
  if (todo.start && (timeOfDayMinutes(todo.start) === null || timeOfDayMinutes(todo.end, true) === null)) return "Čas opravila ni pravilen.";
  if (todo.status === "material" && !todo.date) return "Za vpis materiala vnesi datum.";
  if (TIME_ENTRY_TODO_STATUSES.has(todo.status) && (!todo.date || !todo.start || !todo.end)) {
    const label = todo.status === "meal" ? "malico" : todo.status === "drive" ? "vo\u017enjo" : todo.status === "purchase" ? "nabavo" : "zaklju\u010deno opravilo";
    return `Za ${label} vnesi datum ter uro od in do.`;
  }
  if (todo.start && todo.end && todo.endDate && todo.endDate !== todo.date) return "Opravilo z uro je lahko samo za en dan. Za večdnevno opravilo pusti uri prazni.";
  if (todo.start && todo.end <= todo.start) return "Ura do mora biti kasneje kot ura od.";
  const previousPhotoCount = (previousTodo || db?.todos?.find(item => item.id === todo.id))?.photos?.length || 0;
  if (db && (todo.photos || []).length > Math.max(config().uploads.maxAttachments, previousPhotoCount)) return `Največ je ${config().uploads.maxAttachments} prilog na opravilo.`;
  if ((todo.photos || []).some((photo) => !validTodoAttachmentDataUrl(photo.data) && !validTodoAttachmentId(photo.attachmentId))) return "Priloga ni veljavna slika ali PDF.";
  if ((todo.photos || []).reduce((total, photo) => total + String(photo.data || "").length, 0) > MAX_TODO_ATTACHMENTS_DATA_LENGTH) return "Priloge so skupaj prevelike.";
  if ((todo.photos || []).some((photo) => photo.thumbnailData && !validTodoThumbnailDataUrl(photo.thumbnailData))) return "Predogled PDF priloge ni veljaven.";
  if ((todo.driveFiles || []).length > 12) return "Največ je 12 zunanjih Google Dokumentov ali Preglednic na opravilo.";
  if ((todo.driveFiles || []).some((file) => {
    const info = googleWorkspaceFileInfo(file?.url);
    return !validGoogleDriveId(file?.fileId) || !info || info.fileId !== file.fileId || (file.kind && info.kind !== file.kind);
  })) return "Zunanja povezava mora biti veljaven Google Dokument ali Preglednica.";
  return "";
}

function timeOfDayMinutes(value, allowMidnight = false) {
  if (allowMidnight && value === "24:00") return 1440;
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ""));
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59 ? hours * 60 + minutes : null;
}


function stampTodoPhotos(todo, user) {
  return (todo.photos || []).map((photo) => ({
    ...photo,
    createdBy: photo.createdBy || user.id,
    createdByName: photo.createdByName || user.name,
    createdAt: photo.createdAt || new Date().toISOString()
  }));
}

function icsEscape(value) {
  return String(value || "")
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replaceAll("\r", "")
    .replaceAll("\n", "\\n");
}

function icsDateTime(date, time) {
  if (time === "24:00") return `${addDays(date, 1).replaceAll("-", "")}T000000`;
  return `${date.replaceAll("-", "")}T${time.replace(":", "")}00`;
}

function icsDate(date) {
  return String(date || "").replaceAll("-", "");
}

function addDays(date, days) {
  const parsed = new Date(`${date}T00:00:00`);
  parsed.setDate(parsed.getDate() + days);
  return [
    parsed.getFullYear(),
    String(parsed.getMonth() + 1).padStart(2, "0"),
    String(parsed.getDate()).padStart(2, "0")
  ].join("");
}

function todoEndDate(todo) {
  const date = String(todo?.date || "");
  const endDate = String(todo?.endDate || "");
  return date && isDateKey(endDate) && endDate >= date ? endDate : date;
}

function shiftDateKey(date, days) {
  if (!isDateKey(date)) return "";
  const parsed = new Date(`${date}T00:00:00`);
  parsed.setDate(parsed.getDate() + Number(days || 0));
  return [
    parsed.getFullYear(),
    String(parsed.getMonth() + 1).padStart(2, "0"),
    String(parsed.getDate()).padStart(2, "0")
  ].join("-");
}

function foldIcsLine(line) {
  const chunks = [];
  let rest = line;
  while (rest.length > 72) {
    chunks.push(rest.slice(0, 72));
    rest = ` ${rest.slice(72)}`;
  }
  chunks.push(rest);
  return chunks.join("\r\n");
}

function buildCalendarIcs(db, { userId = "", combined = false } = {}) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const todos = [...planningCalendar.select(taskGroups.calendarTodos(db), { userId, combined })
    .filter(todo => !["order", "order_car", "order_warehouse"].includes(todo.status)), ...absences.exported(db, { userId, combined }), ...taskGroups.exported(db, { userId, combined })];
  const calendarName = combined ? "INDUS URE - Planiranje - Vsi delavci"
    : `INDUS URE - Planiranje - ${db.users?.[userId]?.name || "Delovni koledar"}`;
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//INDUS URE//Planiranje//SL",
    "CALSCALE:GREGORIAN", "METHOD:PUBLISH", `X-WR-CALNAME:${icsEscape(calendarName)}`, "X-WR-TIMEZONE:Europe/Ljubljana"];
  for (const todo of todos) {
    const link = PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/?${todo._taskGroup ? "group" : todo._absence ? "absence" : "todo"}=${encodeURIComponent(todo.groupId || todo.id)}` : "";
    const people = todo._absence
      ? String(db.users?.[todo.syncUser]?.name || "").trim()
      : todo.assigneeIds.map(id => db.users?.[id]?.name || id).join(", ");
    const summary = todo._absence
      ? [todo.title, people].filter(Boolean).join(" – ")
      : `${todo.urgent ? "!! " : ""}${todo._taskGroup ? "Skupina" : "TODO"}: ${todo.title}`;
    const description = [
      todo.client ? `Stranka: ${todo.client}` : "",
      people ? `Za: ${people}` : "",
      todo._taskGroup ? (todo.members || []).map(member => `${member.title}${PUBLIC_BASE_URL ? `: ${PUBLIC_BASE_URL}/?todo=${encodeURIComponent(member.id)}` : ""}`).join("\n")
        : `Status: ${todo._absence ? "Odsotnost" : todoStatusDefinition(todo.status).label}`,
      todo.notes || "", link ? `Odpri v INDUS Ure: ${link}` : ""
    ].filter(Boolean).join("\n");
    lines.push("BEGIN:VEVENT", `UID:planning-${todo.assignmentGroupId}@indus-ure`, `DTSTAMP:${stamp}`);
    const updated = new Date(todo.updatedAt || todo.createdAt || "");
    if (Number.isFinite(updated.getTime())) lines.push(`LAST-MODIFIED:${updated.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`);
    const endDate = todoEndDate(todo);
    if (todo.start && todo.end) {
      lines.push(`DTSTART;TZID=Europe/Ljubljana:${icsDateTime(todo.date, todo.start)}`, `DTEND;TZID=Europe/Ljubljana:${icsDateTime(endDate, todo.end)}`);
    } else {
      lines.push(`DTSTART;VALUE=DATE:${icsDate(todo.date)}`, `DTEND;VALUE=DATE:${icsDate(planningCalendar.nextDay(endDate))}`);
    }
    lines.push(`SUMMARY:${icsEscape(summary)}`, `DESCRIPTION:${icsEscape(description)}`);
    if (link) lines.push(`URL:${link}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

function googleRedirectUri(req) {
  if (GOOGLE_REDIRECT_URI) return GOOGLE_REDIRECT_URI;
  if (PUBLIC_BASE_URL) return `${PUBLIC_BASE_URL}/api/google/callback`;
  if (req?.headers) return `${absoluteBaseUrl(req)}/api/google/callback`;
  return `http://127.0.0.1:${PORT}/api/google/callback`;
}

function googleClient(req, tokens) {
  const { google } = require("googleapis");
  const client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, googleRedirectUri(req));
  if (tokens) client.setCredentials(tokens);
  return client;
}

function googleDriveFolderReady(folderId) {
  return googleReady() && validGoogleDriveId(folderId) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(GOOGLE_DRIVE_OWNER_EMAIL);
}

function googleDriveTasksReady() {
  return googleDriveFolderReady(GOOGLE_DRIVE_TASKS_FOLDER_ID);
}

function googleDriveAttachmentsReady() {
  return googleDriveFolderReady(GOOGLE_DRIVE_ATTACHMENTS_FOLDER_ID);
}

function googleDriveOwner(db) {
  return userByEmail(db, GOOGLE_DRIVE_OWNER_EMAIL) || null;
}

function googleDriveTokenAvailable(user) {
  return Boolean(user?.google?.tokens);
}

function googleWorkspaceTokenAvailable(user) {
  return googleDriveTokenAvailable(user)
    && Number(user.google?.driveScopeVersion || 0) === GOOGLE_DRIVE_SCOPE_VERSION;
}

function workerDigestPreviousDate(now = new Date()) {
  const value = new Date(`${serverDateKey(now)}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

async function runDailyWorkerDigest({ date = "", dryRun = false } = {}) {
  const reportDate = isDateKey(date) ? String(date) : workerDigestPreviousDate();
  const db = await readDbAsync();
  const workers = Object.values(db.users || {})
    .filter((user) => ["boss", "worker"].includes(user?.role) && user.active !== false)
    .sort((left, right) => String(left.name || left.id).localeCompare(String(right.name || right.id), "sl"));
  const reports = workers.map((worker) => workerDailyDigestSnapshot(db, worker.id, reportDate)).filter(Boolean);
  const reportsWithDelivery = reports.map((report) => {
    const settings = workerDailyReportSettings(db, db.users?.[report.workerId]);
    return { report, settings, eligible: shouldSendWorkerDailyReport(report, settings) };
  });
  if (dryRun) {
    const reportStatuses = await Promise.all(reportsWithDelivery.map(async ({ report, settings, eligible }) => ({
      workerId: report.workerId,
      workerName: report.workerName,
      lines: report.lines.length,
      warnings: report.warnings.length,
      emailEnabled: settings.emailEnabled,
      recipientEmail: settings.recipientEmail,
      includeZeroHours: settings.includeZeroHours,
      eligible,
      sent: String((await workerDigestDeliveryStatus(db, report.workerId, reportDate))?.status || "") === "sent"
    })));
    return { date: reportDate, dryRun: true, reports: reportStatuses, skipped: workers.length - reports.length };
  }

  await purgeExpiredWorkerDigestRuns(db);

  const reportsToSend = reportsWithDelivery.filter(({ eligible }) => eligible);
  if (!reportsToSend.length) {
    const result = { date: reportDate, sent: [], alreadySent: [], skipped: workers.length };
    scheduleAuditLog({
      actor: { id: "system", name: "Sistem" },
      action: "system.worker_digest.completed",
      targetType: "worker_digest",
      severity: "info",
      context: { reportDate, sentCount: 0, alreadySentCount: 0, skippedWorkers: result.skipped }
    });
    return result;
  }

  const owner = googleDriveOwner(db);
  const ownerEmail = String(owner?.email || GOOGLE_DRIVE_OWNER_EMAIL || "").trim().toLowerCase();
  if (!validEmailAddress(ownerEmail) || !googleReady() || !googleWorkspaceTokenAvailable(owner)) {
    const error = "Bojan mora v Nastavitvah ponovno povezati Google Dokumente, preglednice in Gmail.";
    await recordOperationalAlert({ code: "worker-digest-google-unavailable", severity: "warning", title: "No\u010dni povzetki ur niso pripravljeni", message: error });
    throw new Error(error);
  }
  const { google } = require("googleapis");
  const gmail = google.gmail({ version: "v1", auth: googleClient({ headers: {}, socket: {} }, owner.google.tokens) });
  const sent = [];
  const alreadySent = [];
  const errors = [];
  for (const { report, settings } of reportsToSend) {
    const recipientEmail = settings.recipientEmail;
    let reserved = false;
    let gmailSent = false;
    try {
      const reservation = await reserveWorkerDigestDelivery(db, report, recipientEmail);
      reserved = Boolean(reservation.reserved);
      if (!reserved) {
        if (String(reservation.run?.status || "") === "sending") {
          throw new Error("Dnevni povzetek se \u017ee po\u0161ilja; ponovni poskus bo samodejen.");
        }
        alreadySent.push({
          workerId: report.workerId,
          workerName: report.workerName,
          sentAt: String(reservation.run?.sentAt || ""),
          lines: report.lines.length,
          warnings: report.warnings.length
        });
        continue;
      }
      const html = workerDailyReportHtml(report);
      const text = workerDailyReportText(report);
      const message = await gmail.users.messages.send({
        userId: "me",
        requestBody: {
          raw: gmailWorkerDigestMessageRaw({ to: recipientEmail, workerName: report.workerName, date: report.date, html, text })
        }
      });
      gmailSent = true;
      const messageId = String(message.data?.id || "");
      await completeWorkerDigestDelivery(db, report, recipientEmail, messageId);
      // JSON installs have no separate digest table, so persist the delivered
      // marker only after Gmail accepted the message.
      if (!DATABASE_URL) await writeDbAsync(db);
      sent.push({ workerId: report.workerId, workerName: report.workerName, recipientEmail, messageId, lines: report.lines.length, warnings: report.warnings.length });
    } catch (error) {
      if (reserved && !gmailSent) {
        try {
          await releaseWorkerDigestDelivery(report);
        } catch (releaseError) {
          console.error(`Dnevnega povzetka ni bilo mogo\u010de sprostiti za ponovni poskus: ${releaseError.message || releaseError}`);
        }
      }
      errors.push(`${report.workerName}: ${error.message || error}`);
    }
  }
  if (errors.length) {
    const message = errors.join("; ").slice(0, 1_500);
    await recordOperationalAlert({ code: `worker-digest-failed-${reportDate}`, severity: "warning", title: "No\u010dni povzetek ur ni v celoti pripravljen", message });
    throw new Error(message);
  }
  const result = { date: reportDate, sent, alreadySent, skipped: workers.length - reportsToSend.length };
  scheduleAuditLog({
    actor: { id: "system", name: "Sistem" },
    action: "system.worker_digest.completed",
    targetType: "worker_digest",
    severity: "info",
    context: {
      reportDate,
      sentCount: sent.length,
      alreadySentCount: alreadySent.length,
      skippedWorkers: result.skipped
    }
  });
  return result;
}
// A saved OAuth token is not proof that Google still accepts it. Check the
// token with a read-only Drive request before showing the connection as ready.
async function googleDriveConnectionStatus(req, db) {
  const driveOwner = googleDriveOwner(db);
  const configured = googleDriveTasksReady() && googleDriveAttachmentsReady();
  const base = {
    configured,
    tasksFolderConfigured: googleDriveTasksReady(),
    attachmentsFolderConfigured: googleDriveAttachmentsReady(),
    connected: googleDriveTokenAvailable(driveOwner),
    gmailConnected: googleWorkspaceTokenAvailable(driveOwner),
    usable: false,
    reconnectRequired: false,
    checkUnavailable: false
  };
  if (!configured) return base;
  if (!base.connected) return { ...base, reconnectRequired: true };
  try {
    const { google } = require("googleapis");
    const drive = google.drive({ version: "v3", auth: googleClient(req, driveOwner.google.tokens) });
    await drive.about.get({ fields: "user(emailAddress)" });
    return { ...base, usable: true };
  } catch (error) {
    if (googleConnectionFailure(error)) return { ...base, reconnectRequired: true };
    // A temporary Google/network problem must not incorrectly tell Bojan to
    // revoke and reconnect a valid account.
    return { ...base, checkUnavailable: true };
  }
}

async function deleteRetentionManagedDriveFiles(db, files) {
  if (!files.length) return { deleted: 0, skipped: 0 };
  const owner = googleDriveOwner(db);
  if (!googleDriveTokenAvailable(owner)) throw new Error("Google Drive povezava ni na voljo za čiščenje arhivskih prilog.");
  const drive = systemGoogleDriveClient(owner.google.tokens);
  let deleted = 0;
  let skipped = 0;
  for (const file of files) {
    try {
      const metadata = await drive.files.get({ fileId: file.fileId, fields: "id,appProperties,owners(emailAddress)" });
      const ownedByBojan = (metadata.data.owners || []).some((item) => String(item.emailAddress || "").toLowerCase() === GOOGLE_DRIVE_OWNER_EMAIL);
      if (!ownedByBojan || metadata.data.appProperties?.indusApp !== INDUS_GOOGLE_APP_ID) {
        skipped += 1;
        continue;
      }
      await drive.files.delete({ fileId: file.fileId });
      deleted += 1;
    } catch (error) {
      const status = Number(error?.response?.status || error?.code || 0);
      if (status === 404) continue;
      throw error;
    }
  }
  return { deleted, skipped };
}

async function approveRetentionGroupsForPurge(db, groups, label) {
  const approvedGroups = [];
  const drive = { deleted: 0, skipped: 0 };
  let blocked = 0;
  for (const group of groups || []) {
    try {
      const result = await deleteRetentionManagedDriveFiles(db, group.managedDriveFiles || []);
      drive.deleted += result.deleted;
      drive.skipped += result.skipped;
      approvedGroups.push(group);
    } catch (error) {
      blocked += 1;
      console.error(`${label} za ${group.id} niso bile očiščene: ${error.message || error}`);
    }
  }
  return { approvedGroups, drive, blocked };
}

async function runArchiveRetentionCleanup() {
  const db = await readDbAsync();
  // Permanent deletion is deliberately conservative: an app-managed Drive file
  // must be removed (or safely identified as already gone) before its event is
  // removed locally. External Docs/Sheets are never part of these candidates.
  const trashCandidates = trashedTodoRetentionCandidates(db);
  const trashApproval = await approveRetentionGroupsForPurge(db, trashCandidates.groups, "Priloge iz koša");
  const trashed = purgeExpiredTrashedTodoGroups(db, Date.now(), trashApproval.approvedGroups);
  const candidates = archiveRetentionCandidates(db);
  const archiveApproval = await approveRetentionGroupsForPurge(db, candidates.groups, "Arhivske priloge");
  const purged = purgeArchivedTodoGroups(db, archiveApproval.approvedGroups);
  // Expired Undo/pending uploads must not pin unused metadata forever.
  const unusedAttachmentsPruned = pruneUnusedTodoAttachments(db);
  const drive = {
    deleted: trashApproval.drive.deleted + archiveApproval.drive.deleted,
    skipped: trashApproval.drive.skipped + archiveApproval.drive.skipped
  };
  const blocked = trashApproval.blocked + archiveApproval.blocked;
  const cleanupChanged = Boolean(purged.todos || trashed.todos || blocked);
  const cleanupAudit = cleanupChanged ? {
    actor: { id: "system", name: "Sistem" },
    action: blocked ? "system.retention_cleanup.blocked" : "system.retention_cleanup.completed",
    targetType: "retention_cleanup",
    severity: blocked ? "warning" : "info",
    context: {
      archiveEventsRemoved: Number(purged.todos || 0),
      trashEventsRemoved: Number(trashed.todos || 0),
      attachmentsRemoved: Number(purged.attachments || 0) + Number(trashed.attachments || 0),
      adHocClientsRemoved: Number(purged.adHocClients || 0) + Number(trashed.adHocClients || 0),
      driveFilesRemoved: Number(drive.deleted || 0),
      driveFilesSkipped: Number(drive.skipped || 0),
      blockedGroups: Number(blocked || 0)
    }
  } : null;
  if (!DATABASE_URL && cleanupAudit) recordAuditLog(db, cleanupAudit);
  if (purged.todos || trashed.todos || unusedAttachmentsPruned || (!DATABASE_URL && cleanupAudit)) await writeDbAsync(db);
  if (DATABASE_URL && cleanupAudit) scheduleAuditLog(cleanupAudit);
  if (blocked) {
    await recordOperationalAlert({
      code: "archive-retention-drive-cleanup-failed",
      severity: "warning",
      title: "Čiščenje arhiva ali koša čaka na Google Drive",
      message: `${blocked} dogodkov ni bilo očiščenih, ker njihovih aplikacijskih Drive prilog ni bilo mogoče varno odstraniti. Poveži Google Drive in sistem bo poskusil znova.`
    });
  }
  return { ...candidates, purged, trashed, trashCandidates, drive, blocked };
}
function scheduleArchiveRetentionCleanup(force = false) {
  if (archiveRetentionCleanupPromise) return archiveRetentionCleanupPromise;
  if (!force && archiveRetentionCleanupLastAt && Date.now() - archiveRetentionCleanupLastAt < ARCHIVE_RETENTION_CLEANUP_INTERVAL_MS) return Promise.resolve(null);
  archiveRetentionCleanupPromise = mutationQueue.then(async () => {
    const result = await runArchiveRetentionCleanup();
    archiveRetentionCleanupLastAt = Date.now();
    if (result.purged.todos) console.info(`Čiščenje arhiva: ${result.purged.todos} dogodkov, ${result.purged.attachments} prilog, ${result.purged.adHocClients} ad-hoc strank.`);
    if (result.trashed?.todos) console.info(`Čiščenje koša: ${result.trashed.todos} dogodkov, ${result.trashed.attachments} prilog, ${result.trashed.adHocClients} ad-hoc strank.`);
    return result;
  });
  mutationQueue = archiveRetentionCleanupPromise.catch((error) => {
    console.error(`Čiščenje arhiva ni uspelo: ${error.message || error}`);
    // Keep diagnostics outside the mutation queue and do not send raw exceptions.
    recordOperationalAlert({
      code: "archive-retention-cleanup-failed",
      severity: "warning",
      title: "Čiščenje arhiva in koša ni uspelo",
      message: "Samodejni postopek ni bil dokončan. Preveri dnevnik strežnika in prosti prostor. Sistem bo poskusil znova."
    }).catch(() => console.error("Obvestilo o neuspešnem čiščenju ni bilo poslano."));
    scheduleAuditLog({
      actor: { id: "system", name: "Sistem" },
      action: "system.retention_cleanup.failed",
      targetType: "retention_cleanup",
      severity: "error",
      context: { errorClass: cleanAuditLogText(error?.name || "Error", 80) }
    }, { dedupeMs: 10 * 60_000 });
  });
  return archiveRetentionCleanupPromise.finally(() => { archiveRetentionCleanupPromise = null; });
}

function todoStatusDefinition(status) {
  return TODO_STATUS_DEFINITIONS[status] || TODO_STATUS_DEFINITIONS.open;
}

function entrySummary(entry) {
  const title = entry.work || entry.material || "Delo";
  if (entry.status === "errand") return title || "Opravki";
  if (entry.status === "vacation") return title || "Dopust";
  return `${entry.client || "Stranka"} - ${title}`;
}

const STATIC_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ttf": "font/ttf",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".pfb": "application/octet-stream",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml"
};

function serveStatic(req, res) {
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(405, securityHeaders({
      "Content-Type": "text/plain; charset=utf-8",
      "Allow": "GET, HEAD"
    }));
    res.end(req.method === "HEAD" ? undefined : "Method not allowed");
    return;
  }

  let pathname;
  let requestUrl;
  try {
    requestUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch {
    sendText(res, 400, "Bad request", "text/plain");
    return;
  }

  let filePath;
  let cacheControl = "no-store";
  if (pathname === "/" || pathname === "/index.html") {
    filePath = path.join(root, "index.html");
  } else if (["/manifest.webmanifest", "/service-worker.js"].includes(pathname)) {
    filePath = path.join(root, pathname.slice(1));
    cacheControl = "no-cache";
  } else if (pathname.startsWith("/vendor/pdfjs/")) {
    const vendorRoot = path.resolve(root, "..", "node_modules", "pdfjs-dist");
    const relativePath = pathname.slice("/vendor/pdfjs/".length);
    const allowedVendorPath = ["build/", "standard_fonts/", "wasm/"]
      .some((prefix) => relativePath.startsWith(prefix));
    filePath = path.resolve(vendorRoot, relativePath);
    if (!allowedVendorPath || (filePath !== vendorRoot && !filePath.startsWith(`${vendorRoot}${path.sep}`))) {
      sendText(res, 404, "Not found", "text/plain");
      return;
    }
    cacheControl = "public, max-age=31536000, immutable";
  } else if (pathname.startsWith("/assets/")) {
    const assetsRoot = path.join(root, "assets");
    filePath = path.resolve(root, `.${pathname}`);
    if (filePath !== assetsRoot && !filePath.startsWith(`${assetsRoot}${path.sep}`)) {
      sendText(res, 404, "Not found", "text/plain");
      return;
    }
    cacheControl = "public, max-age=86400";
  } else {
    sendText(res, 404, "Not found", "text/plain");
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendText(res, 404, "Not found", "text/plain");
      return;
    }
    const type = STATIC_TYPES[path.extname(filePath).toLowerCase()];
    if (!type) {
      sendText(res, 404, "Not found", "text/plain");
      return;
    }
    let responseData = data;
    let nonce = "";
    if (filePath === path.join(root, "index.html")) {
      nonce = crypto.randomBytes(18).toString("base64");
      const quickMode = String(requestUrl.searchParams.get("quick") || "");
      const quickManifest = ["task", "hours", "material"].includes(quickMode)
        ? `/manifest.webmanifest?quick=${encodeURIComponent(quickMode)}`
        : "/manifest.webmanifest";
      let html;
      try {
        html = renderAppShell(data.toString("utf8"), config());
      } catch (error) {
        console.error("App shell assembly failed:", error.message);
        sendText(res, 500, "Application unavailable", "text/plain");
        return;
      }
      responseData = Buffer.from(html
        .replace('href="/manifest.webmanifest"', `href="${quickManifest}"`)
        .replace("<style>", `<style nonce="${nonce}">`)
        .replace("<script>", `<script nonce="${nonce}">`), "utf8");
    } else if (pathname === "/manifest.webmanifest") {
      const quickMode = String(requestUrl.searchParams.get("quick") || "");
      if (["task", "hours", "material"].includes(quickMode)) {
        const quickNames = {
          task: "Nov dogodek",
          hours: "Vpis ur",
          material: "Vpis materiala"
        };
        const manifest = JSON.parse(data.toString("utf8"));
        manifest.id = `/?quick=${quickMode}`;
        manifest.name = `${quickNames[quickMode]} · INDUS URE`;
        manifest.short_name = quickNames[quickMode];
        manifest.start_url = `/?quick=${quickMode}`;
        responseData = Buffer.from(JSON.stringify(manifest), "utf8");
      }
    }
    res.writeHead(200, securityHeaders({
      "Content-Type": type,
      "Cache-Control": cacheControl,
      "Content-Length": responseData.length
    }, nonce));
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(responseData);
    }
  });
}

function cleanupPendingGoogleStates(now = Date.now()) {
  const cutoff = now - 10 * 60 * 1000;
  for (const [state, pending] of pendingGoogleLogins) {
    const startedAt = typeof pending === "number" ? pending : Number(pending?.startedAt || 0);
    if (startedAt < cutoff) pendingGoogleLogins.delete(state);
  }
  for (const [state, pending] of pendingGoogleConnections) {
    if (pending.startedAt < cutoff) pendingGoogleConnections.delete(state);
  }
}

// Runtime settings may extend an alert cooldown. Keep these timestamps for
// the longest allowed interval so reconfiguration never re-sends an alert.
const maxAlertCooldownMs = require("./app-config").rules.monitor.alertCooldownHours[1] * 3600000;
function pruneAuthMemory(now = Date.now()) {
  for (const cache of [todoEditLocks, entryEditLocks, clientReportDownloadTickets, todoSharePdfDownloadTickets, auditLogCooldowns]) {
    for (const [key, record] of cache) if (record.expiresAt <= now) cache.delete(key);
  }
  for (const [code, at] of monitorAlertCooldowns) if (now - at >= maxAlertCooldownMs) monitorAlertCooldowns.delete(code);
  for (const [key, attempts] of testLoginFailures) {
    if (!attempts.some(at => now - at < 10 * 60_000)) testLoginFailures.delete(key);
  }
  lanPasswordAttempts.prune(now);
  todoHandovers.prune(now);
  cleanupPendingGoogleStates(now);
  calendarHttp.prunePending(now);
}

function pruneAuthStorage() {
  if (DATABASE_URL) return prunePostgresAuth(getPgPool());
  return runSerializedWork(() => {
    // Test/local JSON only: read the latest raw file inside the queue. Do not
    // normalize unrelated data, create Undo entries, or advance syncRevision.
    const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
    if (pruneExpiredSessions(db.sessions)) writeDb(db);
  });
}

const MAX_BROWSER_RESTORE_BYTES = 1_500 * 1024 * 1024;
const MAX_BROWSER_RESTORE_FILES = 20_000;

function browserBackupUser(user = {}) {
  return {
    id: String(user.id || ""),
    email: String(user.email || ""),
    name: String(user.name || ""),
    role: user.role === "boss" ? "boss" : "worker",
    avatar: String(user.avatar || ""),
    workerKind: workerAccess.kind(user)
  };
}

function browserBackupState(db) {
  const attachments = Object.fromEntries(Object.entries(db.attachments || {}).map(([id, attachment]) => {
    const copy = { ...attachment };
    delete copy.data;
    delete copy.thumbnailData;
    return [id, copy];
  }));
  return {
    format: "indus-ure-browser-backup-v1",
    exportedAt: new Date().toISOString(),
    includes: ["data", "settings", "media"],
    excludes: ["sessions", "password hashes", "OAuth tokens", "server secrets"],
    snapshot: {
      users: Object.fromEntries(Object.entries(db.users || {}).map(([id, user]) => [id, browserBackupUser(user)])),
      entries: db.entries || [],
      todos: db.todos || [],
      absences: db.absences || [],
      taskGroups: db.taskGroups || [],
      taskGroupMembers: db.taskGroupMembers || [],
      attachments,
      debts: db.debts || [],
      clients: db.clients || [],
      billingLocks: db.billingLocks || [],
      payrolls: db.payrolls || [],
      clientBills: db.clientBills || [],
      settings: db.settings || {}
    }
  };
}

async function createZipArchive() {
  // Archiver 8 is ESM; import lazily so all supported Node 20 builds can load it.
  const { ZipArchive } = await import("archiver");
  return new ZipArchive({ zlib: { level: 9 } });
}

async function sendBrowserBackup(res, db, mediaDir = MEDIA_DIR) {
  const filename = `indus-ure-data-${new Date().toISOString().slice(0, 10)}.zip`;
  const archive = await createZipArchive();
  archive.on("error", (error) => res.destroy(error));
  res.writeHead(200, securityHeaders({
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store"
  }));
  archive.pipe(res);
  archive.append(JSON.stringify(browserBackupState(db), null, 2), { name: "metadata.json" });
  if (fs.existsSync(mediaDir)) archive.directory(mediaDir, "media");
  await archive.finalize();
}

function safeRestoreRelativePath(value) {
  const normalized = String(value || "").replaceAll("\\", "/");
  if (!normalized || normalized.startsWith("/") || normalized.includes("\u0000")) return "";
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return "";
  return normalized;
}

async function receiveBrowserRestoreZip(req) {
  const declared = Number(req.headers["content-length"] || 0);
  if (declared && (!Number.isFinite(declared) || declared > MAX_BROWSER_RESTORE_BYTES)) throw new Error("Varnostna kopija je prevelika za uvoz.");
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "indus-ure-restore-"));
  const file = path.join(directory, "upload.zip");
  const output = fs.createWriteStream(file, { mode: 0o600 });
  let total = 0;
  req.on("data", (chunk) => {
    total += chunk.length;
    if (total > MAX_BROWSER_RESTORE_BYTES) req.destroy(new Error("Varnostna kopija je prevelika za uvoz."));
  });
  try {
    await pipeline(req, output);
    if (!total) throw new Error("Varnostna kopija je prazna.");
    return { directory, file };
  } catch (error) {
    await fsp.rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function extractBrowserRestoreZip(zipFile, directory) {
  const unzipper = require("unzipper");
  const zip = await unzipper.Open.file(zipFile);
  if (!zip.files.length || zip.files.length > MAX_BROWSER_RESTORE_FILES) throw new Error("ZIP ima neveljavno število datotek.");
  let total = 0;
  for (const entry of zip.files) {
    // Archive directory entries end in a separator; regular files never may.
    const isDirectory = entry.type === "Directory";
    const relative = safeRestoreRelativePath(isDirectory ? entry.path.replace(/[/\\]$/, "") : entry.path);
    if (!relative.startsWith("media/") && relative !== (isDirectory ? "media" : "metadata.json")) throw new Error("ZIP vsebuje nedovoljeno pot.");
    if (isDirectory) continue;
    const size = Number(entry.uncompressedSize || 0);
    total += size;
    if (!Number.isFinite(size) || total > MAX_BROWSER_RESTORE_BYTES) throw new Error("Razširjena varnostna kopija je prevelika.");
    const destination = path.resolve(directory, relative);
    if (!destination.startsWith(`${directory}${path.sep}`)) throw new Error("ZIP pot ni varna.");
    await fsp.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await pipeline(entry.stream(), fs.createWriteStream(destination, { mode: 0o600 }));
  }
  const metadataPath = path.join(directory, "metadata.json");
  let metadata;
  try {
    metadata = JSON.parse(await fsp.readFile(metadataPath, "utf8"));
  } catch {
    throw new Error("ZIP nima veljavne datoteke metadata.json.");
  }
  if (metadata?.format !== "indus-ure-browser-backup-v1" || !metadata.snapshot || typeof metadata.snapshot !== "object") {
    throw new Error("To ni veljavna varnostna kopija INDUS URE.");
  }
  return metadata;
}

function restoredBrowserState(current, metadata) {
  const snapshot = metadata.snapshot || {};
  const arrays = ["entries", "todos", "absences", "taskGroups", "taskGroupMembers", "debts", "clients", "billingLocks", "payrolls", "clientBills"];
  for (const key of arrays) if (snapshot[key] !== undefined && !Array.isArray(snapshot[key])) throw new Error(`Neveljavni podatki: ${key}.`);
  if (snapshot.attachments !== undefined && (typeof snapshot.attachments !== "object" || Array.isArray(snapshot.attachments))) throw new Error("Neveljavni podatki prilog.");
  const importedUsers = snapshot.users && typeof snapshot.users === "object" ? snapshot.users : {};
  const users = Object.fromEntries(Object.entries(current.users || {}).map(([id, currentUser]) => {
    const imported = importedUsers[id] || {};
    return [id, {
      ...currentUser,
      ...browserBackupUser({ ...currentUser, ...imported }),
      passwordHash: currentUser.passwordHash,
      google: currentUser.google
    }];
  }));
  return normalizeDb({
    ...current,
    users,
    sessions: {},
    todoCreateReceipts: {},
    entries: snapshot.entries || [],
    todos: snapshot.todos || [],
    absences: snapshot.absences || [],
    taskGroups: snapshot.taskGroups || [],
    taskGroupMembers: snapshot.taskGroupMembers || [],
    attachments: snapshot.attachments || {},
    debts: snapshot.debts || [],
    clients: snapshot.clients || [],
    billingLocks: snapshot.billingLocks || [],
    payrolls: snapshot.payrolls || [],
    clientBills: snapshot.clientBills || [],
    settings: snapshot.settings && typeof snapshot.settings === "object" ? snapshot.settings : {},
    restoredAt: new Date().toISOString(),
    restoredFromBrowserBackupAt: String(metadata.exportedAt || "")
  }).db;
}

async function assertRestoredMediaExists(restored, stagedMediaDir) {
  for (const attachment of Object.values(restored.attachments || {})) {
    for (const key of [attachment.storageKey, attachment.thumbnailKey].filter(Boolean)) {
      const relative = safeRestoreRelativePath(key);
      const candidate = relative ? path.resolve(stagedMediaDir, relative) : "";
      if (!candidate || !candidate.startsWith(`${stagedMediaDir}${path.sep}`) || !fs.existsSync(candidate)) {
        throw new Error("Varnostna kopija nima vseh datotek prilog.");
      }
    }
  }
}

async function restoreBrowserBackup(upload, currentDb) {
  if (!DATABASE_URL) throw new Error("Obnova v brskalniku je na voljo samo s PostgreSQL hrambo.");
  const stage = await fsp.mkdtemp(path.join(path.dirname(MEDIA_DIR), ".indus-ure-restore-"));
  try {
    const metadata = await extractBrowserRestoreZip(upload.file, stage);
    const restored = restoredBrowserState(currentDb, metadata);
    const stagedMedia = path.join(stage, "media");
    await fsp.mkdir(stagedMedia, { recursive: true, mode: 0o700 });
    await assertRestoredMediaExists(restored, stagedMedia);
    // Content-addressed media is immutable. Never swap/remove the live directory:
    // an external writer may commit while the archive is being processed.
    await installRestoredMedia(restored, stagedMedia, MEDIA_DIR);
    // Preserve the object carrying the original CAS revision. A parallel commit
    // rejects this restore atomically; newly copied, unreferenced files are safe.
    Object.assign(currentDb, restored);
    await writeDbAsync(currentDb);
    return { restoredAt: restored.restoredAt, rollbackMedia: "" };
  } finally {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(upload.directory, { recursive: true, force: true }).catch(() => {});
  }
}

async function serverRuntimeStatus() {
  let disk = { available: false, totalBytes: 0, freeBytes: 0, usedPercent: 0 };
  try {
    const stats = await fsp.statfs('/');
    const blockSize = Number(stats.bsize || stats.frsize || 1);
    const totalBlocks = Number(stats.blocks || 0);
    const freeBlocks = Number(stats.bavail || stats.bfree || 0);
    const totalBytes = totalBlocks * blockSize;
    const freeBytes = freeBlocks * blockSize;
    disk = { available: Boolean(totalBytes), totalBytes, freeBytes, usedPercent: totalBytes ? Math.max(0, Math.min(100, (1 - freeBytes / totalBytes) * 100)) : 0 };
  } catch {}
  let lastBackup = null;
  let attachments = { count: 0, totalBytes: 0 };
  if (DATABASE_URL) {
    try {
      const result = await getPgPool().query("select data, finished_at from indus_backup_runs where status = 'success' order by finished_at desc limit 1");
      const row = result.rows[0];
      if (row) lastBackup = { finishedAt: row.finished_at, archiveBytes: Math.max(0, Number(row.data?.bytes || 0)), recoveryFile: String(row.data?.recoveryFile || '') };
    } catch {}
  }
  if (DATABASE_URL) {
    try {
      const result = await getPgPool().query("select count(*)::int as count, coalesce(sum(byte_size), 0)::bigint as total_bytes from indus_attachments");
      const row = result.rows[0] || {};
      attachments = { count: Math.max(0, Number(row.count || 0)), totalBytes: Math.max(0, Number(row.total_bytes || 0)) };
    } catch {}
  }
  const totalRamBytes = Number(os.totalmem() || 0);
  const freeRamBytes = Number(os.freemem() || 0);
  const cores = Math.max(1, Number(os.cpus()?.length || 1));
  const load1 = Number(os.loadavg?.()[0] || 0);
  return {
    cpu: { cores, load1, loadPercent: Math.max(0, Math.min(100, load1 / cores * 100)) },
    ram: { totalBytes: totalRamBytes, usedBytes: Math.max(0, totalRamBytes - freeRamBytes), usedPercent: totalRamBytes ? Math.max(0, Math.min(100, (1 - freeRamBytes / totalRamBytes) * 100)) : 0 },
    disk,
    attachments,
    uptimeSeconds: Math.max(0, Number(os.uptime() || 0)),
    appUptimeSeconds: Math.max(0, Number(process.uptime() || 0)),
    lastBackup
  };
}

async function installRestoredMedia(restored, stagedMedia, destination) {
  const hashFile = async file => {
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest("hex");
  };
  for (const attachment of Object.values(restored.attachments || {})) {
    for (const key of [attachment.storageKey, attachment.thumbnailKey].filter(Boolean)) {
      const relative = safeRestoreRelativePath(key);
      if (!relative) throw new Error("Neveljavna pot priloge v varnostni kopiji.");
      const source = path.join(stagedMedia, relative), target = path.join(destination, relative);
      await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      // Publish the complete file atomically, without overwriting a live object.
      try { await fsp.link(source, target); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (await hashFile(source) !== await hashFile(target)) throw new Error("Obnova ima drugačno vsebino za obstoječo prilogo; obnova je preklicana.");
      }
    }
  }
}

async function backupStatus() {
  if (!DATABASE_URL) return [];
  const result = await getPgPool().query("select status, data, created_at, finished_at from indus_backup_runs order by created_at desc limit 12");
  return result.rows.map((row) => ({ ...row.data, status: row.status, createdAt: row.created_at, finishedAt: row.finished_at }));
}
async function sendOperationalAlertEmail(notification) {
  if (!ALERT_SMTP_URL || !ALERT_EMAIL_FROM || !ALERT_EMAIL_TO) return false;
  try {
    if (!alertTransport) alertTransport = require("nodemailer").createTransport(ALERT_SMTP_URL);
    await alertTransport.sendMail({
      from: ALERT_EMAIL_FROM,
      to: ALERT_EMAIL_TO,
      subject: `[INDUS URE] ${notification.title}`,
      text: `${notification.message}\n\nČas: ${notification.createdAt}\nKoda: ${notification.code}`
    });
    return true;
  } catch (error) {
    console.error(`Sistemskega e-poštnega opozorila ni bilo mogoče poslati: ${error.message || error}`);
    return false;
  }
}

async function collapseUnreadOperationalAlerts() {
  if (!DATABASE_URL) return 0;
  const result = await getPgPool().query(
    `delete from indus_notifications
     where id in (
       select id from (
         select id, row_number() over (
           partition by data ->> 'code'
           order by created_at desc, id desc
         ) as row_number
         from indus_notifications
         where user_id = $1
           and read_at is null
           and coalesce(data ->> 'code', '') <> ''
       ) duplicates
       where row_number > 1
     )`,
    ["bojan"]
  );
  return result.rowCount || 0;
}

function deniedGoogleLoginCode(email) {
  return `denied-google-login-${crypto.createHash("sha256").update(String(email || "").toLowerCase()).digest("hex").slice(0, 20)}`;
}

async function recordDeniedGoogleLogin(email, req = null) {
  const normalizedEmail = String(email || "").trim().toLowerCase().slice(0, 254);
  if (!normalizedEmail) return;
  scheduleAuditLog({
    actor: { id: "anonymous", name: "Neznan Google račun" },
    action: "auth.google.denied",
    targetType: "login",
    targetId: crypto.createHash("sha256").update(normalizedEmail).digest("hex").slice(0, 16),
    severity: "security",
    context: {
      provider: "google",
      accountFingerprint: crypto.createHash("sha256").update(normalizedEmail).digest("hex").slice(0, 16),
      source: req ? auditRequestSource(req) : "unknown"
    }
  }, { dedupeMs: 2 * 60_000 });
  if (DATABASE_URL) {
    try {
      await getPgPool().query(
        "insert into indus_access_attempts (id, email, outcome) values ($1, $2, $3)",
        [crypto.randomUUID(), normalizedEmail, "denied"]
      );
      await prunePostgresAccessAttempts(getPgPool());
    } catch (error) {
      console.error(`Zavrnjene Google prijave ni bilo mogoče zapisati: ${error.message || error}`);
    }
  }
  await recordOperationalAlert({
    code: deniedGoogleLoginCode(normalizedEmail),
    severity: "warning",
    title: "Dostop zavrnjen",
    message: `Zavrnjen je bil poskus prijave z Google računom ${normalizedEmail}.`
  });
}
async function recordOperationalAlert({ code, severity = "warning", title, message }) {
  const last = Number(monitorAlertCooldowns.get(code) || 0);
  if (Date.now() - last < config().monitor.alertCooldownHours * 3600000) return false;
  monitorAlertCooldowns.set(code, Date.now());
  const notification = { id: crypto.randomUUID(), code, severity, title, message, createdAt: new Date().toISOString() };
  if (DATABASE_URL) {
    try {
      // This check survives an application restart. An unresolved alert is one
      // condition, not a new notification every time the monitoring job runs.
      const existing = await getPgPool().query(
        `select id from indus_notifications
         where user_id = $1 and read_at is null and data ->> 'code' = $2
         order by created_at desc limit 1`,
        ["bojan", code]
      );
      if (existing.rowCount) {
        await collapseUnreadOperationalAlerts();
        return false;
      }
      await getPgPool().query(
        `insert into indus_notifications (id, user_id, severity, data)
         values ($1, $2, $3, $4::jsonb)`,
        [notification.id, "bojan", severity, JSON.stringify(notification)]
      );
    } catch (error) {
      console.error(`Sistemskega opozorila ni bilo mogoče shraniti: ${error.message || error}`);
    }
  }
  await sendOperationalAlertEmail(notification);
  scheduleAuditLog({
    actor: { id: "system", name: "Sistem" },
    action: "system.operational_alert",
    targetType: "operational_alert",
    targetId: cleanAuditLogText(code, 120),
    severity: auditLogSeverity(severity),
    context: { code: cleanAuditLogText(code, 120) }
  }, { dedupeMs: config().monitor.alertCooldownHours * 3600000 });
  return true;
}

async function listOperationalNotifications() {
  if (!DATABASE_URL) return [];
  // Read operational alerts are transient: keep the acknowledgement visible in
  // the current dialog, then remove it on the next application refresh.
  await getPgPool().query("delete from indus_notifications where user_id = $1 and read_at is not null", ["bojan"]);
  // Older application restarts may already have produced duplicates. Keep the
  // newest occurrence of each still-active code before showing the list.
  await collapseUnreadOperationalAlerts();
  const result = await getPgPool().query(
    `select id, severity, read_at, data, created_at
     from indus_notifications where user_id = $1 and read_at is null order by created_at desc limit 40`,
    ["bojan"]
  );
  return result.rows.map((row) => ({ ...row.data, id: row.id, severity: row.severity, readAt: row.read_at, createdAt: row.created_at }));
}
async function markOperationalNotificationRead(id) {
  if (!DATABASE_URL) return;
  await getPgPool().query("update indus_notifications set read_at = now() where id = $1 and user_id = $2", [id, "bojan"]);
}

async function runOperationalMonitor() {
  const issues = [];
  if (DATABASE_URL) {
    try {
      await getPgPool().query("select 1");
    } catch {
      issues.push({ code: "database-unreachable", severity: "critical", title: "PostgreSQL ni dosegljiv", message: "Aplikacija se ne more povezati z bazo podatkov." });
    }
    try {
      const latestRun = await getPgPool().query("select status, data, created_at, finished_at from indus_backup_runs order by created_at desc limit 1");
      const recent = latestRun.rows[0];
      const cleanupIssue = backupCleanupIssue({ ...recent?.data, status: recent?.status });
      if (cleanupIssue) issues.push(cleanupIssue);
      if (recent?.status === "failed") {
        const detail = String(recent.data?.error || "Neznana napaka pri nocnem backupu.").slice(0, 600);
        issues.push({ code: "backup-failed", severity: "critical", title: "Varnostna kopija ni uspela", message: `Zadnji samodejni recovery backup ni uspel: ${detail}` });
      }
      const backup = await getPgPool().query("select finished_at from indus_backup_runs where status = 'success' order by finished_at desc limit 1");
      const latest = new Date(backup.rows[0]?.finished_at || 0).getTime();
      if (recent?.status !== "failed" && (!latest || Date.now() - latest > config().monitor.backupStaleHours * 3600000)) {
        issues.push({ code: "backup-stale", severity: "warning", title: "Varnostna kopija je zastarela", message: "Ni preverjene recovery varnostne kopije v zadnjih 36 urah." });
      }
    } catch {
      // Database availability alert above contains the useful information.
    }
  }
  try {
    const stats = await fsp.statfs('/');
    const free = Number(stats.bavail || stats.bfree || 0);
    const total = Number(stats.blocks || 0);
    const usedPercent = total ? (1 - free / total) * 100 : 0;
    if (total && usedPercent >= MONITOR_DISK_WARNING_PERCENT) {
      issues.push({ code: 'storage-low', severity: 'warning', title: 'Disk stre\u017enika je skoraj poln', message: `Disk stre\u017enika je ${Math.round(usedPercent)} % zaseden (opozorilo pri ${MONITOR_DISK_WARNING_PERCENT} %).` });
    }
  } catch {
    issues.push({ code: 'storage-unavailable', severity: 'critical', title: 'Diska stre\u017enika ni mogo\u010de preveriti', message: 'Stre\u017enik ne more preveriti prostora na sistemskem disku.' });
  }
  const rssMb = process.memoryUsage().rss / 1024 / 1024;
  if (rssMb > MONITOR_MAX_RSS_MB) {
    issues.push({ code: "memory-high", severity: "warning", title: "Poraba pomnilnika je visoka", message: `Proces INDUS URE porabi ${Math.round(rssMb)} MB RAM.` });
  }
  issues.push(...await require("./security-status").readSecurityAlerts(process.env.INDUS_SECURITY_STATUS_FILE));
  for (const issue of issues) await recordOperationalAlert(issue);
  if (DATABASE_URL) {
    try {
      await purgeExpiredPersistedAuditLog();
    } catch (error) {
      console.error(`Revizijskega dnevnika ni bilo mogoče počistiti: ${error.message || error}`);
    }
  }
  // A transient Gmail/Google outage must not make a late time-entry report
  // disappear.  The monitor retries the durable queue independently of user
  // traffic, while avoiding parallel deliveries.
  scheduleLateTimeEntryReportDelivery();
  scheduleArchiveRetentionCleanup().catch((error) => console.error(`Čiščenje arhiva ni uspelo: ${error.message || error}`));
}

function startOperationalMonitor() {
  if (monitorTimer) return;
  runOperationalMonitor().catch((error) => console.error(`Nadzor strežnika ni uspel: ${error.message || error}`));
  monitorTimer = setInterval(() => runOperationalMonitor().catch((error) => console.error(`Nadzor strežnika ni uspel: ${error.message || error}`)), MONITOR_INTERVAL_MS);
  monitorTimer.unref?.();
}
async function handleApi(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  attachApiAuditTrail(req, res, url);

  try {
    if (undoSystemLock && url.pathname !== "/api/health" && !url.pathname.startsWith("/api/undo-journal")) {
      sendJson(res, 423, {
        code: "undo_in_progress",
        error: "Sistem varno razveljavlja spremembo. Počakaj trenutek in poskusi znova."
      });
      return;
    }
    if (url.pathname === "/api/auth/options" && req.method === "GET") {
      sendJson(res, 200, {
        google: googleReady(),
        password: lanPasswordLoginEnabled(req),
        test: LOCAL_TEST_MODE && localTestLoginEnabled(req),
        support: lanSupportLoginEnabled(req) && url.searchParams.get("support") === "1"
      });
      return;
    }
    if (url.pathname === "/api/auth/lan-login" && req.method === "POST") {
      if (!lanPasswordLoginEnabled(req)) { sendJson(res, 404, { error: "Ni na voljo." }); return; }
      if (!lanAuth.sameOriginLogin(req)) { sendJson(res, 403, { error: "Prijava mora potekati na strani INDUS URE." }); return; }
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase().slice(0, 254);
      const address = lanAuth.lanAddress(req, TEST_LOCAL_NETWORK);
      if (!lanPasswordAttempts.allowed(address, email)) {
        sendJson(res, 429, { error: "Preveč neuspelih poskusov. Počakaj deset minut." }); return;
      }
      const db = await readRequestDb(req);
      const user = userByEmail(db, email);
      if (!await lanAuth.verify(body.password, user?.lanPasswordHash)) {
        lanPasswordAttempts.fail(address, email);
        sendJson(res, 401, { error: "E-poštni naslov ali geslo INDUS ni pravilno." }); return;
      }
      lanPasswordAttempts.clear(address, email);
      const token = createSession(db, user.id);
      db.sessions[sessionTokenHash(token)].authMethod = "lan-password";
      recordAuditLog(db, { actor: user, action: "auth.lan.login", targetType: "session", context: { provider: "lan-password" } });
      await writeDbAsync(db);
      setSessionCookie(req, res, token);
      sendJson(res, 200, { ok: true, user: publicUser(user), csrfToken: db.sessions[sessionTokenHash(token)].csrfToken });
      return;
    }
    if (url.pathname === "/api/test-mode" && req.method === "GET") {
      const supportLogin = lanSupportLoginEnabled(req);
      sendJson(res, 200, {
        enabled: LOCAL_TEST_MODE || supportLogin,
        localNetwork: (LOCAL_TEST_MODE || supportLogin) ? "192.168.50.0/24" : "",
        ...(supportLogin ? { supportLogin: true } : {})
      });
      return;
    }

    if (url.pathname === "/api/test-login" && req.method === "POST") {
      // Separate test/support credentials; never used by the ordinary LAN form.
      if (!localTestLoginEnabled(req)) {
        sendJson(res, 404, { error: "Ni na voljo." });
        return;
      }
      if (!localTestLoginRateAllowed(req)) {
        sendJson(res, 429, { error: "Preveč neuspelih poskusov. Počakaj deset minut." });
        return;
      }
      const body = await readBody(req);
      const userId = String(body.userId || "").trim();
      if (!Object.hasOwn(defaultUsers, userId) || !validLocalLoginPassword(req, body.password)) {
        recordLocalTestLoginFailure(req);
        sendJson(res, 401, { error: "Testno uporabniško ime ali geslo ni pravilno." });
        return;
      }
      const db = await readRequestDb(req);
      const user = db.users?.[userId];
      if (!user || user.active === false) {
        sendJson(res, 403, { error: "Testni uporabnik ni na voljo." });
        return;
      }
      clearLocalTestLoginFailures(req);
      const sessionToken = createSession(db, user.id);
      db.sessions[sessionTokenHash(sessionToken)].authMethod = LOCAL_TEST_MODE ? "test" : "lan-support";
      await writeDbAsync(db);
      setSessionCookie(req, res, sessionToken);
      sendJson(res, 200, { ok: true, user: publicUser(user), csrfToken: db.sessions[sessionTokenHash(sessionToken)]?.csrfToken || "" });
      return;
    }
    const chunk = url.pathname.match(/^\/api\/uploads\/(image|video|pdf)\/([a-fA-F0-9-]{36})$/);
    if (chunk) {
      const user = await requireUser(req, res);
      if (!user) return;
      req.indusUploadResponse = res;
      const result = await resumableUpload(req, { userId: user.id, kind: chunk[1], transferId: chunk[2] });
      if (!res.headersSent) sendJson(res, result.status, result.body);
      return;
    }
    if (await handleAttachmentDownload(req, res, url)) return;
    if (url.pathname === "/api/health" && req.method === "GET") {
      if (DATABASE_URL) await getPgPool().query("select 1");
      sendJson(res, 200, { ok: true });
      return;
    }

    if (url.pathname === '/api/server-status' && req.method === 'GET') {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== 'boss') {
        sendJson(res, 403, { error: 'Status stre\u017enika vidi samo \u0161ef.' });
        return;
      }
      sendJson(res, 200, { status: await serverRuntimeStatus() });
      return;
    }

    if (url.pathname === "/api/backup/status" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Status varnostnih kopij vidi samo šef." });
        return;
      }
      sendJson(res, 200, { backups: await backupStatus() });
      return;
    }

    if (url.pathname === "/api/backup/export" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Varnostno kopijo lahko izvozi samo šef." });
        return;
      }
      const exportBackup = async () => sendBrowserBackup(res, await readDbAsync());
      if (DATABASE_URL) await getPgStore().withMediaLease(exportBackup);
      else await exportBackup();
      return;
    }

    if (url.pathname === "/api/backup/restore" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Obnovo lahko izvede samo šef." });
        return;
      }
      if (String(req.headers["x-indus-restore-confirm"] || "") !== "OBNOVI") {
        sendJson(res, 400, { error: "Za obnovo je potrebna izrecna potrditev OBNOVI." });
        return;
      }
      const type = String(req.headers["content-type"] || "").toLowerCase();
      if (!type.includes("application/zip")) {
        sendJson(res, 415, { error: "Izberi ZIP varnostno kopijo INDUS URE." });
        return;
      }
      const current = await readDbAsync();
      const upload = await receiveBrowserRestoreZip(req);
      const restore = () => restoreBrowserBackup(upload, current);
      const result = DATABASE_URL ? await getPgStore().withMediaLease(restore) : await restore();
      clearSessionCookie(req, res);
      sendJson(res, 200, { ok: true, ...result, requiresLogin: true });
      return;
    }

    if (url.pathname === "/api/audit-log.csv" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Revizijski dnevnik vidi samo šef." });
        return;
      }
      const scope = url.searchParams.get("scope") === "all" ? "all" : "recent";
      const limit = scope === "all" ? AUDIT_LOG_MAX_EVENTS : 500;
      const events = DATABASE_URL
        ? await persistedAuditLogForUser(user, limit)
        : visibleAuditLogForUser(await readDbAsync(), user).slice(0, limit);
      const filename = scope === "all" ? "indus-ure-dnevnik-celoten.csv" : "indus-ure-dnevnik-zadnjih-500.csv";
      const csv = auditLogCsv(events);
      res.writeHead(200, securityHeaders({
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": attachmentContentDisposition(filename),
        "Cache-Control": "no-store"
      }));
      res.end(csv);
      return;
    }

    if (url.pathname === "/api/audit-log" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Revizijski dnevnik vidi samo šef." });
        return;
      }
      const maxEvents = 500;
      const availableEvents = DATABASE_URL
        ? await persistedAuditLogForUser(user, maxEvents + 1)
        : visibleAuditLogForUser(await readDbAsync(), user);
      sendJson(res, 200, {
        events: availableEvents.slice(0, maxEvents),
        retentionDays: AUDIT_LOG_RETENTION_DAYS,
        maxEvents,
        truncated: availableEvents.length > maxEvents
      });
      return;
    }
    if (url.pathname === "/api/notifications" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Opozorila vidi samo šef." });
        return;
      }
      sendJson(res, 200, { notifications: await listOperationalNotifications() });
      return;
    }

    if (await handleUndoJournal(req, res, url)) return;
    if (await handleAbsences(req, res, url)) return;
    if (await handleTaskGroups(req, res, url)) return;
    const notificationReadMatch = url.pathname.match(/^\/api\/notifications\/([^/]+)\/read$/);
    if (notificationReadMatch && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Opozorila lahko potrdi samo šef." });
        return;
      }
      await markOperationalNotificationRead(decodeURIComponent(notificationReadMatch[1]));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (await calendarHttp.handle(req, res, url)) return;
    if (url.pathname === "/api/google/status" || url.pathname === "/api/google/auth-url" || url.pathname === "/api/google/sync") {
      sendJson(res, 410, { error: "Google Calendar sinhronizacija je bila odstranjena. ICS koledar ostaja samo za branje." });
      return;
    }
    if (url.pathname === "/api/google/drive-status" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      const status = await googleDriveConnectionStatus(req, db);
      sendJson(res, 200, {
        ...status,
        owner: String(user.email || "").toLowerCase() === GOOGLE_DRIVE_OWNER_EMAIL
      });
      return;
    }

    if (url.pathname === "/api/auth/google-url" && req.method === "GET") {
      if (!googleReady()) {
        sendJson(res, 400, { error: "Google prijava se ni nastavljena na strežniku." });
        return;
      }
      cleanupPendingGoogleStates();
      const state = `login:${crypto.randomBytes(24).toString("hex")}`;
      pendingGoogleLogins.set(state, {
        startedAt: Date.now(),
        returnTo: safeAppReturnTo(url.searchParams.get("return_to"))
      });
      const auth = googleClient(req);
      const automatic = url.searchParams.get("automatic") === "1";
      const requestedLoginHint = String(url.searchParams.get("login_hint") || "").trim().toLowerCase();
      const loginHint = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requestedLoginHint) ? requestedLoginHint.slice(0, 254) : "";
      const authOptions = {
        access_type: "online",
        state,
        scope: ["openid", "email", "profile"],
        include_granted_scopes: true
      };
      if (!automatic) authOptions.prompt = "select_account";
      if (loginHint) authOptions.login_hint = loginHint;
      const authUrl = auth.generateAuthUrl(authOptions);
      sendJson(res, 200, { url: authUrl });
      return;
    }

    if (url.pathname === "/api/google/drive-auth-url" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (String(user.email || "").toLowerCase() !== GOOGLE_DRIVE_OWNER_EMAIL) {
        sendJson(res, 403, { error: "Google Dokumente lahko poveže samo Bojanov račun." });
        return;
      }
      if (!googleDriveTasksReady()) {
        sendJson(res, 400, { error: "Google Dokumenti niso nastavljeni: manjka mapa ali Bojanov e-naslov v okolju strežnika." });
        return;
      }
      cleanupPendingGoogleStates();
      const state = `drive:${crypto.randomBytes(24).toString("hex")}`;
      pendingGoogleConnections.set(state, { userId: user.id, kind: "drive", startedAt: Date.now() });
      const auth = googleClient(req);
      const authUrl = auth.generateAuthUrl({
        access_type: "offline",
        state,
        scope: [GOOGLE_DRIVE_FILE_SCOPE, GOOGLE_GMAIL_COMPOSE_SCOPE],

        include_granted_scopes: true,
        prompt: "consent",
        login_hint: GOOGLE_DRIVE_OWNER_EMAIL
      });
      sendJson(res, 200, { url: authUrl });
      return;
    }

    if (url.pathname === "/api/google/callback" && req.method === "GET") {
      if (!googleReady()) {
        sendText(res, 400, "Google OAuth ni nastavljen.", "text/plain");
        return;
      }
      const token = url.searchParams.get("state") || "";
      const code = url.searchParams.get("code") || "";
      const oauthError = url.searchParams.get("error") || "";
      if (oauthError) {
        sendText(res, 400, "Google prijava oziroma povezava je bila preklicana.", "text/plain");
        return;
      }
      if (!code) {
        sendText(res, 400, "Google ni vrnil avtorizacijske kode.", "text/plain");
        return;
      }
      if (token.startsWith("login:")) {
        const pendingLogin = pendingGoogleLogins.get(token);
        pendingGoogleLogins.delete(token);
        const startedAt = typeof pendingLogin === "number" ? pendingLogin : Number(pendingLogin?.startedAt || 0);
        if (!startedAt || Date.now() - startedAt > 10 * 60 * 1000) {
          // Mobile browsers can restore or replay a consumed OAuth callback
          // from their navigation history.  Do not strand an already signed-in
          // user on a plain 401 page; a fresh app load will retain a valid
          // session cookie and otherwise show the normal login screen.
          const destination = new URL("/", absoluteBaseUrl(req));
          destination.searchParams.set("login", "expired");
          res.writeHead(303, securityHeaders({ Location: destination.toString(), "Cache-Control": "no-store" }));
          res.end();
          return;
        }
        const auth = googleClient(req);
        const result = await auth.getToken(code);
        auth.setCredentials(result.tokens);
        const { google } = require("googleapis");
        const oauth2 = google.oauth2({ version: "v2", auth });
        const profile = await oauth2.userinfo.get();
        const email = String(profile.data.email || "").toLowerCase();
        const db = await readRequestDb(req);
        const user = userByEmail(db, email);
        if (!user) {
          await recordDeniedGoogleLogin(email, req);
          sendText(res, 403, "Dostop je zavrnjen.", "text/plain");
          return;
        }
        const sessionToken = createSession(db, user.id);
        if (profile.data.verified_email === true && email) {
          const session = db.sessions[sessionTokenHash(sessionToken)];
          session.authMethod = "google";
          session.googleLoginEmail = email;
        }
        await writeDbAsync(db);
        scheduleAuditLog({
          actor: user,
          action: "auth.google.login",
          targetType: "session",
          severity: "info",
          context: { provider: "google", source: auditRequestSource(req) }
        });
        setSessionCookie(req, res, sessionToken);
        const destination = new URL(safeAppReturnTo(pendingLogin?.returnTo), absoluteBaseUrl(req));
        destination.searchParams.set("login", "ok");
        res.writeHead(303, securityHeaders({ Location: destination.toString(), "Cache-Control": "no-store" }));
        res.end();
        return;
      }
      const pending = pendingGoogleConnections.get(token);
      pendingGoogleConnections.delete(token);
      if (!pending || Date.now() - pending.startedAt > 10 * 60 * 1000) {
        sendText(res, 401, "Prijava je potekla. Zapri to okno, prijavi se v INDUS URE in poskusi znova.", "text/plain");
        return;
      }
      const auth = googleClient(req);
      const result = await auth.getToken(code);
      const db = await readRequestDb(req);
      const user = db.users[pending.userId];
      if (!user) {
        sendText(res, 401, "Uporabnik ne obstaja več.", "text/plain");
        return;
      }
      user.google = user.google || {};
      if (pending.kind !== "drive") {
        sendText(res, 400, "Ta Google povezava ni več podprta.", "text/plain");
        return;
      }

      const refreshToken = result.tokens.refresh_token || user.google.tokens?.refresh_token || "";
      if (!refreshToken) {
        sendText(res, 400, "Google ni vrnil trajnega dovoljenja. V Google računu odstrani dostop INDUS URE in poskusi znova.", "text/plain");
        return;
      }
      user.google = {
        tokens: { ...result.tokens, refresh_token: refreshToken },
        connectedAt: new Date().toISOString(),
        driveScopeVersion: GOOGLE_DRIVE_SCOPE_VERSION
      };
      await writeDbAsync(db);
      scheduleAuditLog({
        actor: user,
        action: "auth.google_workspace.connected",
        targetType: "google_workspace",
        severity: "security",
        context: { provider: "google", scopes: "drive_file,gmail_compose", source: auditRequestSource(req) }
      });
      sendText(res, 200, "Google Dokumenti, preglednice, Gmail osnutki in backup so povezani. Lahko zapreš to okno in se vrneš v INDUS URE.", "text/plain");
      return;
    }

    if (url.pathname === "/api/calendar-url" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      const baseUrl = absoluteBaseUrl(req);
      const workerUrl = `${baseUrl}/calendar.ics?token=${encodeURIComponent(db.calendarFeeds[user.id])}`;
      sendJson(res, 200, {
        url: workerUrl,
        workerUrl,
        combinedUrl: user.role === "boss" ? `${baseUrl}/calendar.ics?token=${encodeURIComponent(db.calendarFeeds.bossCombined)}` : ""
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/login") {
      sendJson(res, 410, { error: "Prijava z geslom je izklopljena. Uporabi Google prijavo." });
      return;
    }

    if (url.pathname === "/api/logout" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      if (revokeSession(db, sessionTokenFromRequest(req))) await writeDbAsync(db);
      clearSessionCookie(req, res);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (url.pathname === "/api/me") {
      // This is the first authenticated request on every page load. In
      // PostgreSQL keep it narrow so an e-mail todo link can open immediately.
      const user = await requireUserForLightweightSession(req, res);
      if (!user) return;
      sendJson(res, 200, {
        user: publicUser(user),
        googleSignedIn: googleSignedIn(req.indusSession, user),
        csrfToken: req.indusSession?.csrfToken || "",
        sessionExpiresAt: req.indusSession?.expiresAt || 0,
        syncRevision: Number(req.indusDb?.syncRevision || 0)
      });
      return;
    }

    // The initial application snapshot deliberately avoids financial history
    // and unrelated attachment rows. A normal background bootstrap restores
    // the complete state immediately after the task board is usable.
    if (url.pathname === "/api/bootstrap" && req.method === "GET") {
      const user = await requireUserForLightweightSession(req, res);
      if (!user) return;
      const initialOnly = url.searchParams.get("initial") === "1";
      const db = DATABASE_URL && initialOnly
        ? await getPgStore().initialBootstrapSeed(user)
        : DATABASE_URL ? normalizeDb(await getPgStore().load({ forDisplayOnly: true })).db : await readDbAsync();
      req.indusDb = db;
      const activeUsers = Object.values(db.users || {}).filter((worker) => worker.active !== false);
      const workers = activeUsers
        .filter((worker) => user.role === "boss" || worker.id === user.id)
        .map((worker) => ({
          id: worker.id,
          name: worker.name,
          role: worker.role,
          hourlyRate: defaultHourlyRateForUser(db, worker.id),
          exportTitle: String(worker.billing?.exportTitle || ""),
          commuteKmOneWay: commuteKmOneWayForUser(db, worker.id),
          commuteKmRate: workerCommuteKmRateForUser(db, worker.id),
          workerOwnVehicleKmRate: workerKmRateForUser(db, worker.id)
        }));
      const snapshot = {
        user: publicUser(user),
        googleSignedIn: googleSignedIn(req.indusSession, user),
        csrfToken: req.indusSession?.csrfToken || "",
        sessionExpiresAt: req.indusSession?.expiresAt || 0,
        syncRevision: Number(db.syncRevision || 0),
        users: activeUsers.map(publicDirectoryUser),
        todos: visibleTodosForUser(db, user),
        absences: absences.visible(db, user),
        taskGroups: taskGroups.visible(db, user),
        clients: db.clients || [],
        settings: publicAppSettings(db),
        workers
      };
      // The default screen only needs tasks, clients and workers. Financial
      // collections are hydrated immediately afterwards, without keeping the
      // first usable list behind their JSON serialization and download.
      if (!initialOnly) {
        snapshot.entries = visibleEntriesForUser(db, user);
        snapshot.debts = visibleDebtsForUser(db, user);
        snapshot.advances = visibleAdvancesForUser(db, user);
        snapshot.purchases = visiblePersonalPurchasesForUser(db, user);
        snapshot.billingLocks = db.billingLocks || [];
        snapshot.payrolls = payrollForUser(db, user);
        snapshot.clientBills = user.role === "boss" ? (db.clientBills || []) : [];
      }
      sendJson(res, 200, snapshot);
      return;
    }

    // Home-screen quick actions deliberately bypass the complete bootstrap.
    // A new task, time entry or material delivery needs a client lookup and
    // a small public directory, not the whole calendar history.
    if (url.pathname === "/api/quick-create" && req.method === "GET") {
      const user = await requireUserForLightweightSession(req, res);
      if (!user) return;
      const mode = String(url.searchParams.get("mode") || "");
      if (!["task", "hours", "material"].includes(mode)) {
        sendJson(res, 400, { error: "Neveljavna hitra bližnjica." });
        return;
      }
      const quick = DATABASE_URL
        ? await getPgStore().quickCreateSeed(user)
        : quickCreateBootstrapFromDb(await readDbAsync(), user);
      sendJson(res, 200, {
        user: publicUser(user),
        googleSignedIn: googleSignedIn(req.indusSession, user),
        csrfToken: req.indusSession?.csrfToken || "",
        sessionExpiresAt: req.indusSession?.expiresAt || 0,
        syncRevision: Number(req.indusDb?.syncRevision || 0),
        ...quick
      });
      return;
    }

    if (url.pathname === "/api/sync-state" && req.method === "GET") {
      const user = await requireUserForSyncState(req, res);
      if (!user) return;
      const revision = Number(req.indusDb?.syncRevision || 0);
      const etag = `"indus-${revision}"`;
      if (String(req.headers["if-none-match"] || "") === etag) {
        res.writeHead(304, securityHeaders({ ETag: etag, "Cache-Control": "no-store" }));
        res.end();
        return;
      }
      sendJson(res, 200, { revision, serverTime: new Date().toISOString(), userId: user.id, etag });
      return;
    }

    if (url.pathname === "/api/users" && req.method === "GET") {
      const user = await requireUserForLightweightSession(req, res);
      if (!user) return;
      const users = DATABASE_URL
        ? await getPgStore().publicUserDirectory()
        : Object.values((req.indusDb || await readDbAsync()).users || {}).filter((entry) => entry.active !== false).map(publicDirectoryUser);
      sendJson(res, 200, { users });
      return;
    }

    if (url.pathname === "/api/workers" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Delavce lahko upravlja samo šef." });
        return;
      }
      const db = await readRequestDb(req);
      const workers = Object.values(db.users || {})
        .map((worker) => publicWorkerManagementUser(db, worker))
        .sort((left, right) => Number(right.active) - Number(left.active)
          || String(left.name || left.id).localeCompare(String(right.name || right.id), "sl"));
      sendJson(res, 200, { workers });
      return;
    }

    if (url.pathname === "/api/workers" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Delavce lahko upravlja samo šef." });
        return;
      }
      const body = await readBody(req);
      const name = String(body.name || "").trim().replace(/\s+/g, " ").slice(0, 120);
      const email = String(body.email || "").trim().toLowerCase();
      if (!name) {
        sendJson(res, 400, { error: "Vpiši ime delavca." });
        return;
      }
      if (email && !validEmailAddress(email)) {
        sendJson(res, 400, { error: "Google e-pošta ni pravilna." });
        return;
      }
      const db = await readRequestDb(req);
      if (email && Object.values(db.users || {}).some((worker) => String(worker.email || "").toLowerCase() === email)) {
        sendJson(res, 409, { error: "Ta Google e-pošta je že dodeljena drugemu delavcu." });
        return;
      }
      const id = crypto.randomUUID();
      db.users[id] = {
        id,
        name,
        email,
        role: "worker",
        avatar: "",
        active: true,
        employmentType: "contractor",
        timeEntryForIds: [id],
        billing: {}
      };
      db.users[id].dailyReport = workerDailyReportSettings(db, db.users[id]);
      recordAuditLog(db, {
        actor: user,
        action: "dodan delavec",
        targetType: "worker",
        targetId: id,
        context: { userId: id, name, hasGoogleLogin: Boolean(email), employmentType: "contractor" }
      });
      await writeDbAsync(db);
      sendJson(res, 201, {
        worker: publicWorkerManagementUser(db, db.users[id]),
        workers: Object.values(db.users).map((worker) => publicWorkerManagementUser(db, worker))
      });
      return;
    }

    const lanPasswordMatch = /^\/api\/workers\/([^/]+)\/lan-password$/.exec(url.pathname);
    if (lanPasswordMatch && req.method === "PUT") {
      const actor = await requireUser(req, res);
      if (!actor) return;
      if (actor.role !== "boss") { sendJson(res, 403, { error: "LAN-gesla lahko nastavlja samo šef." }); return; }
      const body = await readBody(req);
      const db = await readRequestDb(req);
      const worker = db.users?.[decodeURIComponent(lanPasswordMatch[1])];
      if (!worker) { sendJson(res, 404, { error: "Delavec ne obstaja." }); return; }
      if (body.disable !== true && (!validEmailAddress(worker.email) || worker.active === false)) {
        sendJson(res, 400, { error: "Najprej shrani veljaven Google e-poštni naslov in aktiviraj delavca." }); return;
      }
      const error = body.disable === true ? "" : lanAuth.passwordError(body.password);
      if (error) { sendJson(res, 400, { error }); return; }
      worker.lanPasswordHash = body.disable === true ? "" : await lanAuth.hash(body.password);
      for (const [id, session] of Object.entries(db.sessions || {})) {
        if (session.userId === worker.id && session.authMethod === "lan-password") delete db.sessions[id];
      }
      recordAuditLog(db, { actor, action: body.disable === true ? "auth.lan.disabled" : "auth.lan.reset", targetType: "worker", targetId: worker.id });
      await writeDbAsync(db);
      sendJson(res, 200, { ok: true, worker: publicWorkerManagementUser(db, worker) });
      return;
    }
    const workerMatch = url.pathname === "/api/workers/billing" ? null : /^\/api\/workers\/([^/]+)$/.exec(url.pathname);
    const bulkWorkers = url.pathname === "/api/workers" && req.method === "PUT";
    if ((workerMatch && req.method === "PUT") || bulkWorkers) {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") { sendJson(res, 403, { error: "Delavce lahko upravlja samo šef." }); return; }
      const input = await readBody(req);
      const db = await readRequestDb(req);
      const edits = bulkWorkers ? input.workers : [{ id: cleanUserId(decodeURIComponent(workerMatch[1])), changes: input }];
      if (!Array.isArray(edits) || !edits.length || edits.length > Object.keys(db.users).length
          || edits.some(e => !e || typeof e.id !== "string" || !Object.hasOwn(db.users, e.id) || !e.changes || typeof e.changes !== "object")
          || new Set(edits.map(e => e.id)).size !== edits.length) {
        sendJson(res, bulkWorkers ? 400 : 404, { error: "Neveljaven seznam delavcev." }); return;
      }
      if (bulkWorkers && edits.some(e => stableJsonForHash(e.base) !== stableJsonForHash(publicWorkerManagementUser(db, db.users[e.id])))) {
        sendJson(res, 409, { error: "Nastavitve so se med urejanjem spremenile. Znova odpri delavce." }); return;
      }
      // All validations and audit events use this request's private snapshot.
      // Commit once only after every edited worker has passed validation.
      try {
        for (const { id, changes } of edits.slice().sort((a,b) => Number(a.changes.active === false) - Number(b.changes.active === false))) {
          applyWorkerProfileEdit(db, user, id, changes);
        }
      } catch (error) {
        if (!error.status) throw error;
        sendJson(res, error.status, { error: error.message }); return;
      }
      await writeDbAsync(db);
      sendJson(res, 200, {
        ...(!bulkWorkers ? { worker: publicWorkerManagementUser(db, db.users[edits[0].id]) } : {}),
        workers: Object.values(db.users).map(candidate => publicWorkerManagementUser(db, candidate))
      });
      return;
    }

    if (workerMatch && req.method === "DELETE") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Delavce lahko upravlja samo šef." });
        return;
      }
      const id = cleanUserId(decodeURIComponent(workerMatch[1]));
      await readBody(req);
      const db = await readRequestDb(req);
      const worker = db.users?.[id];
      if (!worker) {
        sendJson(res, 404, { error: "Delavec ne obstaja." });
        return;
      }
      if (worker.role === "boss") {
        sendJson(res, 400, { error: "Šefa ni mogoče odstraniti med delavci." });
        return;
      }
      const hasHistory = workerHasBusinessData(db, id);
      if (hasHistory) {
        worker.active = false;
        worker.timeEntryForIds = [];
        for (const candidate of Object.values(db.users || {})) {
          if (Array.isArray(candidate?.timeEntryForIds)) candidate.timeEntryForIds = candidate.timeEntryForIds.filter((targetId) => targetId !== id);
        }
      } else {
        delete db.users[id];
      }
      for (const [tokenHash, session] of Object.entries(db.sessions || {})) {
        if (session?.userId === id) delete db.sessions[tokenHash];
      }
      recordAuditLog(db, {
        actor: user,
        action: hasHistory ? "deaktiviran delavec" : "odstranjen delavec",
        targetType: "worker",
        targetId: id,
        context: { userId: id, name: worker.name || id, preservedHistory: hasHistory }
      });
      await writeDbAsync(db);
      sendJson(res, 200, {
        action: hasHistory ? "deactivated" : "deleted",
        workers: Object.values(db.users || {}).map((candidate) => publicWorkerManagementUser(db, candidate))
      });
      return;
    }

    if (await handleWorkerReports(req, res, url)) return;

    if (await handlePayrollList(req, res, url)) return;

    if (await handleReportDownloads(req, res, url)) return;
    if (await handleSettlements(req, res, url)) return;
    if (url.pathname === "/api/workers/billing" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      const activeUsers = Object.values(db.users || {}).filter((worker) => worker.active !== false);
      const workers = activeUsers
        .filter((worker) => user.role === "boss" || worker.id === user.id)
        .map((worker) => ({
        id: worker.id,
        name: worker.name,
        role: worker.role,
        hourlyRate: defaultHourlyRateForUser(db, worker.id),
        exportTitle: String(worker.billing?.exportTitle || ""),
        commuteKmOneWay: commuteKmOneWayForUser(db, worker.id),
        commuteKmRate: workerCommuteKmRateForUser(db, worker.id),
        workerOwnVehicleKmRate: workerKmRateForUser(db, worker.id)
      }));
      sendJson(res, 200, { workers });
      return;
    }

    if (url.pathname === "/api/workers/billing" && req.method === "PUT") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Samo šef lahko spreminja urne postavke delavcev." });
        return;
      }
      const body = await readBody(req);
      const db = await readRequestDb(req);
      const workerId = cleanUserId(body.userId);
      const billing = normalizeWorkerBillingInput(db, workerId, body);
      if (!db.users?.[workerId] || !billing) {
        sendJson(res, 400, { error: "Delavec ali urna postavka ni pravilna." });
        return;
      }
      db.users[workerId].billing = billing;
      await writeDbAsync(db);
      const workers = Object.values(db.users).map((worker) => ({
        id: worker.id,
        name: worker.name,
        role: worker.role,
        hourlyRate: defaultHourlyRateForUser(db, worker.id),
        exportTitle: String(worker.billing?.exportTitle || ""),
        commuteKmOneWay: commuteKmOneWayForUser(db, worker.id),
        commuteKmRate: workerCommuteKmRateForUser(db, worker.id),
        workerOwnVehicleKmRate: workerKmRateForUser(db, worker.id)
      }));
      sendJson(res, 200, { workers });
      return;
    }

    if (url.pathname === "/api/profile" && req.method === "PUT") {
      const user = await requireUser(req, res);
      if (!user) return;
      const body = await readBody(req);
      const db = await readRequestDb(req);
      const current = db.users[user.id];
      const name = String(body.name || "").trim().slice(0, 120);
      const avatar = String(body.avatar || "");
      if (name.length < 2) {
        sendJson(res, 400, { error: "Ime mora imeti vsaj 2 znaka." });
        return;
      }
      if (avatar && !validImageDataUrl(avatar, 1_500_000)) {
        sendJson(res, 400, { error: "Slika mora biti slikovna datoteka." });
        return;
      }
      current.name = name;
      current.avatar = avatar;
      await writeDbAsync(db);
      sendJson(res, 200, { user: publicUser(current) });
      return;
    }

    if (url.pathname === "/api/password" && req.method === "PUT") {
      sendJson(res, 410, { error: "Gesla se ne spreminja v aplikaciji. Prijava je vezana na Google račun." });
      return;
    }

    if (url.pathname === "/api/entries" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      sendJson(res, 200, { entries: visibleEntriesForUser(db, user) });
      return;
    }

    if (url.pathname === "/api/todos" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = DATABASE_URL ? normalizeDb(await getPgStore().load({ forDisplayOnly: true })).db : await readRequestDb(req);
      sendJson(res, 200, { todos: visibleTodosForUser(db, user) });
      return;
    }

    const projectHoursMatch = url.pathname.match(/^\/api\/todos\/([^/]+)\/project-hours$/);
    if (projectHoursMatch && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      const source = db.todos.find(item => item.id === projectHoursMatch[1] && !isTrashedTodo(item));
      if (!source || !canManageTodo(user, source)) {
        sendJson(res, 404, { error: "Izvorno opravilo ni na voljo." });
        return;
      }
      const date = url.searchParams.get("date") || "";
      const workerId = cleanUserId(url.searchParams.get("workerId"));
      if (!isDateKey(date) || !workerId) {
        sendJson(res, 400, { error: "Izberi datum in delavca." });
        return;
      }
      if (!canRecordHoursFor(db, user, workerId)) {
        sendJson(res, 403, { error: "Za tega delavca ne moreš vpisovati ur." });
        return;
      }
      // The source link names an assignment, but all assignments of the same
      // planning event represent one source. Include settled/archived hours;
      // only entries in the trash cease to count as existing work.
      const sourceIds = new Set(todoAssignmentItems(db, source).map(item => item.id));
      const entries = db.todos.filter(item => item.status === "execution"
        && !isTrashedTodo(item) && item.date === date && item.syncUser === workerId
        && sourceIds.has(item.sourceProjectTodoId))
        .map(item => ({ id: item.id, start: item.start || "", end: item.end || "" }))
        .sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
      sendJson(res, 200, { entries, workerName: db.users[workerId].name || workerId });
      return;
    }

    if (url.pathname === "/api/todos/trash" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      sendJson(res, 200, { todos: visibleTrashedTodosForUser(db, user), retentionDays: DELETED_TODO_RETENTION_DAYS });
      return;
    }
    if (url.pathname === "/api/todos/calendar-order" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const body = await readBody(req), db = await readRequestDb(req);
      const result = Object.hasOwn(body, "date") ? applyMonthPlacement(db, user, body)
        : require("./calendar-order").reorder(db, user, body, todo => todoAssignmentEditLockConflict(db, todo, user));
      if (result.error) { sendJson(res, result.status || 400, { error: result.error }); return; }
      await writeDbAsync(db);
      sendJson(res, 200, { todos: visibleTodosForUser(db, user), taskGroups: taskGroups.visible(db, user) });
      return;
    }
    if (url.pathname === "/api/todos/reorder" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const body = await readBody(req);
      if (!String(body.sourceId || "").trim()) {
        sendJson(res, 409, { error: "Ročni vrstni red se je posodobil. Osveži stran in ponovi premik." });
        return;
      }
      const db = await readRequestDb(req);
      let destination = null;
      const previousTaskGroups = db.taskGroups;
      if (Object.hasOwn(body, "newGroupTitle")) {
        if (typeof body.newGroupTitle !== "string" || Object.hasOwn(body, "targetGroupId") || body.targetId) {
          sendJson(res, 400, { error: "Za novo skupino vpiši ime brez drugega cilja." });
          return;
        }
        try {
          const fields = { ...taskGroups.clean({ title: body.newGroupTitle }), ownerId: newTaskGroupOwner(db, user, body.newGroupOwnerId) };
          destination = taskGroupRecord(db, user, fields, sharedManualOrderBefore);
        } catch (error) { sendJson(res, error.status || 400, { error: error.message }); return; }
        db.taskGroups = [...(previousTaskGroups || []), destination];
      }
      const result = applySharedManualTodoOrder(db, user, destination ? { ...body, targetGroupId: destination.id } : body);
      if (result.error) {
        if (destination) db.taskGroups = previousTaskGroups;
        sendJson(res, result.status || 400, { error: result.error, ...(result.lock ? { lock: result.lock } : {}) });
        return;
      }
      if (destination) recordAuditLog(db, { actor: user, action: "ustvarjena skupina", targetType: "task-group", targetId: destination.id });
      await writeDbAsync(db);
      sendJson(res, 200, { todos: visibleTodosForUser(db, user), taskGroups: taskGroups.visible(db, user),
        ...(destination ? { createdGroupId: destination.id } : {}) });
      return;
    }

    if (url.pathname === "/api/todos/bulk-client" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Stranko pri obračunskih vpisih lahko paketno spremeni samo šef." });
        return;
      }
      const body = await readBody(req);
      const eventIds = [...new Set((Array.isArray(body.eventIds) ? body.eventIds : [])
        .map((id) => String(id || "").trim()).filter(Boolean))];
      if (!eventIds.length || eventIds.length > 2_000) {
        sendJson(res, 400, { error: "Označi od 1 do 2000 še neobračunanih vpisov." });
        return;
      }
      const db = await readRequestDb(req);
      let client = clientForBilling(db, body);
      const requestedClientName = String(body.clientName || "").trim();
      if (!client && (body.clientId || !requestedClientName || requestedClientName.length > 240)) {
        sendJson(res, 400, { error: "Izberi obstoječo ali vpiši novo adhoc stranko (največ 240 znakov)." });
        return;
      }
      const selected = new Set(eventIds);
      const billed = confirmedClientBillByEvent(db);
      const groups = new Map();
      for (const todo of db.todos || []) {
        const eventId = todoBillingEventId(todo);
        if (!selected.has(eventId) || isTrashedTodo(todo) || !todoRequiresClientBilling(todo)) continue;
        if (!groups.has(eventId)) groups.set(eventId, []);
        groups.get(eventId).push(todo);
      }
      if (groups.size !== selected.size) {
        sendJson(res, 409, { error: "Eden ali več označenih vpisov ni več na voljo. Osveži poročilo in preveri izbor." });
        return;
      }
      const lockedEventId = eventIds.find((eventId) => billed.has(eventId));
      if (lockedEventId) {
        sendJson(res, 409, { error: "Potrjenega obračuna stranki ni mogoče paketno spreminjati. Najprej prekliči pripadajoči obračun." });
        return;
      }
      for (const todos of groups.values()) {
        if (rejectPayrollTodoChange(db, todos, res)) return;
        const lock = todoAssignmentEditLockConflict(db, todos[0], user);
        if (lock) {
          sendJson(res, 409, { error: `Opravilo trenutno ureja ${lock.lockedByName || lock.lockedById}.`, lock });
          return;
        }
      }
      const selectedTodoIds = new Set([...groups.values()].flat().map((todo) => String(todo.id || "")).filter(Boolean));
      if (body.sourceClientId && [...groups.values()].flat().some((todo) => todo.clientId !== body.sourceClientId)) {
        sendJson(res, 409, { error: "Stranka izbranega vpisa se je medtem spremenila. Osveži poročilo." });
        return;
      }
      if (!client) {
        const resolved = attachResolvedClient(db, { client: requestedClientName }, { createAdHoc: true, user });
        client = clientForBilling(db, resolved);
      }
      const now = new Date().toISOString();
      db.todos = (db.todos || []).map((todo) => !selectedTodoIds.has(String(todo.id || "")) ? todo : {
        ...todo,
        clientId: String(client.clientId || ""),
        client: String(client.name || ""),
        clientContactIds: [],
        clientContacts: [],
        updatedAt: now,
        updatedBy: user.id,
        updatedByName: user.name,
        history: [...(todo.history || []), audit(user, `stranka zamenjana na ${client.name}`)]
      });
      pruneUnusedAdHocClients(db);
      await writeDbAsync(db);
      sendJson(res, 200, {
        client: { clientId: String(client.clientId || ""), name: String(client.name || "") },
        affectedEventCount: eventIds.length,
        todos: visibleTodosForUser(db, user)
      });
      return;
    }
    if (url.pathname === "/api/ajpes/search" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      try {
        const results = await searchAjpesPublicRegister(url.searchParams.get("q") || "");
        sendJson(res, 200, { results });
      } catch (error) {
        sendJson(res, Number(error?.status) || 502, { error: error?.publicMessage || "AJPES iskalnik trenutno ni dosegljiv. Poskusi znova." });
      }
      return;
    }

    if (url.pathname === "/api/clients" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      sendJson(res, 200, { clients: db.clients || [] });
      return;
    }

    if (url.pathname === "/api/app-config" && ["GET", "PUT"].includes(req.method)) {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") { sendJson(res, 403, { error: "Tehnične nastavitve so na voljo samo šefu." }); return; }
      if (req.method === "PUT") {
        try {
          const body = await readBody(req);
          await appConfigStore.save(body.config, body.revision);
          applyRuntimeConfig();
          scheduleAuditLog({ actor: user, action: "settings.technical.updated", targetType: "settings", targetLabel: "Tehnične nastavitve", severity: "info" });
        } catch (error) { sendJson(res, error.status || 400, { error: error.message }); return; }
      }
      const oldRevision = appConfigStore.snapshot().revision;
      const snapshot = appConfigStore.reload();
      if (snapshot.revision !== oldRevision) applyRuntimeConfig();
      sendJson(res, 200, { ...snapshot, previous: appConfigStore.previous() });
      return;
    }

    if (url.pathname === "/api/settings" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      sendJson(res, 200, { settings: publicAppSettings(db), billingLocks: db.billingLocks || [] });
      return;
    }

    if (url.pathname === "/api/settings/billing" && req.method === "PUT") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Samo šef lahko spreminja obračunske nastavitve." });
        return;
      }
      const body = await readBody(req);
      const db = await readRequestDb(req);
      db.settings = db.settings || {};
      const previousBilling = db.settings.billing || {};
      const legacyKmRate = nonnegativeNumber(body.kmRate, nonnegativeNumber(previousBilling.kmRate, 0.22, 1_000), 1_000);
      db.settings.billing = {
        ...previousBilling,
        hourlyRate: nonnegativeNumber(body.hourlyRate, nonnegativeNumber(previousBilling.hourlyRate, 15, 10_000), 10_000),
        // Stara enotna tarifa ostane le za pretekle podatke in kilometrino delavca.
        kmRate: legacyKmRate,
        workerOwnVehicleKmRate: nonnegativeNumber(body.workerOwnVehicleKmRate, nonnegativeNumber(previousBilling.workerOwnVehicleKmRate, legacyKmRate, 1_000), 1_000),
        commuteKmPerDay: nonnegativeNumber(body.commuteKmPerDay, nonnegativeNumber(previousBilling.commuteKmPerDay, 28, 1_000_000), 1_000_000),
        mealPaidMinutes: Math.round(nonnegativeNumber(body.mealPaidMinutes, nonnegativeNumber(previousBilling.mealPaidMinutes, 45, 240), 240))
      };
      const previousArchive = db.settings.archive || {};
      db.settings.archive = {
        ...previousArchive,
        retentionMonths: Math.min(120, Math.max(1, Math.round(nonnegativeNumber(body.archiveRetentionMonths, nonnegativeNumber(previousArchive.retentionMonths, 12, 120), 120))))
      };
      await writeDbAsync(db);
      scheduleArchiveRetentionCleanup(true).catch((error) => console.error(`Čiščenje arhiva ni uspelo: ${error.message || error}`));
      sendJson(res, 200, { settings: publicAppSettings(db) });
      return;
    }

    if (url.pathname === "/api/advances" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      sendJson(res, 200, { advances: visibleAdvancesForUser(db, user) });
      return;
    }

    if (url.pathname === "/api/advances" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      let advance = cleanAdvance(await readBody(req));
      if (user.role !== "boss") advance.person = user.id;
      const validation = validateAdvance(advance, db);
      if (validation) {
        sendJson(res, 400, { error: validation });
        return;
      }
      if (advance.projectTodoId) {
        const project = db.todos.find((todo) => todo.id === advance.projectTodoId);
        if (!project || isTrashedTodo(project) || !["execution", "open", "in_progress", "internal"].includes(project.status)) {
          sendJson(res, 400, { error: "Povezano opravilo ni več odprto." });
          return;
        }
      }
      advance = storeTodoAttachments(db, advance, user);
      const now = new Date().toISOString();
      db.debts.push({
        id: crypto.randomUUID(),
        ...advance,
        createdBy: user.id,
        createdByName: user.name,
        createdAt: now,
        updatedBy: user.id,
        updatedByName: user.name,
        updatedAt: now
      });
      await writeDbAsync(db);
      sendJson(res, 201, { advances: visibleAdvancesForUser(db, user) });
      return;
    }
    const advanceMatch = url.pathname.match(/^\/api\/advances\/([^/]+)$/);
    if (advanceMatch && req.method === "PUT") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(advanceMatch[1]);
      const db = await readRequestDb(req);
      const index = db.debts.findIndex((item) => item.id === id && item.type === "advance");
      if (index < 0) { sendJson(res, 404, { error: "Založeni znesek ne obstaja." }); return; }
      const existing = db.debts[index];
      if (!canManageFinancialEntry(user, existing)) { sendJson(res, 403, { error: financialEntryAccessError(user, existing, "založeni znesek") }); return; }
      const usedInConfirmedPayroll = (db.payrolls || []).some((payroll) => ["archiving", "confirmed", "paid"].includes(payroll.status) && (payroll.advanceIds || []).map(String).includes(id));
      if (usedInConfirmedPayroll && user.role !== "boss") { sendJson(res, 409, { error: "Založeni znesek je že del potrjenega obračuna." }); return; }
      let advance = cleanAdvance(await readBody(req));
      if (user.role !== "boss") advance.person = existing.person;
      const validation = validateAdvance(advance, db);
      if (validation) { sendJson(res, 400, { error: validation }); return; }
      if (advance.projectTodoId) {
        const project = db.todos.find((todo) => todo.id === advance.projectTodoId);
        if (!project || isTrashedTodo(project) || !["execution", "open", "in_progress", "internal"].includes(project.status)) { sendJson(res, 400, { error: "Povezano opravilo ni več odprto." }); return; }
      }
      advance = storeTodoAttachments(db, advance, user, { previousPhotos: existing.photos });
      db.debts[index] = { ...existing, ...advance, id, type: "advance", updatedBy: user.id, updatedByName: user.name, updatedAt: new Date().toISOString() };
      pruneUnusedTodoAttachments(db);
      await writeDbAsync(db);
      sendJson(res, 200, { advances: visibleAdvancesForUser(db, user) });
      return;
    }
    if (advanceMatch && req.method === "DELETE") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(advanceMatch[1]);
      const db = await readRequestDb(req);
      const index = db.debts.findIndex((item) => item.id === id && item.type === "advance");
      if (index < 0) {
        sendJson(res, 404, { error: "Založeni znesek ne obstaja." });
        return;
      }
      const advance = db.debts[index];
      if (!canManageFinancialEntry(user, advance)) {
        sendJson(res, 403, { error: financialEntryAccessError(user, advance, "založeni znesek") });
        return;
      }
      const usedInConfirmedPayroll = (db.payrolls || []).some((payroll) => ["archiving", "confirmed", "paid"].includes(payroll.status)
        && (payroll.advanceIds || []).map(String).includes(id));
      if (usedInConfirmedPayroll && user.role !== "boss") {
        sendJson(res, 409, { error: "Založeni znesek je že del potrjenega obračuna. Šef mora obračun najprej ponovno odpreti." });
        return;
      }
      db.debts.splice(index, 1);
      pruneUnusedTodoAttachments(db);
      await writeDbAsync(db);
      sendJson(res, 200, { advances: visibleAdvancesForUser(db, user) });
      return;
    }
    if (url.pathname === "/api/personal-purchases" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      sendJson(res, 200, { purchases: visiblePersonalPurchasesForUser(db, user) });
      return;
    }

    if (url.pathname === "/api/personal-purchases" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      let purchase = cleanPersonalPurchase(await readBody(req));
      if (user.role !== "boss") purchase.person = user.id;
      const validation = validatePersonalPurchase(purchase, db);
      if (validation) {
        sendJson(res, 400, { error: validation });
        return;
      }
      purchase = storeTodoAttachments(db, purchase, user);
      const now = new Date().toISOString();
      db.debts.push({
        id: crypto.randomUUID(),
        ...purchase,
        createdBy: user.id,
        createdByName: user.name,
        createdAt: now,
        updatedBy: user.id,
        updatedByName: user.name,
        updatedAt: now
      });
      await writeDbAsync(db);
      sendJson(res, 201, { purchases: visiblePersonalPurchasesForUser(db, user) });
      return;
    }

    const personalPurchaseMatch = url.pathname.match(/^\/api\/personal-purchases\/([^/]+)$/);
    if (personalPurchaseMatch && req.method === "PUT") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(personalPurchaseMatch[1]);
      const db = await readRequestDb(req);
      const index = db.debts.findIndex((item) => item.id === id && item.type === "personal_purchase");
      if (index < 0) { sendJson(res, 404, { error: "Osebni nakup ne obstaja." }); return; }
      const existing = db.debts[index];
      if (!canManageFinancialEntry(user, existing)) { sendJson(res, 403, { error: financialEntryAccessError(user, existing, "osebni nakup") }); return; }
      const usedInConfirmedPayroll = (db.payrolls || []).some((payroll) => ["archiving", "confirmed", "paid"].includes(payroll.status) && (payroll.personalPurchaseIds || []).map(String).includes(id));
      if (usedInConfirmedPayroll && user.role !== "boss") { sendJson(res, 409, { error: "Osebni nakup je že del potrjenega obračuna." }); return; }
      let purchase = cleanPersonalPurchase(await readBody(req));
      if (user.role !== "boss") purchase.person = existing.person;
      const validation = validatePersonalPurchase(purchase, db);
      if (validation) { sendJson(res, 400, { error: validation }); return; }
      purchase = storeTodoAttachments(db, purchase, user, { previousPhotos: existing.photos });
      db.debts[index] = { ...existing, ...purchase, id, type: "personal_purchase", updatedBy: user.id, updatedByName: user.name, updatedAt: new Date().toISOString() };
      pruneUnusedTodoAttachments(db);
      await writeDbAsync(db);
      sendJson(res, 200, { purchases: visiblePersonalPurchasesForUser(db, user) });
      return;
    }
    if (personalPurchaseMatch && req.method === "DELETE") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(personalPurchaseMatch[1]);
      const db = await readRequestDb(req);
      const index = db.debts.findIndex((item) => item.id === id && item.type === "personal_purchase");
      if (index < 0) {
        sendJson(res, 404, { error: "Osebni nakup ne obstaja." });
        return;
      }
      const purchase = db.debts[index];
      if (!canManageFinancialEntry(user, purchase)) {
        sendJson(res, 403, { error: financialEntryAccessError(user, purchase, "osebni nakup") });
        return;
      }
      const usedInConfirmedPayroll = (db.payrolls || []).some((payroll) => ["archiving", "confirmed", "paid"].includes(payroll.status)
        && (payroll.personalPurchaseIds || []).map(String).includes(id));
      if (usedInConfirmedPayroll && user.role !== "boss") {
        sendJson(res, 409, { error: "Osebni nakup je že del potrjenega obračuna. Šef mora obračun najprej ponovno odpreti." });
        return;
      }
      db.debts.splice(index, 1);
      pruneUnusedTodoAttachments(db);
      await writeDbAsync(db);
      sendJson(res, 200, { purchases: visiblePersonalPurchasesForUser(db, user) });
      return;
    }
    if (url.pathname === "/api/debts" && req.method === "GET") {
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      sendJson(res, 200, { debts: visibleDebtsForUser(db, user) });
      return;
    }

    if (url.pathname === "/api/debts" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Samo šef lahko ureja dolgove." });
        return;
      }
      const debt = cleanDebt(await readBody(req));
      const validation = validateDebt(debt);
      if (validation) {
        sendJson(res, 400, { error: validation });
        return;
      }
      const db = await readRequestDb(req);
      const now = new Date().toISOString();
      db.debts.push({
        id: crypto.randomUUID(),
        ...debt,
        createdBy: user.id,
        createdByName: user.name,
        createdAt: now,
        updatedBy: user.id,
        updatedByName: user.name,
        updatedAt: now
      });
      await writeDbAsync(db);
      sendJson(res, 200, { debts: db.debts });
      return;
    }

    if (url.pathname === "/api/clients" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const body = await readBody(req);
      const requested = cleanClient(body);
      const db = await readRequestDb(req);
      const clientText = [requested.name, requested.search].map((value) => String(value || "").trim().toLowerCase());
      const existingIndex = db.clients.findIndex((row) => row.clientId === requested.clientId
        || (requested.registryNumber && row.registryNumber === requested.registryNumber)
        || (requested.taxId && row.taxId === requested.taxId)
        || [row.name, row.search].some((value) => clientText.includes(String(value || "").trim().toLowerCase())));
      const existingClient = existingIndex >= 0 ? db.clients[existingIndex] : null;
      let client = cleanClient(body, { existingClient });
      if (Object.hasOwn(body, "hiddenFromNewTasks") && typeof body.hiddenFromNewTasks !== "boolean") {
        sendJson(res, 400, { error: "Nastavitev skrivanja stranke mora biti da ali ne." });
        return;
      }
      if ((client.hiddenFromNewTasks === true) !== (existingClient?.hiddenFromNewTasks === true) && user.role !== "boss") {
        sendJson(res, 403, { error: "Samo šef lahko skrije ali ponovno prikaže stranko pri novih opravilih." });
        return;
      }
      const validation = validateClient(client);
      if (validation) {
        sendJson(res, 400, { error: validation });
        return;
      }
      const now = new Date().toISOString();
      if (existingClient) {
        client = normalizeStoredClient({
          ...existingClient,
          ...client,
          hiddenFromNewTasks: client.hiddenFromNewTasks === true,
          id: existingClient.clientId,
          clientId: existingClient.clientId,
          updatedAt: now
        });
        db.clients[existingIndex] = client;
      } else {
        client = normalizeStoredClient({
          ...client,
          createdBy: user.id,
          createdAt: now,
          updatedAt: now
        });
        db.clients.push(client);
      }
      await writeDbAsync(db);
      sendJson(res, 200, { clients: db.clients, client });
      return;
    }

    const clientMatch = url.pathname.match(/^\/api\/clients\/([^/]+)$/);
    if (clientMatch && req.method === "DELETE") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (!canDeleteClient(user)) {
        sendJson(res, 403, { error: "Samo \u0161ef lahko izbri\u0161e stranko." });
        return;
      }
      const db = await readRequestDb(req);
      const result = deleteClientIfSafe(db, decodeURIComponent(clientMatch[1]));
      if (!result.deleted) {
        sendJson(res, result.status || 409, {
          error: result.error || "Stranke ni mogo\u010de izbrisati.",
          activeTodoIds: result.activeTodoIds || [],
          activeEntryIds: result.activeEntryIds || []
        });
        return;
      }
      await writeDbAsync(db);
      sendJson(res, 200, { clients: db.clients, deletedClientId: result.client.clientId });
      return;
    }
    if (url.pathname === "/api/billing-locks" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Samo Bojan lahko zaklene obračun." });
        return;
      }
      const body = await readBody(req);
      const from = String(body.from || "");
      const to = String(body.to || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) {
        sendJson(res, 400, { error: "Datum zaklepa ni pravilen." });
        return;
      }
      const db = await readRequestDb(req);
      db.billingLocks.push({
        id: crypto.randomUUID(),
        from,
        to,
        note: String(body.note || "Obračunano").trim(),
        createdBy: user.id,
        createdByName: user.name,
        createdAt: new Date().toISOString()
      });
      await writeDbAsync(db);
      sendJson(res, 200, { billingLocks: db.billingLocks });
      return;
    }

    const debtMatch = url.pathname.match(/^\/api\/debts\/([^/]+)$/);
    if (debtMatch && req.method === "PUT") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Samo šef lahko ureja dolgove." });
        return;
      }
      const id = decodeURIComponent(debtMatch[1]);
      const debt = cleanDebt(await readBody(req));
      const validation = validateDebt(debt);
      if (validation) {
        sendJson(res, 400, { error: validation });
        return;
      }
      const db = await readRequestDb(req);
      const index = db.debts.findIndex((item) => item.id === id);
      if (index < 0) {
        sendJson(res, 404, { error: "Dolg ne obstaja." });
        return;
      }
      db.debts[index] = {
        ...db.debts[index],
        ...debt,
        updatedBy: user.id,
        updatedByName: user.name,
        updatedAt: new Date().toISOString()
      };
      await writeDbAsync(db);
      sendJson(res, 200, { debts: db.debts });
      return;
    }

    if (debtMatch && req.method === "DELETE") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") {
        sendJson(res, 403, { error: "Samo šef lahko ureja dolgove." });
        return;
      }
      const id = decodeURIComponent(debtMatch[1]);
      const db = await readRequestDb(req);
      db.debts = db.debts.filter((item) => item.id !== id);
      await writeDbAsync(db);
      sendJson(res, 200, { debts: db.debts });
      return;
    }

    if (url.pathname === "/api/todos" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const body = await readBody(req);
      const clientMutationId = cleanClientMutationId(body.clientMutationId);
      const requestHash = clientMutationId ? todoCreateRequestHash(body) : "";
      const db = await readRequestDb(req);
      const receiptKey = clientMutationId ? todoCreateReceiptKey(user.id, clientMutationId) : "";
      const receipt = receiptKey ? db.todoCreateReceipts?.[receiptKey] : null;
      if (receipt) {
        if (receipt.requestHash !== requestHash) {
          sendJson(res, 409, { code: "mutation_id_reused", error: "Isti identifikator ustvarjanja je bil \u017ee uporabljen za drugo opravilo." });
          return;
        }
        sendJson(res, 200, {
          todos: visibleTodosForUser(db, user),
          assignedTo: receipt.assigneeIds.map((id) => publicDirectoryUser(db.users[id])).filter(Boolean),
          ...(body.targetTaskGroupId ? { taskGroups: taskGroups.visible(db, user), createdEventId: receipt.assignmentGroupId } : {}),
          idempotent: true
        });
        return;
      }
      let todo = cleanTodo(body);
      // Older editors submit a fabricated free slot when a time is missing.
      if (todo.hoursNeedsReview) {
        sendJson(res, 400, { error: "Za vpis ur vnesi uro od in do." });
        return;
      }
      let destinationGroup;
      if (body.targetTaskGroupId) {
        const entry = typeof body.targetTaskGroupId === "string" && taskGroups.index(db).get(body.targetTaskGroupId);
        if (!taskGroups.maySeeGroup(entry, user)) {
          sendJson(res, 404, { error: "Skupina ni več na voljo. Dogodek ni bil ustvarjen." });
          return;
        }
        if (!taskGroups.active(todo)) {
          sendJson(res, 400, { error: "V skupino lahko dodaš samo aktivno opravilo." });
          return;
        }
        destinationGroup = entry.group;
        todo = taskGroups.withGroupDate(todo, destinationGroup);
      }
      const validation = validateTodo(todo);
      if (validation) {
        sendJson(res, 400, { error: validation });
        return;
      }
      const sourceProject = preserveTimeEntrySourceProject(db, user, todo);
      if (sourceProject.error) {
        sendJson(res, 400, { error: sourceProject.error });
        return;
      }
      todo = sourceProject.todo;
      const now = new Date().toISOString();
      todo = attachResolvedClient(db, todo, { createAdHoc: true, user });
      const contactSelection = applyTodoClientContactSelection(db, todo, { strict: true });
      if (contactSelection.error) {
        sendJson(res, 400, { error: contactSelection.error });
        return;
      }
      todo = contactSelection.todo;
      const resolvedValidation = validateTodo(todo, { requireClientId: true, db });
      if (resolvedValidation) {
        sendJson(res, 400, { error: resolvedValidation });
        return;
      }
      todo = storeTodoAttachments(db, todo, user);
      const minOrder = db.todos.reduce((min, item) => Math.min(min, Number(item.order || 0)), 0);
      const newOrder = todo.order || minOrder - 1;
      const sharedManualDomain = todoManualOrderDomain(todo);
      const sharedManualBucket = sharedManualDomain === "active" ? "unsorted" : "sorted";
      const sharedManualOrder = sharedManualOrderBefore(db, {
        domain: sharedManualDomain || "active",
        bucket: sharedManualBucket
      });
      const hasExplicitAssignees = Array.isArray(body.assigneeIds);
      const requestedAssigneeIds = hasExplicitAssignees
        ? [...new Set(body.assigneeIds
          .map(cleanUserId)
          .filter((assigneeId) => Boolean(db.users?.[assigneeId]) && db.users[assigneeId].active !== false))]
        : [];
      if (user.role !== "boss" && TIME_ENTRY_TODO_STATUSES.has(todo.status) && requestedAssigneeIds.some((assigneeId) => !canRecordHoursFor(db, user, assigneeId))) {
        sendJson(res, 403, { error: "Za tega delavca nimaš dovoljenja za vpis ur. Dovoljenja nastavi šef v nastavitvah delavcev." });
        return;
      }
      if (hasExplicitAssignees && !requestedAssigneeIds.length && !["meal", "material", "note"].includes(todo.status)) {
        sendJson(res, 400, { error: "Izberi vsaj enega izvajalca." });
        return;
      }
      let assigneeIds = requestedAssigneeIds.length
        ? requestedAssigneeIds
        : todoAssigneesForRequest(user, todo.syncUser, db.users);
      if (TIME_ENTRY_TODO_STATUSES.has(todo.status) && assigneeIds.some(id => !canRecordHoursFor(db, user, id))) {
        sendJson(res, 403, { error: "Za tega delavca nimaš dovoljenja za vpis ur. Dovoljenja nastavi šef v nastavitvah delavcev." }); return;
      }
      if (["material", "note"].includes(todo.status)) assigneeIds = [syncUserForRequest(user, todo.syncUser || assigneeIds[0] || user.id, "", db.users)];
      if (TIME_ENTRY_TODO_STATUSES.has(todo.status) && assigneeIds.length !== 1) {
        sendJson(res, 400, { error: "Vnos ur se vpisuje posebej za enega delavca." });
        return;
      }
      if (TIME_ENTRY_TODO_STATUSES.has(todo.status)) {
        // Dnevna pot se začne obračunavati šele za vpise, ustvarjene po
        // uvedbi tega pravila; stari zgodovinski vnosi ostanejo nedotaknjeni.
        todo = { ...todo, commuteEligible: true };
      }
      const assignmentGroupId = crypto.randomUUID();
      const createdTodoIds = [];
      assigneeIds.forEach((assigneeId, index) => {
        const assignee = db.users[assigneeId];
        const assignedTodo = todoForUserRole(user, db, null, { ...todo, syncUser: assigneeId });
        const assignedTodoId = crypto.randomUUID();
        db.todos.push({
          id: assignedTodoId,
          ...assignedTodo,
          assignmentGroupId,
          photos: stampTodoPhotos(todo, user),
          driveFiles: stampTodoDriveFiles(todo, user),
          syncUser: assigneeId,
          userOrderBuckets: { ...(todo.userOrderBuckets || {}), [assigneeId]: "unsorted" },
          sharedManualBucket,
          sharedManualOrder,
          order: newOrder + index,
          createdBy: user.id,
          createdByName: user.name,
          createdAt: now,
          updatedBy: user.id,
          updatedByName: user.name,
          updatedAt: now,
          history: [audit(user, `dodano opravilo za ${assignee?.name || assigneeId}`)]
        });
        createdTodoIds.push(assignedTodoId);
      });
      if (destinationGroup) {
        db.taskGroupMembers = [...(db.taskGroupMembers || []), {
          id: assignmentGroupId, groupId: destinationGroup.id
        }];
      }
      recordTodoChangeNotices(
        db,
        db.todos.filter((item) => createdTodoIds.includes(item.id)),
        user,
        todoChangeNoticeFields({}, {}, { created: true }),
        "created",
        now
      );
      if (receiptKey) {
        db.todoCreateReceipts[receiptKey] = {
          userId: user.id,
          mutationId: clientMutationId,
          kind: "todo-create",
          requestHash,
          assignmentGroupId,
          todoIds: createdTodoIds,
          assigneeIds,
          createdAt: now
        };
      }
      const lateTimeEntryReports = createdTodoIds
        .map((todoId) => queueLateTimeEntryReport(db, {
          before: null,
          after: db.todos.find((item) => item.id === todoId),
          user,
          kind: "dodan pozni vpis ur"
        }))
        .filter(Boolean);
      await writeDbAsync(db);
      if (lateTimeEntryReports.length) scheduleLateTimeEntryReportDelivery();
      sendJson(res, 200, {
        todos: visibleTodosForUser(db, user),
        assignedTo: assigneeIds.map((id) => publicDirectoryUser(db.users[id])),
        ...(destinationGroup ? { taskGroups: taskGroups.visible(db, user), createdEventId: assignmentGroupId } : {}),
        lateTimeEntryReportsQueued: lateTimeEntryReports.length
      });
      return;
    }

    if (url.pathname === "/api/todos/drive-files" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      sendJson(res, 410, { error: "Dokumente in preglednice pripni kot zunanjo povezavo. Drive je rezerviran za varnostne kopije." });
      return;
    }

    if (await handleAttachmentUpload(req, res, url)) return;

    if (url.pathname === "/api/entries" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      let entry = cleanEntry(await readBody(req));
      entry = entryForUserRole(user, entry);
      const validation = validateEntry(entry);
      if (validation) {
        sendJson(res, 400, { error: validation });
        return;
      }
      const now = new Date().toISOString();
      const db = await readRequestDb(req);
      const sourceTodo = sourceTodoForNewEntry(db, user, entry);
      if (!sourceTodo) {
        sendJson(res, 400, { error: "Nov koledarski vnos lahko ustvariš samo iz svojega opravila z istim datumom." });
        return;
      }
      entry = attachResolvedClient(db, entry);
      const resolvedValidation = validateEntry(entry);
      if (resolvedValidation) {
        sendJson(res, 400, { error: resolvedValidation });
        return;
      }
      entry.syncUser = sourceTodo.syncUser;
      if (!canRecordHoursFor(db, user, entry.syncUser)) {
        sendJson(res, 403, { error: "Za tega delavca nimaš dovoljenja za vpis ur." }); return;
      }
      db.entries.push({
        id: crypto.randomUUID(),
        ...entry,
        createdBy: user.id,
        createdByName: user.name,
        createdAt: now,
        updatedBy: user.id,
        updatedByName: user.name,
        updatedAt: now,
        history: [audit(user, "dodano iz opravila")]
      });
      await writeDbAsync(db);
      sendJson(res, 200, {
        entries: visibleEntriesForUser(db, user),
        todos: visibleTodosForUser(db, user)
      });
      return;
    }

    const entryLockMatch = url.pathname.match(/^\/api\/entries\/([^/]+)\/lock$/);
    if (entryLockMatch && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(entryLockMatch[1]);
      const body = await readBody(req);
      const db = await readRequestDb(req);
      const entry = db.entries.find((item) => item.id === id);
      if (!canManageEntry(user, entry)) {
        sendJson(res, 403, { error: "Tega vnosa ne moreš urejati." });
        return;
      }
      const result = acquireEntryEditLock(id, user, body.lockToken);
      if (!result.ok) {
        sendJson(res, 409, { error: `Vnos trenutno ureja ${result.lock.lockedByName || result.lock.lockedById}.`, lock: result.lock });
        return;
      }
      sendJson(res, 200, { lockToken: result.token, lock: result.lock });
      return;
    }

    if (entryLockMatch && req.method === "DELETE") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(entryLockMatch[1]);
      const body = await readBody(req);
      releaseEntryEditLock(id, user, body.lockToken);
      sendJson(res, 200, { ok: true });
      return;
    }

    const match = url.pathname.match(/^\/api\/entries\/([^/]+)$/);
    if (match && req.method === "PUT") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(match[1]);
      const body = await readBody(req);
      const editLockToken = String(body.editLockToken || "");
      let entry = cleanEntry(body);
      const validation = validateEntry(entry);
      if (validation) {
        sendJson(res, 400, { error: validation });
        return;
      }
      const db = await readRequestDb(req);
      entry = attachResolvedClient(db, entry);
      const resolvedValidation = validateEntry(entry);
      if (resolvedValidation) {
        sendJson(res, 400, { error: resolvedValidation });
        return;
      }
      const index = db.entries.findIndex((item) => item.id === id);
      if (index < 0) {
        sendJson(res, 404, { error: "Vnos ne obstaja." });
        return;
      }
      if (!canManageEntry(user, db.entries[index])) {
        sendJson(res, 403, { error: "Tega vnosa ne moreš spreminjati." });
        return;
      }
      const editLock = entryEditLockConflict(id, user, editLockToken);
      if (editLock) {
        sendJson(res, 409, { error: `Vnos trenutno ureja ${editLock.lockedByName || editLock.lockedById}.`, lock: editLock });
        return;
      }
      entry = entryForUserRole(user, entry, db.entries[index]);
      if (user.role !== "boss" && entryIsLocked(db, db.entries[index]) && lockedFieldChanged(db.entries[index], entry)) {
        sendJson(res, 403, { error: "To obdobje je obračunano. Ure, kilometrina in start od doma so zaklenjeni." });
        return;
      }
      entry.sourceTodoId = db.entries[index].sourceTodoId || "";
      const targetWorkerId = syncUserForRequest(user, entry.syncUser, db.entries[index].syncUser, db.users);
      if (!canRecordHoursFor(db, user, targetWorkerId) || !canRecordHoursFor(db, user, db.entries[index].syncUser || db.entries[index].createdBy)) {
        sendJson(res, 403, { error: "Za tega delavca nimaš dovoljenja za vpis ur." }); return;
      }
      db.entries[index] = {
        ...db.entries[index],
        ...entry,
        syncUser: targetWorkerId,
        updatedBy: user.id,
        updatedByName: user.name,
        updatedAt: new Date().toISOString(),
        history: [...(db.entries[index].history || []), audit(user, "spremenjeno")]
      };
      await writeDbAsync(db);
      releaseEntryEditLock(id, user, editLockToken);
      sendJson(res, 200, { entries: visibleEntriesForUser(db, user) });
      return;
    }

    if (match && req.method === "DELETE") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(match[1]);
      const body = await readBody(req);
      const editLockToken = String(body.editLockToken || "");
      const db = await readRequestDb(req);
      const entry = db.entries.find((item) => item.id === id);
      if (!canManageEntry(user, entry)) {
        sendJson(res, 403, { error: "Tega vnosa ne moreš izbrisati." });
        return;
      }
      const editLock = entryEditLockConflict(id, user, editLockToken);
      if (editLock) {
        sendJson(res, 409, { error: `Vnos trenutno ureja ${editLock.lockedByName || editLock.lockedById}.`, lock: editLock });
        return;
      }
      if (user.role !== "boss" && entryIsLocked(db, entry)) {
        sendJson(res, 403, { error: "To obdobje je obračunano. Vnosa ne moreš izbrisati." });
        return;
      }
      db.entries = db.entries.filter((item) => item.id !== id);
      await writeDbAsync(db);
      releaseEntryEditLock(id, user, editLockToken);
      sendJson(res, 200, { entries: visibleEntriesForUser(db, user) });
      return;
    }

    const handoverMatch = url.pathname.match(/^\/api\/todos\/([^/]+)\/lock\/handover$/);
    if (handoverMatch && req.method === "POST") {
      const user = await requireUserForFocusedTodo(req, res);
      if (!user) return;
      const id = decodeURIComponent(handoverMatch[1]);
      const body = await readBody(req);
      const focused = DATABASE_URL ? await getFocusedPgStore().focusedTodoForLock(id) : null;
      const db = DATABASE_URL ? null : (req.indusDb || await readDbAsync());
      const todo = DATABASE_URL ? focused?.todo : db.todos.find((item) => item.id === id);
      if (!todo || !canManageTodo(user, todo) || isTrashedTodo(todo)) {
        sendJson(res, 404, { error: "Opravilo ni na voljo." });
        return;
      }
      const ids = DATABASE_URL ? focused.assignmentIds : todoAssignmentItems(db, todo).map((item) => item.id);
      const lock = ids.map((item) => activeTodoEditLock(item)).find(Boolean);
      const result = body.action === "request"
        ? todoHandovers.request(id, lock, user, String(body.requestId || ""))
        : body.action === "cancel" ? todoHandovers.cancel(id, user, String(body.requestId || ""))
        : todoHandovers.owner(lock, user, String(body.lockToken || ""), body.action, body.requestId);
      sendJson(res, 200, result);
      return;
    }

    const todoLockMatch = url.pathname.match(/^\/api\/todos\/([^/]+)\/lock$/);
    if (todoLockMatch && req.method === "POST") {
      const id = decodeURIComponent(todoLockMatch[1]);
      const user = await requireUserForFocusedTodo(req, res);
      if (!user) return;
      const body = await readBody(req);
      const reply = (status, data) => sendJson(res, status, data);
      if (DATABASE_URL) {
        const focused = await getFocusedPgStore().focusedTodoForLock(id);
        const todo = focused?.todo;
        if (!todo) {
          reply(404, { code: "todo_not_found", error: "Opravilo ne obstaja več." });
          return;
        }
        if (!canManageTodo(user, todo)) {
          reply(403, { code: "todo_not_editable", error: "Tega opravila ne moreš urejati." });
          return;
        }
        if (isTrashedTodo(todo)) {
          reply(409, { error: "Opravilo je v Izbrisano. Najprej ga obnovi." });
          return;
        }
        const result = acquireTodoEditLockGroup(id, focused.assignmentIds, user, body.lockToken);
        if (!result.ok) {
          reply(409, { error: `Opravilo trenutno ureja ${result.lock.lockedByName || result.lock.lockedById}.`, lock: result.lock });
          return;
        }
        reply(200, { lockToken: result.token, lock: result.lock });
        return;
      }
      const db = req.indusDb || await readDbAsync();
      const todo = db.todos.find((item) => item.id === id);
      if (!todo) {
        reply(404, { code: "todo_not_found", error: "Opravilo ne obstaja več." });
        return;
      }
      if (!canManageTodo(user, todo)) {
        reply(403, { code: "todo_not_editable", error: "Tega opravila ne moreš urejati." });
        return;
      }
      if (isTrashedTodo(todo)) {
        reply(409, { error: "Opravilo je v Izbrisano. Najprej ga obnovi." });
        return;
      }
      const result = acquireTodoAssignmentEditLock(db, todo, user, body.lockToken);
      if (!result.ok) {
        reply(409, { error: `Opravilo trenutno ureja ${result.lock.lockedByName || result.lock.lockedById}.`, lock: result.lock });
        return;
      }
      reply(200, { lockToken: result.token, lock: result.lock });
      return;
    }

    if (todoLockMatch && req.method === "DELETE") {
      const user = DATABASE_URL
        ? await requireUserForFocusedTodo(req, res)
        : await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(todoLockMatch[1]);
      const body = await readBody(req);
      if (DATABASE_URL) {
        const focused = await getFocusedPgStore().focusedTodoForLock(id);
        if (focused?.todo && canManageTodo(user, focused.todo)) {
          releaseTodoEditLockGroup(id, focused.assignmentIds, user, body.lockToken);
        } else {
          releaseTodoEditLock(id, user, body.lockToken);
        }
      } else {
        const db = await readRequestDb(req);
        const todo = db.todos.find((item) => item.id === id);
        if (todo) {
          releaseTodoAssignmentEditLock(db, todo, user, body.lockToken);
        } else {
          releaseTodoEditLock(id, user, body.lockToken);
        }
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    const todoCompletionRequestMatch = url.pathname.match(/^\/api\/todos\/([^/]+)\/completion-request$/);
    if (todoCompletionRequestMatch) {
      const id = decodeURIComponent(todoCompletionRequestMatch[1]);
      // E-mail links must not hydrate every task, attachment and payroll row
      // before opening one editor.  The token lookup is deliberately scoped to
      // its logical assignment group and also survives a later assignment copy.
      if (req.method === "GET" && DATABASE_URL) {
        const user = await requireUserForFocusedTodo(req, res);
        if (!user) return;
        const tokenHash = sessionTokenHash(String(url.searchParams.get("token") || ""));
        const requestGroup = await getPgStore().completionRequestGroup(id, tokenHash);
        const request = cleanTodoCompletionRequests(requestGroup?.completionRequests)
          .find((item) => item.tokenHash === tokenHash);
        if (!request) {
          sendJson(res, 403, { error: "Povezava za dopolnitev ni veljavna ali je potekla." });
          return;
        }
        const addressed = request.recipientUserIds.includes(user.id);
        if (!addressed && requestGroup.createdBy !== user.id && user.role !== "boss") {
          sendJson(res, 403, { error: "Ta povezava je namenjena drugemu uporabniku." });
          return;
        }
        const recipientAssignment = (requestGroup?.assignments || []).find((assignment) => {
          const candidate = assignment?.data || {};
          return user.role === "boss"
            || String(candidate.syncUser || "") === user.id
            || requestGroup.createdBy === user.id
            || String(assignment.workerId || "") === user.id;
        });
        if (!recipientAssignment) {
          sendJson(res, 403, { error: "Za to opravilo nimas dostopa." });
          return;
        }
        const focused = await getPgStore().focusedTodo(recipientAssignment.id);
        const source = focused?.todo;
        if (!source || isTrashedTodo(source) || !canManageTodo(user, source)) {
          sendJson(res, 403, { error: "Za to opravilo nimas dostopa." });
          return;
        }
        const hydrated = hydrateTodoAttachments({ attachments: focused.attachments }, {
          ...source,
          assigneeIds: focused.assigneeIds
        });
        const { completionRequests, history, revisionHistory, changeNotices, ...publicTodo } = hydrated;
        const clientBill = await getPgStore().confirmedClientBillForEvent(todoBillingEventId(source));
        const workerLocked = await getPgStore().hasConfirmedPayrollForTodo(source.id, source.syncUser || source.createdBy);
        const todo = { ...publicTodo, ...(user.role === "boss" ? { history, revisionHistory } : {}),
          clientSettlement: clientSettlementFromBill(clientBill),
          settlementEdit: settlementEditPolicy(source, user, Boolean(clientBill), workerLocked) };
        sendJson(res, 200, {
          todo,
          request: addressed ? {
            requestedByName: request.requestedByName || request.requestedBy,
            comment: request.comment,
            expiresAt: request.expiresAt
          } : null
        });
        return;
      }
      const user = await requireUser(req, res);
      if (!user) return;
      const db = await readRequestDb(req);
      let todo = (db.todos || []).find((item) => item.id === id);
      if (req.method === "GET") {
        const token = String(url.searchParams.get("token") || "");
        const tokenHash = sessionTokenHash(token);
        const match = findActiveTodoCompletionRequest(db, id, tokenHash);
        if (!match) {
          sendJson(res, 403, { error: "Povezava za dopolnitev ni veljavna ali je potekla." });
          return;
        }
        todo = match.todo;
        const request = match.request;
        const addressed = request.recipientUserIds.includes(user.id);
        if (!addressed && todo.createdBy !== user.id && user.role !== "boss") {
          sendJson(res, 403, { error: "Ta povezava je namenjena drugemu uporabniku." });
          return;
        }
        const recipientTodo = todoAssignmentItems(db, todo).find((item) => canManageTodo(user, item));
        if (!recipientTodo) {
          sendJson(res, 403, { error: "Za to opravilo nimas dostopa." });
          return;
        }
        const visible = visibleTodosForUser({ ...db, todos: [recipientTodo] }, user)[0];
        sendJson(res, 200, {
          todo: visible,
          request: addressed ? {
            requestedByName: request.requestedByName || request.requestedBy,
            comment: request.comment,
            expiresAt: request.expiresAt
          } : null
        });
        return;
      }

      if (!todo) {
        sendJson(res, 404, { error: "Opravilo ne obstaja." });
        return;
      }
      if (isTrashedTodo(todo)) {
        sendJson(res, 404, { error: "Opravilo je v Izbrisano." });
        return;
      }

      if (req.method === "POST") {
        if (user.role !== "boss" || String(user.email || "").toLowerCase() !== GOOGLE_DRIVE_OWNER_EMAIL) {
          sendJson(res, 403, { error: "Zahtevek za dopolnitev lahko po\u0161lje samo Bojan." });
          return;
        }
        const body = await readBody(req);
        const assignmentRecipientIds = new Set([
          ...todoAssignmentAssigneeIds(db, todo),
          cleanUserId(todo.createdBy),
          cleanUserId(todo.syncUser)
        ].filter(Boolean));
        const requestedRecipientIds = Array.isArray(body.recipientUserIds)
          ? body.recipientUserIds
          : [body.recipientUserId || todo.createdBy || todo.syncUser];
        const recipientUserIds = [...new Set(requestedRecipientIds.map(cleanUserId).filter(Boolean))].slice(0, 20);
        if (!recipientUserIds.length) {
          sendJson(res, 400, { error: "Izberi vsaj enega prejemnika." });
          return;
        }
        if (recipientUserIds.some((recipientUserId) => !assignmentRecipientIds.has(recipientUserId))) {
          sendJson(res, 403, { error: "Prejemnik mora biti izvajalec tega opravila." });
          return;
        }
        const recipients = recipientUserIds.map((recipientUserId) => db.users?.[recipientUserId]);
        if (recipients.some((recipient) => !recipient || !validEmailAddress(recipient.email))) {
          sendJson(res, 409, { error: "Izbrani prejemnik nima veljavnega e-po\u0161tnega naslova." });
          return;
        }
        const owner = googleDriveOwner(db);
        if (!googleReady() || !googleWorkspaceTokenAvailable(owner)) {
          sendJson(res, 409, { error: "V Nastavitvah kot Bojan najprej ponovno pove\u017ei Google Dokumente, preglednice in Gmail." });
          return;
        }
        const comment = String(body.comment || "").trim().slice(0, 2_000);
        const rawToken = crypto.randomBytes(32).toString("base64url");
        const expiresAt = Date.now() + TODO_COMPLETION_REQUEST_TTL_MS;
        const link = new URL("/", absoluteBaseUrl(req));
        link.searchParams.set("todo", todo.id);
        link.searchParams.set("completion", rawToken);
        const due = new Date(expiresAt).toLocaleString("sl-SI");
        const text = [
          (user.name || "Bojan") + " prosi za dopolnitev opravila.",
          "",
          "Opravilo: " + (todo.title || "Brez naslova"),
          todo.client ? "Stranka: " + todo.client : "",
          comment ? "Vprašanje / komentar:\n" + comment : "",
          "",
          "Odpri opravilo in ga dopolni:",
          link.toString(),
          "",
          "Povezava velja do " + due + ". Za odpiranje se prijavi s svojim Google računom INDUS URE."
        ].filter((line, index, lines) => line || (index > 0 && lines[index - 1])).join("\n");
        try {
          const { google } = require("googleapis");
          const gmail = google.gmail({ version: "v1", auth: googleClient(req, owner.google.tokens) });
          await gmail.users.messages.send({
            userId: "me",
            requestBody: {
              raw: gmailCompletionRequestRaw({
                to: recipients.map((recipient) => recipient.email).join(", "),
                subject: "Dopolnitev opravila: " + (todo.title || "INDUS URE"),
                text
              })
            }
          });
        } catch (error) {
          console.error("Zahtevka za dopolnitev ni bilo mogo\u010de poslati:", error.message || error);
          sendJson(res, 502, { error: "E-po\u0161te ni bilo mogo\u010de poslati. V Nastavitvah ponovno pove\u017ei Google ra\u010dun in poskusi znova." });
          return;
        }
        const completionRequests = [
          ...todoCompletionRequestsForAssignment(db, todo),
          {
            id: crypto.randomUUID(),
            tokenHash: sessionTokenHash(rawToken),
            recipientUserIds: recipients.map((recipient) => recipient.id),
            recipientEmails: recipients.map((recipient) => String(recipient.email).toLowerCase()),
            recipientUserId: recipients[0].id,
            recipientEmail: String(recipients[0].email).toLowerCase(),
            requestedBy: user.id,
            requestedByName: user.name || user.id,
            comment,
            createdAt: new Date().toISOString(),
            expiresAt
          }
        ];
        for (const assignmentTodo of todoAssignmentItems(db, todo)) {
          assignmentTodo.completionRequests = completionRequests.map((request) => ({
            ...request,
            recipientUserIds: [...request.recipientUserIds],
            recipientEmails: [...request.recipientEmails]
          }));
        }
        todo.history = [...(todo.history || []), audit(user, "poslan zahtevek za dopolnitev: " + recipients.map((recipient) => recipient.name || recipient.id).join(", "))];
        await writeDbAsync(db);
        sendJson(res, 201, {
          ok: true,
          recipients: recipients.map((recipient) => ({ id: recipient.id, name: recipient.name || recipient.id, email: recipient.email })),
          expiresAt
        });
        return;
      }

      sendJson(res, 405, { error: "Ta metoda ni podprta." });
      return;
    }

    const settlementFieldsMatch = /^\/api\/todos\/([^/]+)\/settlement-fields$/.exec(url.pathname);
    if (settlementFieldsMatch && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      if (user.role !== "boss") { sendJson(res, 403, { error: "Delno zaklenjen vpis lahko ureja samo šef." }); return; }
      const body = await readBody(req);
      const db = await readRequestDb(req);
      const previous = db.todos.find(t => t.id === decodeURIComponent(settlementFieldsMatch[1]));
      if (!previous || isTrashedTodo(previous)) { sendJson(res, 404, { error: "Vpis ni na voljo." }); return; }
      const policy = todoSettlementEdit(db, previous, user);
      const changes = body.changes;
      const keys = changes && typeof changes === "object" && !Array.isArray(changes) ? Object.keys(changes) : [];
      if (!keys.length || keys.some(key => !policy.fields.includes(key))) {
        sendJson(res, 403, { error: "Enega od izbranih podatkov ni dovoljeno spreminjati. Obračun se je morda medtem potrdil; ponovno odpri vpis." }); return;
      }
      if (keys.includes("workFromHome") && payrollLockForTodos(db, todoAssignmentItems(db, previous))) {
        sendJson(res, 403, { error: "Delo od doma je povezano s potrjenim obračunom delavca." }); return;
      }
      // Always check the original revision, even if this user owns the edit lock.
      if (!body.baseUpdatedAt || body.baseUpdatedAt !== previous.updatedAt) {
        sendJson(res, 409, { error: "Vpis se je medtem spremenil. Ponovno ga odpri." }); return;
      }
      const lock = todoAssignmentEditLockConflict(db, previous, user, String(body.editLockToken || ""));
      if (lock) { sendJson(res, 409, { error: "Vpis trenutno ureja drug uporabnik.", lock }); return; }
      for (const key of keys) {
        const value = changes[key];
        const max = key === "billingHourlyRate" ? 10000 : 1000000;
        const valid = ["notes", "material"].includes(key) ? typeof value === "string" && value.length <= 10000
          : ["workFromHome", "warranty"].includes(key) ? typeof value === "boolean"
          : key === "clientVehicle" ? ["personal", "van"].includes(value)
          : key === "clientBillableMinutes" && value === null ? true
          : typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max
            && (key !== "clientBillableMinutes" || value % 15 === 0);
        if (!valid) { sendJson(res, 400, { error: "Neveljavna vrednost polja: " + key }); return; }
      }
      const now = new Date().toISOString();
      const action = policy.clientLocked ? "popravljeni podatki za delavca (obračun stranke nespremenjen)" : "popravljeni podatki za stranko (obračun delavca nespremenjen)";
      const sharedKeys = keys.filter(key => CLIENT_SETTLEMENT_FIELDS.includes(key) || key === "workFromHome");
      const groupIds = new Set(todoAssignmentItems(db, previous).map(t => t.id));
      db.todos = db.todos.map(item => {
        if (!groupIds.has(item.id)) return item;
        const applicable = Object.fromEntries(keys.filter(key => item.id === previous.id || sharedKeys.includes(key)).map(key => [key, changes[key]]));
        if (!Object.keys(applicable).some(key => JSON.stringify(item[key]) !== JSON.stringify(applicable[key]))) return item;
        const next = { ...item, ...applicable, updatedAt: now, updatedBy: user.id, updatedByName: user.name,
          history: [...(item.history || []), audit(user, action)] };
        next.revisionHistory = appendTodoRevision(item, next, user, action, now);
        return next;
      });
      // Deliberately do not touch payroll/client-bill snapshots, receipts,
      // archive markers or legacy settlement corrections.
      await writeDbAsync(db);
      sendJson(res, 200, { todos: visibleTodosForUser(db, user) });
      return;
    }

    if (url.pathname === "/api/todos/time-batch" && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const body = await readBody(req);
      const editorWorkContext = String(body.editorWorkContext || "");
      const requestedItems = Array.isArray(body.items) ? body.items : [];
      const requestedLockTokens = body.editLockTokens && typeof body.editLockTokens === "object" && !Array.isArray(body.editLockTokens)
        ? body.editLockTokens
        : {};
      if (!requestedItems.length || requestedItems.length > 100) {
        sendJson(res, 400, { error: "Za shranjevanje časovnice izberi od 1 do 100 dogodkov." });
        return;
      }
      const seenIds = new Set();
      if (requestedItems.some((item) => {
        const id = String(item?.id || "").trim();
        if (!id || seenIds.has(id)) return true;
        seenIds.add(id);
        return false;
      })) {
        sendJson(res, 400, { error: "Dnevni pogled vsebuje podvojen ali neveljaven dogodek." });
        return;
      }
      const db = await readRequestDb(req);
      const operations = [];
      const operationByAssignmentId = new Map();
      for (const requested of requestedItems) {
        const previousTodo = (db.todos || []).find((item) => item.id === String(requested.id || ""));
        if (!previousTodo || isTrashedTodo(previousTodo) || !canManageTodo(user, previousTodo)) {
          sendJson(res, 403, { error: "Eno od opravil v dnevnem pogledu ne obstaja več ali ga ne smeš spreminjati." });
          return;
        }
        const assignmentItems = todoAssignmentItems(db, previousTodo);
        if (assignmentItems.some(item => TIME_ENTRY_TODO_STATUSES.has(item.status) && !canRecordHoursFor(db, user, item.syncUser))) {
          sendJson(res, 403, { error: "Za tega delavca nimaš dovoljenja za vpis ur." }); return;
        }
        const lockTokens = [...new Set(assignmentItems
          .map((item) => String(requestedLockTokens[String(item.id || "")] || "").trim())
          .filter(Boolean))];
        if (lockTokens.length > 1) {
          sendJson(res, 400, { error: "Za skupno opravilo je poslanih več različnih zaklepov." });
          return;
        }
        const editLockToken = lockTokens[0] || "";
        const editLock = todoAssignmentEditLockConflict(db, previousTodo, user, editLockToken);
        if (editLock) {
          sendJson(res, 409, { error: `Opravilo trenutno ureja ${editLock.lockedByName || editLock.lockedById}.`, lock: editLock });
          return;
        }
        const baseUpdatedAt = String(requested.baseUpdatedAt || "");
        if (!baseUpdatedAt || baseUpdatedAt !== String(previousTodo.updatedAt || "")) {
          sendJson(res, 409, { error: "Opravilo je bilo medtem spremenjeno na drugi napravi." });
          return;
        }
        const start = roundTimeToQuarterHour(requested.start);
        const end = roundTimeToQuarterHour(requested.end, true);
        const { date, endDate, dateChanged } = timelineDates(db, previousTodo, requested.date, start, end);
        const validation = validateTodo({ ...previousTodo, date, endDate, start, end }, { requireClientId: true, db });
        if (validation) {
          sendJson(res, 400, { error: validation });
          return;
        }
        const payrollLock = payrollLockForTodos(db, assignmentItems);
        if (payrollLock) {
          sendJson(res, 403, { error: `Opravilo je del potrjenega obračuna za ${db.users?.[payrollLock.workerId]?.name || payrollLock.workerId} (${payrollLock.month}). Šef ga mora najprej ponovno odpreti.` });
          return;
        }
        const clientBillLock = clientBillLockForTodos(db, assignmentItems);
        if (clientBillLock) {
          sendJson(res, 403, { error: clientBillEditLockMessage(clientBillLock) });
          return;
        }
        const assignmentIds = assignmentItems.map((item) => String(item.id || "")).filter(Boolean);
        const overlapping = assignmentIds.map((id) => operationByAssignmentId.get(id)).find(Boolean);
        if (overlapping && (overlapping.start !== start || overlapping.end !== end || overlapping.date !== date)) {
          sendJson(res, 400, { error: "Isto skupno opravilo je v dnevnem pogledu spremenjeno na dva različna načina." });
          return;
        }
        if (!overlapping) {
          const operation = { previousTodo, beforeTodos: assignmentItems.map((item) => ({ ...item })), assignmentIds, start, end, date, endDate, dateChanged };
          operations.push(operation);
          assignmentIds.forEach((id) => operationByAssignmentId.set(id, operation));
        }
      }
      const now = new Date().toISOString();
      db.todos = db.todos.map((item) => {
        const operation = operationByAssignmentId.get(String(item.id || ""));
        if (!operation) return item;
        const action = operation.date === item.date ? "prestavljen v časovnici" : `prestavljen na ${operation.date} v časovnici`;
        const updatedTodo = {
          ...item,
          start: operation.start,
          end: operation.end,
          date: operation.date,
          endDate: operation.endDate,
          hoursNeedsReview: false,
          updatedBy: user.id,
          updatedByName: user.name,
          updatedAt: now,
          history: [...(item.history || []), audit(user, action)]
        };
        updatedTodo.revisionHistory = appendTodoRevision(item, updatedTodo, user, action, now);
        return updatedTodo;
      });
      for (const operation of operations) {
        if (operation.dateChanged) taskGroups.updateMembershipDate(db, operation.previousTodo, { ...operation.previousTodo, ...operation }, true);
      }
      const settlementChanges = operations.map((operation) => upsertSettlementCorrections(
        db,
        todoAssignmentItems(db, operation.previousTodo).map((item) => ({ ...item, start: operation.previousTodo.start, end: operation.previousTodo.end, date: operation.previousTodo.date, endDate: operation.previousTodo.endDate })),
        todoAssignmentItems(db, operation.previousTodo),
        user,
        now
      ));
      const clientBillableHoursWarnings = operations
        .map((operation) => clientBillableHoursWarning(operation.beforeTodos, todoAssignmentItems(db, operation.previousTodo)))
        .filter(Boolean);
      const lateTimeEntryReports = operations
        .map((operation) => queueLateTimeEntryReport(db, {
          before: operation.previousTodo,
          after: db.todos.find((item) => item.id === operation.previousTodo.id),
          user,
          editorWorkContext,
          kind: operation.previousTodo.date === operation.date ? "spremenjen pozni vpis ur" : "prestavljen pozni vpis ur"
        }))
        .filter(Boolean);
      await writeDbAsync(db);
      if (lateTimeEntryReports.length) scheduleLateTimeEntryReportDelivery();
      sendJson(res, 200, {
        todos: visibleTodosForUser(db, user),
        taskGroups: taskGroups.visible(db, user),
        lateTimeEntryReportsQueued: lateTimeEntryReports.length,
        clientBillableHoursWarnings
      });
      return;
    }

    const todoTimeMatch = url.pathname.match(/^\/api\/todos\/([^/]+)\/time$/);
    if (todoTimeMatch && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(todoTimeMatch[1]);
      const body = await readBody(req);
      const editorWorkContext = String(body.editorWorkContext || "");
      const editLockToken = String(body.editLockToken || "");
      const db = await readRequestDb(req);
      const previousTodo = db.todos.find((item) => item.id === id);
      if (!canManageTodo(user, previousTodo) || isTrashedTodo(previousTodo)) {
        sendJson(res, 403, { error: "Tega opravila ne moreš spreminjati." });
        return;
      }
      if (todoAssignmentItems(db, previousTodo).some(item => TIME_ENTRY_TODO_STATUSES.has(item.status) && !canRecordHoursFor(db, user, item.syncUser))) {
        sendJson(res, 403, { error: "Za tega delavca nimaš dovoljenja za vpis ur." }); return;
      }
      const editLock = todoAssignmentEditLockConflict(db, previousTodo, user, editLockToken);
      if (editLock || !ownsTodoAssignmentEditLock(db, previousTodo, user, editLockToken)) {
        const activeLock = activeTodoEditLock(previousTodo.id);
        const lock = editLock || (activeLock ? publicTodoEditLock(activeLock) : null);
        sendJson(res, 409, { error: lock ? `Opravilo trenutno ureja ${lock.lockedByName || lock.lockedById}.` : "Opravilo pred premikom ni zaklenjeno.", lock });
        return;
      }
      const start = roundTimeToQuarterHour(body.start);
      const end = roundTimeToQuarterHour(body.end, true);
      const { date, endDate, dateChanged } = timelineDates(db, previousTodo, body.date, start, end);
      const validation = validateTodo({ ...previousTodo, date, endDate, start, end }, { requireClientId: true, db });
      if (validation) {
        sendJson(res, 400, { error: validation });
        return;
      }
      const assignmentItems = todoAssignmentItems(db, previousTodo);
      if (rejectPayrollTodoChange(db, assignmentItems, res)) return;
      const clientBillLock = clientBillLockForTodos(db, assignmentItems);
      if (clientBillLock) {
        sendJson(res, 403, { error: clientBillEditLockMessage(clientBillLock) });
        return;
      }
      const now = new Date().toISOString();
      const assignmentIds = new Set(assignmentItems.map((item) => item.id));
      db.todos = db.todos.map((item) => {
        if (!assignmentIds.has(item.id)) return item;
        const action = date === previousTodo.date ? "prestavljen v časovnici" : `prestavljen na ${date} v časovnici`;
        const updatedTodo = {
          ...item,
          start,
          end,
          date,
          endDate,
          hoursNeedsReview: false,
          updatedBy: user.id,
          updatedByName: user.name,
          updatedAt: now,
          history: [...(item.history || []), audit(user, action)]
        };
        updatedTodo.revisionHistory = appendTodoRevision(item, updatedTodo, user, action, now);
        return updatedTodo;
      });
      if (dateChanged) taskGroups.updateMembershipDate(db, previousTodo, { ...previousTodo, start, end, date, endDate }, true);
      const settlementChange = upsertSettlementCorrections(
        db,
        assignmentItems.map((item) => ({ ...item })),
        todoAssignmentItems(db, previousTodo),
        user,
        now
      );
      const clientBillableHoursWarningForMove = clientBillableHoursWarning(assignmentItems, todoAssignmentItems(db, previousTodo));
      const lateTimeEntryReport = queueLateTimeEntryReport(db, {
        before: previousTodo,
        after: db.todos.find((item) => item.id === previousTodo.id),
        user,
        editorWorkContext,
        kind: previousTodo.date === date ? "spremenjen pozni vpis ur" : "prestavljen pozni vpis ur"
      });
      await writeDbAsync(db);
      releaseTodoAssignmentEditLock(db, previousTodo, user, editLockToken);
      if (lateTimeEntryReport) scheduleLateTimeEntryReportDelivery();
      sendJson(res, 200, {
        todos: visibleTodosForUser(db, user),
        taskGroups: taskGroups.visible(db, user),
        lateTimeEntryReportsQueued: lateTimeEntryReport ? 1 : 0,
        clientBillableHoursWarning: clientBillableHoursWarningForMove
      });
      return;
    }
    const todoRestoreMatch = url.pathname.match(/^\/api\/todos\/([^/]+)\/restore$/);
    if (todoRestoreMatch && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(todoRestoreMatch[1]);
      const db = await readRequestDb(req);
      const todo = (db.todos || []).find((item) => item.id === id);
      if (!todo || !isTrashedTodo(todo)) {
        sendJson(res, 404, { error: "Opravila v Izbrisano ni ve\u010d ali pa je bilo \u017ee obnovljeno." });
        return;
      }
      if (!canManageTodo(user, todo)) {
        sendJson(res, 403, { error: "Tega opravila ne mores obnoviti." });
        return;
      }
      restoreTrashedTodoGroup(db, todo, user);
      const lateTimeEntryReport = queueLateTimeEntryReport(db, {
        before: null,
        after: (db.todos || []).find((item) => item.id === todo.id),
        user,
        kind: "obnovljen pozni vpis ur"
      });
      await writeDbAsync(db);
      if (lateTimeEntryReport) scheduleLateTimeEntryReportDelivery();
      sendJson(res, 200, { todos: visibleTodosForUser(db, user), deletedTodos: visibleTrashedTodosForUser(db, user), lateTimeEntryReportsQueued: lateTimeEntryReport ? 1 : 0 });
      return;
    }
    if (await handleClientBillingFields(req, res, url)) return;

    const todoChangeNoticeMatch = url.pathname.match(/^\/api\/todos\/([^/]+)\/change-notice(\/seen)?$/);
    if (todoChangeNoticeMatch && req.method === "POST") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(todoChangeNoticeMatch[1]);
      const markingSeen = Boolean(todoChangeNoticeMatch[2]);
      const body = markingSeen ? {} : await readBody(req);
      const db = await readRequestDb(req);
      const todo = (db.todos || []).find((item) => item.id === id);
      if (!todo || isTrashedTodo(todo) || !canManageTodo(user, todo)) {
        sendJson(res, 404, { error: "Opravilo ne obstaja ali ni na voljo." });
        return;
      }
      const assignmentItems = todoAssignmentItems(db, todo);
      let changed = false;
      if (markingSeen) {
        const requestedRecipientId = cleanUserId(url.searchParams.get("recipient") || user.id);
        const recipient = db.users?.[requestedRecipientId];
        if (!recipient || recipient.active === false || (requestedRecipientId !== user.id && user.role !== "boss")) {
          sendJson(res, 403, { error: "Oznako lahko kot prebrano potrdi prejemnik ali šef v njegovem pogledu." });
          return;
        }
        changed = clearTodoChangeNoticesForUser(db, todo, recipient);
      } else {
        if (assignmentItems.some((item) => TIME_ENTRY_TODO_STATUSES.has(String(item.status || "")))) {
          sendJson(res, 409, { error: "Vpisov ur ni mogoče označevati za pregled. Za spremembe ostaneta revizijska zgodovina in poročilo o poznem vpisu." });
          return;
        }
        const lock = todoAssignmentEditLockConflict(db, todo, user, String(body.editLockToken || ""));
        if (lock) {
          sendJson(res, 409, { error: `Opravilo trenutno ureja ${lock.lockedByName || lock.lockedById}.`, lock });
          return;
        }
        for (const assignmentTodo of assignmentItems) {
          assignmentTodo.history = [...(assignmentTodo.history || []), audit(user, "označeno za pregled drugim udeležencem")];
        }
        changed = recordTodoChangeNotices(db, assignmentItems, user, ["manual"], "manual").length > 0;
      }
      if (changed) await writeDbAsync(db);
      sendJson(res, 200, { changed, todos: visibleTodosForUser(db, user) });
      return;
    }
    const historyMatch = url.pathname.match(/^\/api\/todos\/([^/]+)\/history$/);
    if (historyMatch && req.method === "GET") {
      const user = await requireUserForFocusedTodo(req, res);
      if (!user) return;
      if (user.role !== "boss") return sendJson(res, 403, { error: "Zgodovino lahko pregleduje samo šef." });
      const id = decodeURIComponent(historyMatch[1]);
      const before = url.searchParams.get("before");
      if (before !== null && !/^[1-9]\d{0,8}$/.test(before)) {
        return sendJson(res, 400, { error: "Neveljavna stran zgodovine." });
      }
      const limit = 20;
      const source = DATABASE_URL
        ? (await getFocusedPgStore().focusedTodo(id, { includeAttachments: false }))?.todo
        : (await readRequestDb(req)).todos.find(item => item.id === id);
      if (!source || isTrashedTodo(source) || !canManageTodo(user, source)) {
        return sendJson(res, 404, { error: "Opravilo ni na voljo." });
      }
      const items = Array.isArray(source.history) ? source.history : [];
      const end = before === null ? items.length : Number(before);
      const start = Math.max(0, end - limit);
      if (end > items.length || (url.searchParams.has("version") && url.searchParams.get("version") !== String(source.updatedAt || ""))) {
        return sendJson(res, 409, { error: "Opravilo se je spremenilo. Za novejšo zgodovino ga ponovno odpri." });
      }
      return sendJson(res, 200, {
        history: items.slice(start, end), before: start, updatedAt: source.updatedAt || "",
        ...(before === null ? { revisionHistory: normalizeTodoRevisionHistory(source.revisionHistory) } : {})
      });
    }

    const todoMatch = url.pathname.match(/^\/api\/todos\/([^/]+)$/);
    if (todoMatch && req.method === "GET") {
      const id = decodeURIComponent(todoMatch[1]);
      const user = await requireUserForFocusedTodo(req, res);
      if (!user) return;
      if (DATABASE_URL) {
        const targetId = url.searchParams.get("shared") === "1" ? await getPgStore().sharedAssignmentId(id, user) : id;
        const focused = targetId ? await getPgStore().focusedTodo(targetId) : null;
        const source = focused?.todo;
        if (!source || isTrashedTodo(source) || !canManageTodo(user, source)) {
          sendJson(res, 404, { error: "Opravilo ne obstaja ali ni na voljo." });
          return;
        }
        const clientBill = await getPgStore().confirmedClientBillForEvent(todoBillingEventId(source));
        const workerLocked = await getPgStore().hasConfirmedPayrollForTodo(source.id, source.syncUser || source.createdBy);
        const hydrated = hydrateTodoAttachments({ attachments: focused.attachments }, {
          ...source,
          assigneeIds: focused.assigneeIds
        });
        const { completionRequests, history, revisionHistory, changeNotices, ...publicTodo } = hydrated;
        const todo = {
          ...publicTodo,
          changeNotice: todoChangeNoticeForUser(source, user),
          clientSettlement: clientSettlementFromBill(clientBill),
          settlementEdit: settlementEditPolicy(source, user, Boolean(clientBill), workerLocked),
          ...(user.role === "boss" ? { history, revisionHistory } : {})
        };
        sendJson(res, 200, { todo });
        return;
      }
      const db = req.indusDb || await readDbAsync();
      const target = (db.todos || []).find(t => t.id === id);
      const group = target?.assignmentGroupId || id;
      const targetId = url.searchParams.get("shared") === "1"
        ? db.todos.find(t => (t.assignmentGroupId || t.id) === group && !isTrashedTodo(t) && canManageTodo(user, t))?.id : id;
      const todo = visibleTodoForUser(db, user, targetId);
      if (!todo) {
        sendJson(res, 404, { error: "Opravilo ne obstaja ali ni na voljo." });
        return;
      }
      sendJson(res, 200, { todo });
      return;
    }
    if (todoMatch && req.method === "PUT") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(todoMatch[1]);
      const body = await readBody(req);
      const notifyOthers = body.notifyOthers === true;
      const editorWorkContext = String(body.editorWorkContext || "");
      const editLockToken = String(body.editLockToken || "");
      let todo = cleanTodo(body);
      const validation = validateTodo(todo);
      if (validation) {
        sendJson(res, 400, { error: validation });
        return;
      }
      const db = await readRequestDb(req);
      const directClientSettlement = directClientSettlementRequest(body.directClientSettlement);
      const index = db.todos.findIndex((item) => item.id === id);
      if (index < 0) {
        sendJson(res, 404, { error: "Opravilo ne obstaja." });
        return;
      }
      const previousTodo = db.todos[index];
      if (directClientSettlement && confirmedClientBillByEvent(db).has(todoBillingEventId(previousTodo))) {
        sendJson(res, 409, { error: "Ta dogodek je Ĺľe poraÄŤunan s stranko in ga je treba najprej kontrolirano preklicati v obraÄŤunu strank." });
        return;
      }
      if (isTrashedTodo(previousTodo)) {
        sendJson(res, 409, { error: "Opravilo je v Izbrisano. Najprej ga obnovi." });
        return;
      }
      if (!canManageTodo(user, previousTodo)) {
        sendJson(res, 403, { error: "Tega opravila ne moreš spreminjati." });
        return;
      }
      const clientBillLock = clientBillLockForTodos(db, todoAssignmentItems(db, previousTodo));
      if (rejectPayrollTodoChange(db, todoAssignmentItems(db, previousTodo), res)) return;
      if (todoAssignmentItems(db, previousTodo).some(item => TIME_ENTRY_TODO_STATUSES.has(item.status) && !canRecordHoursFor(db, user, item.syncUser))) {
        sendJson(res, 403, { error: "Za tega delavca nimaš dovoljenja za vpis ur." }); return;
      }
      if (clientBillLock) {
        sendJson(res, 403, { error: clientBillEditLockMessage(clientBillLock) });
        return;
      }
      const sourceProject = preserveTimeEntrySourceProject(db, user, todo, previousTodo);
      if (sourceProject.error) {
        sendJson(res, 400, { error: sourceProject.error });
        return;
      }
      todo = sourceProject.todo;
      todo = attachResolvedClient(db, todo, { createAdHoc: true, user });
      const contactSelection = applyTodoClientContactSelection(db, todo, { strict: true });
      if (contactSelection.error) {
        sendJson(res, 400, { error: contactSelection.error });
        return;
      }
      todo = contactSelection.todo;
      const resolvedValidation = validateTodo(todo, { requireClientId: true, db, previousTodo });
      if (resolvedValidation) {
        sendJson(res, 400, { error: resolvedValidation });
        return;
      }
      todo = storeTodoAttachments(db, todo, user, { previousPhotos: previousTodo.photos });
      const previousManualDomain = todoManualOrderDomain(previousTodo);
      const nextManualDomain = todoManualOrderDomain(todo);
      const manualDomainChanged = Boolean(nextManualDomain && previousManualDomain && nextManualDomain !== previousManualDomain);
      const sharedManualBucket = manualDomainChanged
        ? (nextManualDomain === "active" ? "unsorted" : "sorted")
        : todoSharedManualBucket(previousTodo);
      todo = {
        ...todo,
        sharedManualBucket,
        calendarOrder: previousTodo.calendarOrder,
        sharedManualOrder: manualDomainChanged
          ? sharedManualOrderBefore(db, { domain: nextManualDomain, bucket: sharedManualBucket })
          : todoSharedManualOrder(previousTodo)
      };
      const editLock = todoAssignmentEditLockConflict(db, previousTodo, user, editLockToken);
      if (editLock) {
        sendJson(res, 409, { error: `Opravilo trenutno ureja ${editLock.lockedByName || editLock.lockedById}.`, lock: editLock });
        return;
      }
      const baseUpdatedAt = String(body.baseUpdatedAt || "");
      const ownsEditLock = ownsTodoAssignmentEditLock(db, previousTodo, user, editLockToken);
      if (baseUpdatedAt && baseUpdatedAt !== String(previousTodo.updatedAt || "") && !ownsEditLock) {
        sendJson(res, 409, { error: "Opravilo je bilo medtem spremenjeno na drugi napravi." });
        return;
      }
      const assignmentItems = todoAssignmentItems(db, previousTodo);
      // Javni obrazec teh internih tokenov nikoli ne dobi. Ob navadnem
      // shranjevanju jih zato obnovimo iz celotne skupine in jih spodaj
      // prenesemo na morebitne na novo ustvarjene kopije za delavce.
      todo = {
        ...todo,
        completionRequests: todoCompletionRequestsForAssignment(db, previousTodo)
      };
      const currentAssigneeIds = todoAssignmentAssigneeIds(db, previousTodo);
      let assigneeIds;
      if (Array.isArray(body.assigneeIds)) {
        assigneeIds = [...new Set(body.assigneeIds
          .map(cleanUserId)
          .filter((assigneeId) => Boolean(db.users?.[assigneeId]) && db.users[assigneeId].active !== false))];
        if (!assigneeIds.length && !["material", "note"].includes(todo.status)) {
          sendJson(res, 400, { error: "Izberi vsaj enega delavca." });
          return;
        }
      } else {
        const nextAssignee = todoAssigneeForUpdate(user, todo.syncUser, previousTodo.syncUser, db.users);
        assigneeIds = currentAssigneeIds.filter((assigneeId) => assigneeId !== previousTodo.syncUser);
        if (!assigneeIds.includes(nextAssignee)) assigneeIds.push(nextAssignee);
      }

      if (TIME_ENTRY_TODO_STATUSES.has(todo.status) && assigneeIds.some((assigneeId) => !canRecordHoursFor(db, user, assigneeId))) {
        sendJson(res, 403, { error: "Za tega delavca nimaš dovoljenja za vpis ur. Dovoljenja nastavi šef v nastavitvah delavcev." });
        return;
      }
      if (["material", "note"].includes(todo.status)) assigneeIds = [syncUserForRequest(user, todo.syncUser || assigneeIds[0] || previousTodo.syncUser || user.id, previousTodo.syncUser, db.users)];
      if (TIME_ENTRY_TODO_STATUSES.has(todo.status) && assigneeIds.length !== 1) {
        sendJson(res, 400, { error: "Vnos ur se vpisuje posebej za enega delavca." });
        return;
      }
      const assignmentsChanged = [...currentAssigneeIds].sort().join(",") !== [...assigneeIds].sort().join(",");
      const promoteImported = importedTodoWasEdited(previousTodo, todo, { assignmentsChanged });
      const desiredAssignees = new Set(assigneeIds);
      const existingByAssignee = new Map();
      const removedTodos = [];
      for (const item of assignmentItems) {
        const assigneeId = cleanUserId(item.syncUser || item.createdBy);
        if (!desiredAssignees.has(assigneeId) || existingByAssignee.has(assigneeId)) {
          removedTodos.push(item);
        } else {
          existingByAssignee.set(assigneeId, item);
        }
      }
releaseTodoAssignmentEditLock(db, previousTodo, user, editLockToken);
      const assignmentGroupId = previousTodo.assignmentGroupId || crypto.randomUUID();
      const now = new Date().toISOString();
      const sharedPhotos = stampTodoPhotos(todo, user);
      const sharedDriveFiles = stampTodoDriveFiles(todo, user);
      const assigneeNames = assigneeIds.map((assigneeId) => db.users[assigneeId]?.name || assigneeId).join(", ");
      const updatedGroup = [];

      for (const assigneeId of assigneeIds) {
        const existing = existingByAssignee.get(assigneeId);
        if (existing) {
          const isOpenedTodo = existing.id === previousTodo.id;
          const adjusted = todoForUserRole(user, db, existing, {
            ...todo,
            promoteImported,
            syncUser: assigneeId,
            billingHourlyRate: isOpenedTodo ? todo.billingHourlyRate : existing.billingHourlyRate,
            billingKm: isOpenedTodo ? todo.billingKm : existing.billingKm
          });
          const action = assignmentsChanged
            ? `dodelitev spremenjena: ${assigneeNames}`
            : todo.done ? "označeno opravljeno" : "spremenjeno opravilo";
          const updatedTodo = {
            ...existing,
            ...adjusted,
            assignmentGroupId,
            photos: sharedPhotos.map((photo) => ({ ...photo })),
            driveFiles: sharedDriveFiles.map((file) => ({ ...file })),
            syncUser: assigneeId,
            userOrderBuckets: { ...(existing.userOrderBuckets || {}) },
            order: isOpenedTodo ? todo.order : existing.order,
            updatedBy: user.id,
            updatedByName: user.name,
            updatedAt: now,
            history: [...(existing.history || []), audit(user, action)]
          };
          updatedTodo.revisionHistory = appendTodoRevision(existing, updatedTodo, user, action, now);
          updatedGroup.push(updatedTodo);
          continue;
        }

        const assignedTodo = todoForUserRole(user, db, null, {
          ...todo,
          promoteImported,
          syncUser: assigneeId,
          billingHourlyRate: null,
          billingKm: null
        });
        updatedGroup.push({
          id: crypto.randomUUID(),
          ...assignedTodo,
          assignmentGroupId,
          photos: sharedPhotos.map((photo) => ({ ...photo })),
          driveFiles: sharedDriveFiles.map((file) => ({ ...file })),
          syncUser: assigneeId,
          userOrderBuckets: { ...(todo.userOrderBuckets || {}), [assigneeId]: "unsorted" },
          order: todo.order,
          createdBy: previousTodo.createdBy || user.id,
          createdByName: previousTodo.createdByName || user.name,
          createdAt: previousTodo.createdAt || now,
          updatedBy: user.id,
          updatedByName: user.name,
          updatedAt: now,
          history: [...(previousTodo.history || []), audit(user, `dodeljeno uporabniku ${db.users[assigneeId]?.name || assigneeId}`)]
        });
      }

      const oldGroupIds = new Set(assignmentItems.map((item) => item.id));
      db.todos = db.todos.filter((item) => !oldGroupIds.has(item.id));
      db.todos.push(...updatedGroup);
      const updatedOpenedTodo = updatedGroup.find((item) => item.id === previousTodo.id)
        || updatedGroup.find((item) => item.syncUser === previousTodo.syncUser)
        || updatedGroup[0]
        || null;
      if (updatedOpenedTodo) taskGroups.updateMembershipDate(db, previousTodo, updatedOpenedTodo, body.planningDateEdited === true);
      // A normal save stays quiet. When the author explicitly selects the
      // checkbox, send the real fields that changed; an unchanged save is a
      // deliberate "please review" signal and remains a manual marker.
      const notificationFields = todoChangeNoticeFields(previousTodo, updatedOpenedTodo || todo, { assignmentsChanged });
      const notifiedRecipients = notifyOthers
        && !TIME_ENTRY_TODO_STATUSES.has(String(previousTodo.status || ""))
        && !TIME_ENTRY_TODO_STATUSES.has(String((updatedOpenedTodo || todo).status || ""))
        ? recordTodoChangeNotices(
          db,
          updatedGroup,
          user,
          notificationFields.length ? notificationFields : ["manual"],
          "manual",
          now
        )
        : [];
      if (notifiedRecipients.length) {
        for (const assignmentTodo of updatedGroup) {
          assignmentTodo.history = [...(assignmentTodo.history || []), audit(user, "označeno za pregled drugim udeležencem")];
        }
      }
      // A personal change marker is an inbox item, not a warning about the
      // data itself. Saving by the same recipient also consumes it. A boss
      // merely viewing another worker's context must not clear that worker's
      // private marker.
      if (updatedOpenedTodo) clearTodoChangeNoticesForUser(db, updatedOpenedTodo, user);
      const clientBillableHoursWarningForUpdate = clientBillableHoursWarning(assignmentItems, updatedGroup);
      const settlementChange = upsertSettlementCorrections(db, assignmentItems, updatedGroup, user, now);
      if (settlementChange.error) {
        sendJson(res, 409, { error: settlementChange.error });
        return;
      }
      const directSettlement = directClientSettlement
        ? directClientSettlementForTodo(db, updatedOpenedTodo, body.directClientSettlement, user)
        : null;
      if (directSettlement?.error) {
        sendJson(res, 400, { error: directSettlement.error });
        return;
      }
      const lateTimeEntryReport = queueLateTimeEntryReport(db, {
        before: previousTodo,
        after: updatedOpenedTodo,
        user,
        editorWorkContext,
        kind: "spremenjen pozni vpis ur"
      });
      pruneUnusedTodoAttachments(db);
      pruneUnusedAdHocClients(db);
      await writeDbAsync(db);
      releaseTodoAssignmentEditLock(db, previousTodo, user, editLockToken);
      if (lateTimeEntryReport) scheduleLateTimeEntryReportDelivery();
      sendJson(res, 200, {
        todos: visibleTodosForUser(db, user),
        debts: visibleDebtsForUser(db, user),
        taskGroups: taskGroups.visible(db, user),
        lateTimeEntryReportsQueued: lateTimeEntryReport ? 1 : 0,
        clientBillableHoursWarning: clientBillableHoursWarningForUpdate
      });
      return;
    }

    if (todoMatch && req.method === "DELETE") {
      const user = await requireUser(req, res);
      if (!user) return;
      const id = decodeURIComponent(todoMatch[1]);
      const body = await readBody(req);
      const editLockToken = String(body.editLockToken || "");
      const db = await readRequestDb(req);
      const todo = db.todos.find((item) => item.id === id);
      if (!canManageTodo(user, todo)) {
        sendJson(res, 403, { error: "Tega opravila ne moreš izbrisati." });
        return;
      }
      if (isTrashedTodo(todo)) {
        sendJson(res, 200, { todos: visibleTodosForUser(db, user), deletedTodos: visibleTrashedTodosForUser(db, user), taskGroups: taskGroups.visible(db, user) });
        return;
      }
      const editLock = todoAssignmentEditLockConflict(db, todo, user, editLockToken);
      if (editLock) {
        sendJson(res, 409, { error: `Opravilo trenutno ureja ${editLock.lockedByName || editLock.lockedById}.`, lock: editLock });
        return;
      }
      const baseUpdatedAt = String(body.baseUpdatedAt || "");
      const ownsEditLock = ownsTodoAssignmentEditLock(db, todo, user, editLockToken);
      if (baseUpdatedAt && baseUpdatedAt !== String(todo.updatedAt || "") && !ownsEditLock) {
        sendJson(res, 409, { error: "Opravilo je bilo medtem spremenjeno na drugi napravi." });
        return;
      }
      const assignmentItems = todoAssignmentItems(db, todo);
      if (rejectPayrollTodoChange(db, assignmentItems, res)) return;
      const clientBillLock = clientBillLockForTodos(db, assignmentItems);
      if (clientBillLock) {
        sendJson(res, 403, { error: clientBillEditLockMessage(clientBillLock) });
        return;
      }
      releaseTodoAssignmentEditLock(db, todo, user, editLockToken);
      const lateTimeEntryReport = queueLateTimeEntryReport(db, {
        before: todo,
        after: null,
        user,
        kind: "izbrisan pozni vpis ur"
      });
      trashTodoGroup(db, todo, user);
      await writeDbAsync(db);
      releaseTodoAssignmentEditLock(db, todo, user, editLockToken);
      if (lateTimeEntryReport) scheduleLateTimeEntryReportDelivery();
      sendJson(res, 200, { todos: visibleTodosForUser(db, user), deletedTodos: visibleTrashedTodosForUser(db, user), taskGroups: taskGroups.visible(db, user), lateTimeEntryReportsQueued: lateTimeEntryReport ? 1 : 0 });
      return;
    }

    sendJson(res, 404, { error: "API pot ne obstaja." });
  } catch (error) {
    if (error.code === "STALE_SNAPSHOT") {
      sendJson(res, 409, { code: error.code, error: error.message });
      return;
    }
    if (error.code === "ATTACHMENT_UNAVAILABLE" || error.code === "INVALID_IMAGE_EDIT") {
      sendJson(res, error.status, { code: error.code, error: error.message, photoId: error.photoId });
      return;
    }
    if ([400, 413].includes(error.status)) { sendJson(res, error.status, { error: error.message }); return; }
    console.error("API napaka:", error);
    const message = NODE_ENV === "production" ? "Napaka na strežniku." : (error.message || "Napaka na strežniku.");
    sendJson(res, 500, { error: message });
  }
}

async function handleCalendarFeed(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    const db = await readDbAsync();
    const token = url.searchParams.get("token") || "";
    const combined = token === db.calendarFeeds?.bossCombined;
    const worker = Object.entries(db.calendarFeeds || {})
      .find(([id, value]) => id !== "bossCombined" && value === token)?.[0] || "";
    if (!combined && (!worker || !db.users?.[worker] || db.users[worker].active === false)) {
      sendText(res, 403, "Forbidden", "text/plain");
      return;
    }
    sendText(res, 200, buildCalendarIcs(db, {
      userId: worker,
      combined
    }), "text/calendar");
  } catch (error) {
    console.error("Napaka koledarskega feeda:", error);
    const message = NODE_ENV === "production" ? "Napaka na strežniku." : (error.message || "Napaka na strežniku.");
    sendText(res, 500, message, "text/plain");
  }
}

function networkUrls() {
  if (["127.0.0.1", "::1", "localhost"].includes(HOST)) return [];
  try {
    return Object.values(os.networkInterfaces())
      .flat()
      .filter((item) => item && item.family === "IPv4" && !item.internal)
      .map((item) => `http://${item.address}:${PORT}`);
  } catch (error) {
    console.warn(`Omrežnih URL-jev ni bilo mogoče prebrati: ${error.message || error}`);
    return [];
  }
}

function googleConnectionFailure(error) {
  const status = Number(error?.response?.status || error?.code || 0);
  const message = String(error?.response?.data?.error?.message || error?.message || "").toLowerCase();
  return status === 401 || status === 403
    || /invalid_grant|invalid credentials|unauthenticated|login required|token has been expired|invalid token/.test(message);
}

function actionableGoogleDriveError(error) {
  const message = String(error?.message || "");
  if (/^Bojan mora najprej v Nastavitvah povezati Google (Drive|Dokumente)/.test(message)) {
    return { status: 409, code: "google_drive_reconnect_required", error: "Google Drive ni povezan. Kot Bojan ga v Nastavitvah poveži in nato poskusi znova." };
  }
  if (/^Video priloge niso nastavljene:|^Drive mapa za priloge ni nastavljena\./.test(message)) {
    return { status: 503, error: "Mapa Google Drive za priloge in videe ni nastavljena na strežniku." };
  }
  return null;
}
function handleUnexpectedRequestError(error, res) {
  if ([400, 413].includes(error.status) && !res.headersSent) { sendJson(res, error.status, { error: error.message }); return; }
  if (error.code === "STALE_SNAPSHOT" && !res.headersSent) {
    sendJson(res, 409, { code: error.code, error: error.message });
    return;
  }
  console.error("Nepricakovana napaka zahtevka:", error);
  if (!res.headersSent) {
    const actionable = actionableGoogleDriveError(error);
    if (actionable) {
      sendJson(res, actionable.status, { error: actionable.error, code: actionable.code || "" });
      return;
    }
    if (googleConnectionFailure(error)) {
      sendJson(res, 409, { code: "google_drive_reconnect_required", error: "Povezava z Google Drive ni več veljavna. V Nastavitvah jo kot Bojan ponovno poveži in poskusi znova." });
      return;
    }
    sendJson(res, 500, { error: "Napaka na strežniku." });
  } else {
    res.destroy();
  }
}

function runSerializedWork(work) {
  const execution = mutationQueue.then(work);
  mutationQueue = execution.catch((error) => {
    console.error(`Zaporedna sprememba ni uspela: ${error.message || error}`);
  });
  return execution;
}

function runSerializedMutation(req, res) {
  const execution = mutationQueue.then(async () => {
    if (!undoEligibleRequest(req)) return handleApi(req, res);
    // Capture the normalized state before the route reads or mutates it. All
    // mutation routes use this one queue, so the snapshot has a precise,
    // serial position in history.
    const db = await readDbAsync();
    activeUndoCapture = {
      req,
      beforeState: undoBusinessSnapshot(db),
      actor: null,
      recorded: false
    };
    req.indusDb = db;
    try {
      return await handleApi(req, res);
    } finally {
      activeUndoCapture = null;
    }
  });
  mutationQueue = execution.catch((error) => handleUnexpectedRequestError(error, res));
}

function applyRuntimeConfig() {
  MONITOR_INTERVAL_MS = config().monitor.intervalSeconds * 1000;
  DELETED_TODO_RETENTION_DAYS = config().history.trashDays;
  AUDIT_LOG_RETENTION_DAYS = config().history.auditDays;
  AUDIT_LOG_MAX_EVENTS = config().history.auditMaxEvents;
  UNDO_JOURNAL_LIMIT = config().history.undoActions;
  TODO_REVISION_HISTORY_LIMIT = config().history.eventVersions;
  MONITOR_MAX_RSS_MB = config().monitor.maxRssMb;
  MONITOR_DISK_WARNING_PERCENT = config().monitor.diskWarningPercent;
  REPORT_PDF_MAX_TOTAL_BYTES = config().reports.pdfTotalMb * 1048576;
  REPORT_GMAIL_MAX_ATTACHMENT_BYTES = config().reports.gmailAttachmentMb * 1048576;
  REPORT_GMAIL_MAX_TOTAL_BYTES = config().reports.gmailTotalMb * 1048576;
  CLIENT_REPORT_DOWNLOAD_TICKET_TTL_MS = config().reports.downloadTicketMinutes * 60000;
  MAX_VIDEO_BYTES = config().uploads.videoMaxMb * 1048576;
  MAX_TODO_IMAGE_BYTES = config().uploads.imageMaxMb * 1048576;
  TODO_IMAGE_DISPLAY_MAX_SIDE = config().uploads.imageDisplayMaxSide;
  TODO_IMAGE_THUMBNAIL_MAX_SIDE = config().uploads.imageThumbnailMaxSide;
  TODO_IMAGE_PROCESS_TIMEOUT_MS = config().uploads.imageProcessTimeoutSeconds * 1000;
  PENDING_ATTACHMENT_TTL_MS = config().uploads.pendingHours * 3600000;
  ENTRY_EDIT_LOCK_TTL_MS = config().locks.leaseSeconds * 1000;
  TODO_EDIT_LOCK_TTL_MS = config().locks.leaseSeconds * 1000;
  DELETED_TODO_RETENTION_MS = DELETED_TODO_RETENTION_DAYS * 86400000;
  AUDIT_LOG_RETENTION_MS = AUDIT_LOG_RETENTION_DAYS * 86400000;
  if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null; startOperationalMonitor(); }
  googlePlanningCalendar.stop();
  googlePlanningCalendar.start();
}

async function start() {
  await appConfigStore.ensure();
  if (NODE_ENV === "production" && !DATABASE_URL) {
    throw new Error("V produkciji mora biti nastavljen DATABASE_URL.");
  }
  if (DATABASE_URL) {
    await ensurePostgresDb();
    await migratePostgresNormalization();
    console.log("Shranjevanje: Postgres baza prek DATABASE_URL");
  } else {
    ensureDb();
    console.log(`Shranjevanje: lokalna datoteka ${dbFile}`);
  }

  resumableUpload.cleanup().catch(error => console.error("Obnova delov prilog ni uspela:", error.code));
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/api/")) {
      // Media uploads only stage a protected attachment; they do not alter an
      // event until its form is saved. Do not hold the global mutation queue
      // while a large body is streaming or while an image is being converted.
      const streamedMediaUpload = /^\/api\/uploads\/(?:image|video|pdf)\/[a-fA-F0-9-]{36}(?:\?|$)/.test(req.url)
        || req.method === "POST" && (/^\/api\/todos\/(?:video|image|pdf)(?:[/?]|$)/).test(req.url);
      // An edit lock changes only the short-lived in-memory lock map.  It is
      // not an undoable business change and must never wait behind a slow
      // save, image processing, backup or another serialized mutation.
      const todoEditLockRequest = /^\/api\/todos\/[^/?]+\/lock(?:[/?]|$)/.test(req.url);
      // This endpoint only creates a short-lived session-bound download ticket;
      // it does not mutate the database and must not wait behind an unrelated
      // long-running save before the user can share an event.
      const todoSharePdfTicketRequest = /^\/api\/todos\/[^/?]+\/share-pdf-ticket(?:[/?]|$)/.test(req.url);
      const planningCalendarRequest = req.url.startsWith("/api/planning-calendar/")
        || (req.url.startsWith("/api/google/callback") && String(new URL(req.url, "http://localhost").searchParams.get("state") || "").startsWith("planning:"));
      if (streamedMediaUpload || todoEditLockRequest || todoSharePdfTicketRequest || planningCalendarRequest) {
        handleApi(req, res).catch((error) => handleUnexpectedRequestError(error, res));
      } else if (req.method !== "GET" || req.url.startsWith("/api/google/callback")) {
        runSerializedMutation(req, res);
      } else {
        handleApi(req, res).catch((error) => handleUnexpectedRequestError(error, res));
      }
      return;
    }
    if (req.url.startsWith("/calendar.ics")) {
      handleCalendarFeed(req, res).catch((error) => handleUnexpectedRequestError(error, res));
      return;
    }
    serveStatic(req, res);
  });
  // ZIP restore can be large; ordinary API bodies still have their own small limits.
  server.requestTimeout = 15 * 60_000;
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 5_000;
  server.once("close", startAuthMaintenance({
    pruneMemory: pruneAuthMemory,
    pruneStorage: pruneAuthStorage,
    onError: error => console.error("Čiščenje pretečenih sej ni uspelo:", error.code || "napaka")
  }));
  if (OPERATIONAL_MONITOR_ENABLED) startOperationalMonitor();
  if (NODE_ENV === "production" && process.env.DISABLE_GOOGLE_CALENDAR_SYNC !== "true") googlePlanningCalendar.start();

  server.listen(PORT, HOST, () => {
    console.log(`INDUS URE lokalno: http://127.0.0.1:${PORT}`);
    for (const url of networkUrls()) console.log(`Na istem omrežju: ${url}`);
    console.log("Uporabnika: bojan in ibro");
  });

}

// Domain composition; keep transport mutation serialization in this entry point.
const { createUndoService } = require("./undo-service");
const {
  undoBusinessSnapshot,
  undoArrayPatch,
  normalizeUndoJournal,
  undoProtectedAttachmentIds,
  undoEligibleRequest,
  appendUndoJournalForMutation,
  handleUndoJournal
} = createUndoService({
    cleanAuditActorName: (...args) => cleanAuditActorName(...args),
    cleanAuditLogText: (...args) => cleanAuditLogText(...args),
    cleanUserId: (...args) => cleanUserId(...args),
    isUnsafeRequest: (...args) => isUnsafeRequest(...args),
    readBody: (...args) => readBody(...args),
    readRequestDb: (...args) => readRequestDb(...args),
    reconcileTodoArchives: (...args) => reconcileTodoArchives(...args),
    requireUser: (...args) => requireUser(...args),
    scheduleAuditLog: (...args) => scheduleAuditLog(...args),
    sendJson: (...args) => sendJson(...args),
    validTodoAttachmentId: (...args) => validTodoAttachmentId(...args),
    writeDbAsync: (...args) => writeDbAsync(...args),
    moduleValues: {
      get activeUndoCapture() { return activeUndoCapture; },
      set activeUndoCapture(value) { activeUndoCapture = value; },
      get crypto() { return crypto; },
      get UNDO_ARRAY_SNAPSHOT_KEYS() { return UNDO_ARRAY_SNAPSHOT_KEYS; },
      get UNDO_JOURNAL_LIMIT() { return UNDO_JOURNAL_LIMIT; },
      get UNDO_JOURNAL_SCHEMA_VERSION() { return UNDO_JOURNAL_SCHEMA_VERSION; },
      get UNDO_MAX_PATCH_BYTES() { return UNDO_MAX_PATCH_BYTES; },
      get UNDO_VALUE_SNAPSHOT_KEYS() { return UNDO_VALUE_SNAPSHOT_KEYS; },
      get undoSystemLock() { return undoSystemLock; },
      set undoSystemLock(value) { undoSystemLock = value; }
    }
});

const { createSettlementService } = require("./settlement-service");
const {
  signedNumber,
  latestCorrection,
  pendingCorrectionsForTodo,
  upsertSettlementCorrections,
  correctionPayrollLine,
  settleCorrectionsForPayroll,
  settleCorrectionsForClientBill,
  todoBillingEventId,
  todoRequiresClientBilling,
  clientForBilling,
  normalizeClientBill,
  cancelClientBill,
  confirmedClientBillByEvent,
  clientBillLockForTodos,
  clientBillEditLockMessage,
  clientBillCandidates,
  todoDurationHours,
  normalizedClientBillableMinutes,
  todoClientBillableMinutes,
  clientBillableMinutesForTodos,
  clientBillableHoursForTodos,
  clientBillableHoursWarning,
  buildClientBillSnapshot,
  directClientSettlementRequest,
  directClientSettlementForTodo,
  clientSettlementFromBill,
  clientSettlementForTodo,
  reconcileTodoArchives,
  archiveRetentionMonthsForDb,
  archiveRetentionCandidates,
  purgeArchivedTodoGroups,
  archivePayrollTodos,
  handlePayrollList,
  handleSettlements,
  handleClientBillingFields
} = createSettlementService({
    appendTodoRevision: (...args) => appendTodoRevision(...args),
    audit: (...args) => audit(...args),
    buildPayrollSnapshot: (...args) => buildPayrollSnapshot(...args),
    capitalizeTodoText: (...args) => capitalizeTodoText(...args),
    cleanUserId: (...args) => cleanUserId(...args),
    isDateKey: (...args) => isDateKey(...args),
    isTrashedTodo: (...args) => isTrashedTodo(...args),
    managedDriveFilesForTodos: (...args) => managedDriveFilesForTodos(...args),
    nonnegativeNumber: (...args) => nonnegativeNumber(...args),
    normalizePayroll: (...args) => normalizePayroll(...args),
    payrollForUser: (...args) => payrollForUser(...args),
    payrollLineForTodo: (...args) => payrollLineForTodo(...args),
    payrollLockForTodos: (...args) => payrollLockForTodos(...args),
    payrollPeriodEnded: (...args) => payrollPeriodEnded(...args),
    payrollRange: (...args) => payrollRange(...args),
    payrollSequenceError: (...args) => payrollSequenceError(...args),
    payrollWorkerForTodo: (...args) => payrollWorkerForTodo(...args),
    pruneUnusedAdHocClients: (...args) => pruneUnusedAdHocClients(...args),
    pruneUnusedTodoAttachments: (...args) => pruneUnusedTodoAttachments(...args),
    readBody: (...args) => readBody(...args),
    readRequestDb: (...args) => readRequestDb(...args),
    requireUser: (...args) => requireUser(...args),
    sendJson: (...args) => sendJson(...args),
    serverDateKey: (...args) => serverDateKey(...args),
    todoAssignmentEditLockConflict: (...args) => todoAssignmentEditLockConflict(...args),
    todoAssignmentItems: (...args) => todoAssignmentItems(...args),
    todoVehicle: (...args) => todoVehicle(...args),
    visibleTodosForUser: (...args) => visibleTodosForUser(...args),
    writeDbAsync: (...args) => writeDbAsync(...args),
    moduleValues: {
      get CLIENT_BILL_STATUSES() { return CLIENT_BILL_STATUSES; },
      get crypto() { return crypto; }
    }
});

const { createReportService } = require("./report-service");
const {
  workerPayrollXlsxReport,
  workerPayrollXlsxEntries,
  sendWorkerPayrollXlsx,
  clientReportSelection,
  clientReportAttachmentSelection,
  reportPdfDate,
  buildClientReportPdf,
  workerDigestPortalUrl,
  workerDailyDigestSnapshot,
  canReadWorkerDailyReport,
  workerDailyReportFilename,
  workerDailyReportText,
  workerDailyReportHtml,
  buildWorkerDailyReportPdf,
  mimeBase64,
  gmailDraftRaw,
  gmailWorkerDigestDraftRaw,
  gmailWorkerDigestMessageRaw,
  gmailCompletionRequestRaw,
  attachmentContentDisposition,
  handleWorkerReports,
  handleReportDownloads
} = createReportService({
    buildPayrollSnapshot: (...args) => buildPayrollSnapshot(...args),
    canManageTodo: (...args) => canManageTodo(...args),
    cleanUserId: (...args) => cleanUserId(...args),
    clientBillableHoursForTodos: (...args) => clientBillableHoursForTodos(...args),
    clientBillCandidates: (...args) => clientBillCandidates(...args),
    clientForBilling: (...args) => clientForBilling(...args),
    getPgStore: (...args) => getPgStore(...args),
    googleClient: (...args) => googleClient(...args),
    googleDriveOwner: (...args) => googleDriveOwner(...args),
    googleReady: (...args) => googleReady(...args),
    googleWorkspaceTokenAvailable: (...args) => googleWorkspaceTokenAvailable(...args),
    isDateKey: (...args) => isDateKey(...args),
    isTrashedTodo: (...args) => isTrashedTodo(...args),
    latestCorrection: (...args) => latestCorrection(...args),
    normalizePayroll: (...args) => normalizePayroll(...args),
    payrollLineForTodo: (...args) => payrollLineForTodo(...args),
    payrollMinutesForTodo: (...args) => payrollMinutesForTodo(...args),
    payrollRange: (...args) => payrollRange(...args),
    payrollTotals: (...args) => payrollTotals(...args),
    readBody: (...args) => readBody(...args),
    readRequestDb: (...args) => readRequestDb(...args),
    requireUser: (...args) => requireUser(...args),
    securityHeaders: (...args) => securityHeaders(...args),
    sendJson: (...args) => sendJson(...args),
    sessionTokenFromRequest: (...args) => sessionTokenFromRequest(...args),
    sessionTokenHash: (...args) => sessionTokenHash(...args),
    signedNumber: (...args) => signedNumber(...args),
    todoAssignmentItems: (...args) => todoAssignmentItems(...args),
    todoBillingEventId: (...args) => todoBillingEventId(...args),
    todoDurationHours: (...args) => todoDurationHours(...args),
    validEmailAddress: (...args) => validEmailAddress(...args),
    validTodoAttachmentId: (...args) => validTodoAttachmentId(...args),
    withDailyCommuteInPayroll: (...args) => withDailyCommuteInPayroll(...args),
    xlsxDateSerial: (...args) => xlsxDateSerial(...args),
    xlsxSheetXml: (...args) => xlsxSheetXml(...args),
    xlsxTimeSerial: (...args) => xlsxTimeSerial(...args),
    moduleValues: {
      get archiver() { return createZipArchive; },
      get CLIENT_REPORT_DOWNLOAD_TICKET_TTL_MS() { return CLIENT_REPORT_DOWNLOAD_TICKET_TTL_MS; },
      get clientReportDownloadTickets() { return clientReportDownloadTickets; },
      get crypto() { return crypto; },
      get DATABASE_URL() { return DATABASE_URL; },
      get fsp() { return fsp; },
      get GOOGLE_DRIVE_OWNER_EMAIL() { return GOOGLE_DRIVE_OWNER_EMAIL; },
      get MAX_CLIENT_REPORT_DOWNLOAD_TICKETS() { return MAX_CLIENT_REPORT_DOWNLOAD_TICKETS; },
      get path() { return path; },
      get PAYROLL_PAID_TODO_STATUSES() { return PAYROLL_PAID_TODO_STATUSES; },
      get PDFDocument() { return PDFDocument; },
      get PORT() { return PORT; },
      get PUBLIC_BASE_URL() { return PUBLIC_BASE_URL; },
      get REPORT_GMAIL_MAX_ATTACHMENT_BYTES() { return REPORT_GMAIL_MAX_ATTACHMENT_BYTES; },
      get REPORT_GMAIL_MAX_TOTAL_BYTES() { return REPORT_GMAIL_MAX_TOTAL_BYTES; },
      get REPORT_PDF_MAX_TOTAL_BYTES() { return REPORT_PDF_MAX_TOTAL_BYTES; },
      get root() { return root; },
      get todoSharePdfDownloadTickets() { return todoSharePdfDownloadTickets; }
    }
});

const { createAttachmentTransfer } = require("./attachment-transfer");
const {
  pruneUnusedTodoAttachments,
  videoMimeType,
  moveAttachmentFile,
  systemGoogleDriveClient,
  attachmentVisibleToUser,
  handleAttachmentDownload,
  handleAttachmentUpload
} = createAttachmentTransfer({
    attachmentApiUrl: (...args) => attachmentApiUrl(...args),
    canManageTodo: (...args) => canManageTodo(...args),
    getFocusedPgStore: (...args) => getFocusedPgStore(...args),
    getPgStore: (...args) => getPgStore(...args),
    pendingAttachmentMap: (...args) => pendingAttachmentMap(...args),
    readRequestDb: (...args) => readRequestDb(...args),
    requireUser: (...args) => requireUser(...args),
    runSerializedWork: (...args) => runSerializedWork(...args),
    safeRestoreRelativePath: (...args) => safeRestoreRelativePath(...args),
    securityHeaders: (...args) => securityHeaders(...args),
    sendJson: (...args) => sendJson(...args),
    undoProtectedAttachmentIds: (...args) => undoProtectedAttachmentIds(...args),
    validTodoAttachmentId: (...args) => validTodoAttachmentId(...args),
    writeDbAsync: (...args) => writeDbAsync(...args),
    moduleValues: {
      get crypto() { return crypto; },
      get DATABASE_URL() { return DATABASE_URL; },
      get execFileAsync() { return execFileAsync; },
      get fs() { return fs; },
      get fsp() { return fsp; },
      get GOOGLE_CLIENT_ID() { return GOOGLE_CLIENT_ID; },
      get GOOGLE_CLIENT_SECRET() { return GOOGLE_CLIENT_SECRET; },
      get GOOGLE_REDIRECT_URI() { return GOOGLE_REDIRECT_URI; },
      get IMAGE_PROCESSOR() { return IMAGE_PROCESSOR; },
      get MAX_TODO_IMAGE_BYTES() { return MAX_TODO_IMAGE_BYTES; },
      get MAX_VIDEO_BYTES() { return MAX_VIDEO_BYTES; },
      get MAX_PDF_BYTES() { return config().uploads.pdfMaxMb * 1048576; },
      get MEDIA_DIR() { return MEDIA_DIR; },
      get path() { return path; },
      get PENDING_ATTACHMENT_TTL_MS() { return PENDING_ATTACHMENT_TTL_MS; },
      get pipeline() { return pipeline; },
      get TODO_IMAGE_DISPLAY_MAX_SIDE() { return TODO_IMAGE_DISPLAY_MAX_SIDE; },
      get TODO_IMAGE_PROCESS_TIMEOUT_MS() { return TODO_IMAGE_PROCESS_TIMEOUT_MS; },
      get TODO_IMAGE_THUMBNAIL_MAX_SIDE() { return TODO_IMAGE_THUMBNAIL_MAX_SIDE; },
      get Transform() { return Transform; }
    }
});

// Chunks are not event attachments and must not enter the media backup.
// The final stream uses the same content checks, PG lease and serialization
// as a normal upload. Authentication and CSRF were checked for this request.
const resumableUpload = require("./resumable-upload").createResumableUpload({
  directory: path.join(NODE_ENV === "production" && !process.env.DATA_DIR ? "/var/lib/indus-ure" : dataDir, ".upload-parts"),
  maxBytes: kind => config().uploads[kind + "MaxMb"] * 1048576,
  finish: (req, { kind, stream, size }) => {
    req.indusUploadStream = stream;
    req.indusUploadSize = size;
    return handleAttachmentUpload(req, req.indusUploadResponse, { pathname: "/api/todos/" + kind });
  }
});
const calendarSyncStore = createCalendarSyncStore({ databaseUrl: DATABASE_URL, file: path.join(dataDir, "planning-calendar-private.json") });
const googlePlanningCalendar = createGooglePlanningCalendar({
  store: calendarSyncStore, readDb: readDbAsync, baseUrl: PUBLIC_BASE_URL,
  config: () => config().calendar,
  runtimeEnabled: NODE_ENV === "production" && process.env.DISABLE_GOOGLE_CALENDAR_SYNC !== "true",
  deploymentKey: crypto.createHash("sha256").update(DATABASE_URL || dataDir).digest("hex"),
  definitions: TODO_STATUS_DEFINITIONS,
  createApi: tokens => {
    const { google } = require("googleapis");
    return google.calendar({ version: "v3", auth: googleClient(null, tokens), timeout: 10000, retry: false });
  }
});
const handleAbsences = createAbsenceHttp({ requireUser, readRequestDb, readBody, writeDbAsync, sendJson, recordAuditLog });
const handleTaskGroups = createTaskGroupHttp({ requireUser, readRequestDb, readBody, writeDbAsync, sendJson, recordAuditLog,
  sharedManualOrderBefore, prepareGroupSchedule, visibleTodosForUser });
const calendarHttp = createCalendarHttp({
  service: googlePlanningCalendar, requireUser, sendJson, sendText, readBody, googleClient, googleReady,
  ownerEmail: GOOGLE_DRIVE_OWNER_EMAIL, baseUrl: PUBLIC_BASE_URL,
  googleProfile: async auth => (await require("googleapis").google.oauth2({ version: "v2", auth }).userinfo.get()).data
});

if (require.main === module) {
  start().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  installRestoredMedia,
  moveAttachmentFile,
  pruneUnusedTodoAttachments,
  ENTRY_EDIT_LOCK_TTL_MS,
  TODO_EDIT_LOCK_TTL_MS,
  DELETED_TODO_RETENTION_DAYS,
  AUDIT_LOG_RETENTION_DAYS,
  recordAuditLog,
  visibleAuditLogForUser,
  purgeExpiredAuditLog,
  GOOGLE_DRIVE_SCOPE_VERSION,
  INDUS_GOOGLE_APP_ID,
  TODO_STATUS_DEFINITIONS,
  undoArrayPatch,
  SESSION_TTL_MS,
  canRecordHoursFor,
  timeEntryTargetIds,
  normalizeWorkerProfile,
  workerDailyReportSettings,
  shouldSendWorkerDailyReport,
  workerHasBusinessData,
  acquireEntryEditLock,
  acquireTodoEditLock,
  acquireTodoAssignmentEditLock,
  activeEntryEditLock,
  activeTodoEditLock,
  todoAssignmentAssigneeIds,
  cleanTodoChangeNotices,
  todoChangeNoticeForUser,
  todoChangeNoticeFields,
  todoChangeNoticeRecipientIds,
  recordTodoChangeNotices,
  clearTodoChangeNoticesForUser,
  todoAssignmentEditLockConflict,
  ownsTodoAssignmentEditLock,
  todoAssignmentItems,
  isTrashedTodo,
  trashTodoGroup,
  restoreTrashedTodoGroup,
  purgeExpiredTrashedTodoGroups,
  releaseTodoAssignmentEditLock,
  entryEditLockConflict,
  buildCalendarIcs,
  browserBackupState,
  sendBrowserBackup,
  extractBrowserRestoreZip,
  restoredBrowserState,
  buildPayrollSnapshot,
  upsertSettlementCorrections,
  correctionPayrollLine,
  settleCorrectionsForPayroll,
  settleCorrectionsForClientBill,
  pendingCorrectionsForTodo,
  buildClientBillSnapshot,
  todoClientBillableMinutes,
  clientBillableMinutesForTodos,
  clientBillableHoursForTodos,
  clientBillableHoursWarning,
  clientReportSelection,
  clientReportAttachmentSelection,
  attachmentContentDisposition,
  serverRuntimeStatus,
  buildClientReportPdf,
  buildWorkerDailyReportPdf,
  workerDailyDigestSnapshot,
  workerDigestPortalUrl,
  workerDailyReportHtml,
  workerDailyReportText,
  workerDailyReportFilename,
  canReadWorkerDailyReport,
  runDailyWorkerDigest,
  gmailDraftRaw,
  gmailWorkerDigestDraftRaw,
  gmailWorkerDigestMessageRaw,
  gmailLateTimeEntryReportRaw,
  lateTimeEntryReportText,
  lateTimeEntryReportSnapshot,
  shouldQueueLateTimeEntryReport,
  normalizeLateTimeEntryReports,
  normalizeUndoJournal,
  queueLateTimeEntryReport,
  workerDigestRunKey,
  workerDigestRunFor,
  recordWorkerDigestRun,
  normalizeWorkerDigestRuns,
  gmailCompletionRequestRaw,
  cleanTodoCompletionRequests,
  todoCompletionRequestsForAssignment,
  findActiveTodoCompletionRequest,
  cleanTodo,
  archivePayrollTodos,
  cancelClientBill,
  directClientSettlementForTodo,
  clientSettlementForTodo,
  clientBillLockForTodos,
  reconcileTodoArchives,
  archiveRetentionMonthsForDb,
  archiveRetentionCandidates,
  purgeArchivedTodoGroups,
  canManageEntry,
  canManageFinancialEntry,
  canManageTodo,
  todoSharedManualOrder,
  todoSharedManualBucket,
  todoManualOrderDomain,
  sharedManualTodoGroups,
  userCanReorderSharedTodoGroup,
  sharedManualOrderBefore,
  applySharedManualTodoOrder,
  preserveTimeEntrySourceProject,
  sourceTodoForNewEntry,
  defaultHourlyRateForUser,
  importedTodoWasEdited,
  entryForUserRole,
  createSession,
  pruneAuthMemory,
  normalizeDb,
  readDbAsync,
  migratePostgresNormalization,
  attachmentVisibleToUser,
  normalizePayroll,
  payrollForUser,
  payrollSequenceError,
  payrollLockForTodos,
  payrollTotals,
  payrollPeriodEnded,
  payrollMinutesForTodo,
  pruneUnusedAdHocClients,
  cleanClient,
  ajpesRecordToClientDraft,
  searchAjpesPublicRegister,
  validateClient,
  activeClientTodoReferences,
  activeClientEntryReferences,
  clientDeletionBlocker,
  deleteClientIfSafe,
  canDeleteClient,
  applyTodoClientContactSelection,
  todoClientContactSelection,
  applyClientReferenceMigrations,
  releaseEntryEditLock,
  releaseTodoEditLock,
  syncUserForRequest,
  todoAssigneeForUpdate,
  todoAssigneesForRequest,
  revokeSession,
  todoEditLockConflict,
  todoForUserRole,
  sessionForToken,
  sessionTokenHash,
  validTodoAttachmentDataUrl,
  videoMimeType,
  validGoogleDriveId,
  googleDriveFileInfo,
  googleWorkspaceFileInfo,
  cleanTodoDriveFiles,
  validateTodo,
  auditLogCsv,
  workerPayrollXlsxEntries,
  workerPayrollXlsxReport,
  sendWorkerPayrollXlsx,
  visibleDebtsForUser,
  visibleEntriesForUser,
  visibleTodosForUser,
  visibleTodoForUser,
  visibleTrashedTodosForUser,
};
