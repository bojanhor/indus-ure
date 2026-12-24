"use strict";
const crypto = require("node:crypto");

const IMAGE_SIGNATURES = {
  png: (buffer) => buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpeg: (buffer) => buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff,
  webp: (buffer) => buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP"
};

function savedAttachmentVisible(db, user, attachmentId, canManageTodo) {
  const contains = item => (item.photos || []).some(photo =>
    photo?.attachmentId === attachmentId || photo?.imageEdit?.source?.attachmentId === attachmentId);
  return (db.todos || []).some(todo => contains(todo) && canManageTodo?.(user, todo))
    || (db.debts || []).some(debt => (user.role === "boss" || debt.person === user.id) && contains(debt));
}

// Attachment validation, metadata, staging ownership and hydration.
// Network authentication and streaming routes are in attachment-transfer.js.
function createAttachmentModel({ MAX_TODO_IMAGE_DATA_LENGTH, MAX_TODO_PDF_DATA_LENGTH, MAX_TODO_ATTACHMENTS_DATA_LENGTH, MAX_TODO_THUMBNAIL_DATA_LENGTH, MAX_TODO_ATTACHMENTS, canManageTodo }) {
// BEGIN preserved attachment model
function validImageDataUrl(value, maxEncodedLength) {
  if (typeof value !== "string" || value.length > maxEncodedLength) return false;
  const match = value.match(/^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return false;
  const type = match[1] === "jpg" ? "jpeg" : match[1];
  try {
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length || !IMAGE_SIGNATURES[type]?.(buffer)) return false;
    return buffer.toString("base64").replace(/=+$/, "") === match[2].replace(/=+$/, "");
  } catch {
    return false;
  }
}

function validPdfDataUrl(value, maxEncodedLength = MAX_TODO_PDF_DATA_LENGTH) {
  if (typeof value !== "string" || value.length > maxEncodedLength) return false;
  const match = value.match(/^data:application\/pdf;base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return false;
  try {
    const buffer = Buffer.from(match[1], "base64");
    if (buffer.length < 5 || buffer.subarray(0, 5).toString("ascii") !== "%PDF-") return false;
    return buffer.toString("base64").replace(/=+$/, "") === match[1].replace(/=+$/, "");
  } catch {
    return false;
  }
}

function validTodoAttachmentDataUrl(value) {
  return validImageDataUrl(value, MAX_TODO_IMAGE_DATA_LENGTH) || validPdfDataUrl(value);
}

function validTodoThumbnailDataUrl(value) {
  return validImageDataUrl(value, MAX_TODO_THUMBNAIL_DATA_LENGTH);
}

function limitTodoAttachmentsData(items) {
  let total = 0;
  return items.filter((item) => {
    const length = String(item.data || "").length;
    if (total + length > MAX_TODO_ATTACHMENTS_DATA_LENGTH) return false;
    total += length;
    return true;
  });
}

function validTodoAttachmentId(value) {
  return /^[a-f0-9]{64}$/.test(String(value || ""));
}

function validGoogleDriveId(value) {
  return /^[A-Za-z0-9_-]{10,200}$/.test(String(value || ""));
}

function googleDriveFileInfo(value) {
  try {
    const url = new URL(String(value || "").trim());
    if (url.protocol !== "https:") return null;
    if (url.hostname === "docs.google.com") {
      const match = url.pathname.match(/^\/(document|spreadsheets)\/d\/([A-Za-z0-9_-]{10,200})(?:\/|$)/);
      if (!match) return null;
      return {
        kind: match[1] === "document" ? "document" : "spreadsheet",
        fileId: match[2],
        url: url.toString()
      };
    }
    if (url.hostname === "drive.google.com") {
      const direct = url.pathname.match(/^\/file\/d\/([A-Za-z0-9_-]{10,200})(?:\/|$)/);
      const fileId = direct?.[1] || (url.pathname === "/open" ? url.searchParams.get("id") : "");
      if (!validGoogleDriveId(fileId)) return null;
      return { kind: "video", fileId, url: url.toString() };
    }
    return null;
  } catch {
    return null;
  }
}

// Kept for callers that deliberately accept only a Google Doc or Sheet pasted by a user.
function googleWorkspaceFileInfo(value) {
  const info = googleDriveFileInfo(value);
  return info?.kind === "video" ? null : info;
}

function googleDriveDefaultName(kind) {
  if (kind === "spreadsheet") return "Google Preglednica";
  if (kind === "video") return "Video";
  return "Google Dokument";
}

function cleanTodoDriveFiles(items) {
  const seen = new Set();
  return (Array.isArray(items) ? items : []).map((item) => {
    const info = googleWorkspaceFileInfo(item?.url);
    if (!info || seen.has(info.fileId)) return null;
    seen.add(info.fileId);
    return {
      id: String(item?.id || crypto.randomUUID()).slice(0, 100),
      kind: info.kind,
      fileId: info.fileId,
      url: info.url,
      name: String(item?.name || googleDriveDefaultName(info.kind)).trim().slice(0, 180),
      mimeType: "",
      managed: false,
      ownerEmail: "",
      createdBy: String(item?.createdBy || "").slice(0, 100),
      createdByName: String(item?.createdByName || "").slice(0, 120),
      createdAt: String(item?.createdAt || new Date().toISOString()).slice(0, 40)
    };
  }).filter(Boolean).slice(0, 12);
}
function stampTodoDriveFiles(todo, user) {
  return (todo.driveFiles || []).map((file) => ({
    ...file,
    createdBy: file.createdBy || user.id,
    createdByName: file.createdByName || user.name,
    createdAt: file.createdAt || new Date().toISOString()
  }));
}

function todoAttachmentContentId(data) {
  const encoded = String(data || "").split(",", 2)[1] || "";
  const bytes = Buffer.from(encoded, "base64");
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function pendingAttachmentMap(db) {
  if (!db.settings || typeof db.settings !== "object" || Array.isArray(db.settings)) db.settings = {};
  const source = db.settings.pendingAttachments && typeof db.settings.pendingAttachments === "object"
    ? db.settings.pendingAttachments
    : {};
  const now = Date.now();
  const pending = {};
  for (const [id, value] of Object.entries(source)) {
    if (!validTodoAttachmentId(id)) continue;
    // Older snapshots stored only a single lease with no upload ID.
    const active = (Array.isArray(value) ? value : [value])
      .filter(item => item && Number(item.expiresAt) > now && item.userId)
      .map(item => ({ uploadId: String(item.uploadId || ""), userId: String(item.userId), expiresAt: Number(item.expiresAt) }));
    if (active.length) pending[id] = active;
  }
  db.settings.pendingAttachments = pending;
  return pending;
}

// The rendered photo is still the downloadable attachment. The editable
// source is private to the same task and is never exported in its place.
function invalidImageEdit(photo, message, status = 400) {
  throw Object.assign(new Error(message), { status, code: "INVALID_IMAGE_EDIT", photoId: String(photo.id || "") });
}

function cleanImageEdit(photo, budget) {
  const edit = photo.imageEdit;
  const fail = () => invalidImageEdit(photo, "Podatki za urejanje fotografije niso veljavni. Spremembe niso bile shranjene.");
  const integer = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
  const length = v => Number.isFinite(v) && v > 0 && v <= 32768;
  const coordinate = v => Number.isFinite(v) && Math.abs(v) <= 65536;
  const { version, source, width, height, turn, crop, items } = edit;
  if (version !== 1 || !source || !integer(width, 1, 32768) || !integer(height, 1, 32768)
    || !integer(turn, 0, 3) || !crop || !Array.isArray(items)) fail();
  const w = turn % 2 ? height : width, h = turn % 2 ? width : height;
  if (!integer(crop.x, 0, w - 1) || !integer(crop.y, 0, h - 1)
    || !integer(crop.w, 1, w - crop.x) || !integer(crop.h, 1, h - crop.y)) fail();
  if (items.length > 200) invalidImageEdit(photo, "Na fotografiji je lahko največ 200 oznak.", 413);
  if (source.data) {
    if (!validImageDataUrl(source.data, MAX_TODO_IMAGE_DATA_LENGTH)) fail();
    budget.sourceBytes += source.data.length;
    if (budget.sourceBytes > MAX_TODO_ATTACHMENTS_DATA_LENGTH) invalidImageEdit(photo, "Izvirniki fotografij so skupaj preveliki.", 413);
  } else if (typeof source.attachmentId !== "string" || !validTodoAttachmentId(source.attachmentId)
    || (source.uploadId != null && typeof source.uploadId !== "string")) fail();
  const ids = new Set();
  let totalPoints = 0;
  const cleaned = items.map(item => {
    if (!item || typeof item.id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item.id)
      || ids.has(item.id) || typeof item.color !== "string" || !/^#[0-9a-f]{6}$/i.test(item.color)
      || !length(item.size) || item.size > 2048) fail();
    const { id, type, color, size, x, y, x1, y1, x2, y2 } = item;
    ids.add(id);
    const base = { id, type, color, size };
    if (type === "text") {
      const { text, rotation, background, maxWidth } = item;
      if (!coordinate(x) || !coordinate(y) || typeof text !== "string" || text.length > 500 || text.includes("\0")
        || !Number.isFinite(rotation) || Math.abs(rotation) > 36000 || typeof background !== "boolean"
        || (maxWidth !== undefined && !length(maxWidth))) fail();
      return { ...base, x, y, text, rotation, background, ...(maxWidth !== undefined ? { maxWidth } : {}) };
    }
    if (type === "number") {
      if (!coordinate(x) || !coordinate(y) || !integer(item.number, 1, 999)) fail();
      return { ...base, x, y, number: item.number };
    }
    if (type === "pen" || type === "marker") {
      if (!Array.isArray(item.points) || !item.points.length) fail();
      totalPoints += item.points.length;
      if (totalPoints > 20000) invalidImageEdit(photo, "Poteze na fotografiji imajo skupaj več kot 20.000 točk.", 413);
      return { ...base, points: item.points.map(point => {
        if (!coordinate(point?.x) || !coordinate(point?.y)) fail();
        return { x: point.x, y: point.y };
      }) };
    }
    if (!["arrow", "rect", "circle"].includes(type) || ![x1, y1, x2, y2].every(coordinate)) fail();
    return { ...base, x1, y1, x2, y2 };
  });
  const result = { version, width, height, turn, crop: { x: crop.x, y: crop.y, w: crop.w, h: crop.h }, items: cleaned };
  // Count the persisted form (including its 64-character hash), not the
  // potentially large source data URL. Keep the aggregate within Undo's cap.
  const bytes = Buffer.byteLength(JSON.stringify({ ...result, source: { attachmentId: "0".repeat(64) } })) + 1;
  budget.editBytes += bytes;
  if (bytes > 1024 ** 2 || budget.editBytes >= 4 * 1024 ** 2) invalidImageEdit(photo, "Podatki za urejanje fotografij so preveliki.", 413);
  return result;
}

function storeTodoAttachments(db, todo, user = {}, { normalizing = false, previousPhotos = [] } = {}) {
  if (!db.attachments || typeof db.attachments !== "object" || Array.isArray(db.attachments)) db.attachments = {};
  // Reading existing records must neither consume a pending upload nor
  // invalidate a saved reference to the same file, regardless of its owner.
  const pending = normalizing ? null : pendingAttachmentMap(db);
  const consumed = new Set();
  const input = (todo.photos || []).slice(0, MAX_TODO_ATTACHMENTS).filter(Boolean);
  const inline = new Set(input.filter(photo => photo.data && validTodoAttachmentDataUrl(photo.data)));
  const edits = new Map(), budget = { editBytes: 0, sourceBytes: 0 };
  function authorize(item, photo, imageOnly) {
    const id = String(item.attachmentId || "");
    if (inline.has(item)) {
      if (imageOnly && !item.data.startsWith("data:image/")) invalidImageEdit(photo, "Oznake so dovoljene samo na slikah.");
      // Editing a staged image replaces its contents with a local JPEG.
      // Finish only this form's grant for the superseded source.
      if (item.uploadId && validTodoAttachmentId(id)) {
        const source = pending[id]?.find(entry => entry.userId === user.id && entry.uploadId === item.uploadId);
        if (source) consumed.add(source);
      }
      return;
    }
    const stored = validTodoAttachmentId(id) && db.attachments[id];
    if (stored?.storageKey || stored?.data) {
      const own = (pending[id] || []).filter(entry => entry.userId === user.id);
      const lease = item.uploadId && own.find(entry => entry.uploadId === item.uploadId);
      // Offline requests may replay after a previous write already committed.
      const saved = !lease && savedAttachmentVisible(db, user, id, canManageTodo);
      const legacy = !item.uploadId && !saved && own.length === 1;
      if (lease || saved || legacy) {
        const mimeType = stored.mimeType || String(stored.data || "").match(/^data:([^;,]+)/)?.[1];
        if (imageOnly && !/^image\/(?:png|jpe?g|webp)$/.test(mimeType)) invalidImageEdit(photo, "Oznake so dovoljene samo na slikah.");
        if (lease || legacy) consumed.add(lease || own[0]);
        return;
      }
    }
    const name = String(photo.name || "priloga").slice(0, 120);
    throw Object.assign(new Error(`Priloga »${name}« ni več na voljo. Izberi jo znova. Spremembe niso bile shranjene.`),
      { status: 400, code: "ATTACHMENT_UNAVAILABLE", photoId: String(photo.id || "") });
  }
  // Authorize both sides of every edit before writing either one. An
  // inaccessible original must not consume any other upload in the batch.
  if (!normalizing) for (const photo of input) {
    authorize(photo, photo, photo.imageEdit != null);
    if (photo.imageEdit != null) {
      const edit = cleanImageEdit(photo, budget);
      const source = photo.imageEdit.source;
      if (source.data) inline.add(source);
      authorize(source, photo, true);
      edits.set(photo, edit);
    }
  }
  function storeInline(data, photo) {
    const id = todoAttachmentContentId(data);
    if (!db.attachments[id]) {
      db.attachments[id] = {
        id, data, thumbnailData: "",
        createdBy: photo.createdBy || user.id || "system",
        createdByName: photo.createdByName || user.name || "",
        createdAt: photo.createdAt || new Date().toISOString()
      };
    }
    return id;
  }
  const photos = input.map((photo) => {
    const thumbnailData = String(photo.thumbnailData || "");
    const requestedAttachmentId = String(photo.attachmentId || "");
    let attachmentId = validTodoAttachmentId(requestedAttachmentId) ? requestedAttachmentId : "";
    if (inline.has(photo)) attachmentId = storeInline(photo.data, photo);
    if (!attachmentId) return null;
    let imageEdit;
    if (normalizing) {
      imageEdit = photo.imageEdit;
    } else if (edits.has(photo)) {
      const source = photo.imageEdit.source;
      const sourceId = inline.has(source) ? storeInline(source.data, photo) : source.attachmentId;
      imageEdit = { ...edits.get(photo), source: { attachmentId: sourceId } };
    } else if (!photo.data) {
      // Older clients may only send the caption and the existing file ID.
      imageEdit = previousPhotos.find(old => old.id === photo.id && old.attachmentId === attachmentId)?.imageEdit;
    }
    if (validTodoThumbnailDataUrl(thumbnailData) && db.attachments[attachmentId] && !db.attachments[attachmentId].thumbnailData) {
      db.attachments[attachmentId].thumbnailData = thumbnailData;
    }
    return {
      id: photo.id || crypto.randomUUID(),
      attachmentId,
      ...(imageEdit ? { imageEdit } : {}),
      name: String(photo.name || "priloga").slice(0, 120),
      comment: String(photo.comment || "").trim().slice(0, 500),
      createdBy: photo.createdBy || user.id || "system",
      createdByName: photo.createdByName || user.name || "",
      createdAt: photo.createdAt || new Date().toISOString()
    };
  }).filter(Boolean).slice(0, MAX_TODO_ATTACHMENTS);
  if (consumed.size) for (const id of Object.keys(pending)) {
    pending[id] = pending[id].filter(lease => !consumed.has(lease));
    if (!pending[id].length) delete pending[id];
  }
  return { ...todo, photos };
}

function attachmentApiUrl(attachmentId, thumbnail = false) {
  return `/api/attachments/${encodeURIComponent(attachmentId)}${thumbnail ? "/thumbnail" : ""}`;
}

function hydrateTodoAttachments(db, todo) {
  return {
    ...todo,
    photos: (todo.photos || []).map((photo) => {
      const attachment = db.attachments?.[photo.attachmentId] || {};
      const originalData = String(attachment.data || "");
      const hasOriginal = Boolean(attachment.storageKey || originalData);
      const hasThumbnail = Boolean(attachment.thumbnailKey || attachment.thumbnailData);
      const dataMimeType = (originalData.match(/^data:([^;,]+)[;,]/i) || [])[1] || "";
      return {
        ...photo,
        // The bootstrap response intentionally contains metadata only. Media is
        // fetched from the protected attachment route after the user explicitly
        // opens it, so opening a task or report never downloads all its files.
        data: "",
        thumbnailData: "",
        url: hasOriginal ? attachmentApiUrl(photo.attachmentId) : "",
        thumbnailUrl: hasThumbnail ? attachmentApiUrl(photo.attachmentId, true) : "",
        mimeType: String(attachment.mimeType || photo.mimeType || dataMimeType || "")
      };
    }).filter((photo) => Boolean(photo.url))
  };
}
// END preserved attachment model
  return { validImageDataUrl, validPdfDataUrl, validTodoAttachmentDataUrl, validTodoThumbnailDataUrl, limitTodoAttachmentsData, validTodoAttachmentId, validGoogleDriveId, googleDriveFileInfo, googleWorkspaceFileInfo, googleDriveDefaultName, cleanTodoDriveFiles, stampTodoDriveFiles, todoAttachmentContentId, pendingAttachmentMap, storeTodoAttachments, attachmentApiUrl, hydrateTodoAttachments };
}

module.exports = { createAttachmentModel, IMAGE_SIGNATURES, savedAttachmentVisible };
