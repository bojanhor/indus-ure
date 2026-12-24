"use strict";

const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const CHUNK_LIMIT = 4 * 1024 * 1024;
const OWN_FILE = /^part-([a-f0-9]{64})\.(json|writing|bin)$/;
const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const digest = value => createHash("sha256").update(value).digest("hex");
const fail = (status, error, offset) => ({ status, body: offset === undefined ? { error } : { error, offset } });
const conflict = offset => fail(409, "Nadaljuj od zadnjega potrjenega dela priloge.", offset);
const noFollow = constants.O_NOFOLLOW || 0;

function describe(req, kind, limit) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.headers["content-range"] || "");
  if (!match) return fail(400, "Manjka obseg prenosa.");
  const [start, end, size] = match.slice(1).map(Number);
  const length = end - start + 1;
  if (![start, end, size].every(Number.isSafeInteger) || end < start || end >= size) {
    return fail(400, "Neveljaven obseg prenosa.");
  }
  if (length > CHUNK_LIMIT || !Number.isSafeInteger(limit) || size > limit) {
    return fail(413, "Priloga ali njen del je prevelik.");
  }
  const declared = req.headers["content-length"];
  if (declared !== undefined && String(declared) !== String(length)) {
    return fail(400, "Velikost dela priloge se ne ujema.");
  }
  const name = req.headers["x-indus-file-name"];
  let decoded;
  try { decoded = decodeURIComponent(name || ""); } catch { decoded = ""; }
  if (!decoded.trim() || decoded.length > 512 || /[\x00-\x1f\x7f/\\]/.test(decoded)) {
    return fail(400, "Neveljavno ime priloge.");
  }
  const type = String(req.headers["content-type"] || "").toLowerCase();
  if (kind === "pdf" ? type !== "application/pdf"
    : !/^(?:image|video)\/[a-z\d.+-]+$/.test(type) || !type.startsWith(kind + "/")) {
    return fail(415, "Vrsta priloge se ne ujema s prenosom.");
  }
  return { name, type, start, size, length };
}

// Read at most one chunk, never the entire file. A disconnected browser
// cannot advance the accepted offset, even with no Content-Length header.
async function readChunk(req, length) {
  const buffer = Buffer.alloc(length);
  let count = 0;
  try {
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      const bytes = typeof part === "string" ? Buffer.from(part) : part;
      if (count + bytes.length > length) return null;
      buffer.set(bytes, count);
      count += bytes.length;
    }
  } catch {
    return null;
  }
  return count === length && !req.aborted && req.complete !== false ? buffer : null;
}

// One instance per private staging directory. The caller authenticates each
// request, checks CSRF and runs the normal validation/storage path in finish.
function createResumableUpload({
  directory, maxBytes, finish, now = Date.now, ttlMs = 12 * 3600000,
  maxPerUser = 8, maxTotal = 64, maxReservedBytes = 2 * 1024 ** 3,
  maxConcurrent = 8, maxRecords = 4096, cleanupIntervalMs = 15 * 60000,
  onCleanupError = error => console.error("Čiščenje delov prilog ni uspelo:", error.code)
}) {
  const sessions = new Map();
  const busy = new Set();
  const file = (key, ext) => path.join(directory, "part-" + key + "." + ext);
  let ready, timer;
  let receiving = 0;

  async function remove(key) {
    await fs.rm(file(key, "bin"), { force: true });
    await fs.rm(file(key, "json"), { force: true });
    sessions.delete(key);
  }

  async function commit(key, session) {
    // Replace the small checkpoint only after the data is durable. A crash
    // between the two writes leaves an uncommitted tail, never a false offset.
    const temp = file(key, "writing");
    await fs.writeFile(temp, JSON.stringify(session), { mode: 0o600, flag: "wx", flush: true });
    await fs.rename(temp, file(key, "json"));
    sessions.set(key, session);
  }

  async function recover() {
    sessions.clear();
    await fs.mkdir(directory, { mode: 0o700, recursive: true });
    const files = (await fs.readdir(directory, { withFileTypes: true }))
      .filter(entry => entry.isFile() && OWN_FILE.test(entry.name));
    for (const entry of files) {
      const [, key, ext] = OWN_FILE.exec(entry.name);
      if (ext !== "json") continue;
      const metadata = file(key, "json");
      const data = file(key, "bin");
      const stat = await fs.stat(metadata);
      let session;
      if (stat.size < 65536) {
        const raw = await fs.readFile(metadata, "utf8");
        try { session = JSON.parse(raw); } catch { /* incomplete checkpoint */ }
      }
      if (!session || !(session.expiresAt > now()) || !Number.isSafeInteger(session.offset)
        || !Number.isSafeInteger(session.size) || session.offset <= 0 || session.offset > session.size
        || Boolean(session.photo) !== (session.offset === session.size)) {
        await remove(key);
        continue;
      }
      if (!session.photo) {
        const info = await fs.lstat(data).catch(error => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (!info?.isFile() || info.size < session.offset) {
          await remove(key);
          continue;
        }
        if (info.size > session.offset) await fs.truncate(data, session.offset);
      }
      sessions.set(key, session);
    }
    for (const entry of files) {
      const [, key, ext] = OWN_FILE.exec(entry.name);
      if (ext === "writing" || (ext === "bin" && (!sessions.has(key) || sessions.get(key).photo))) {
        await fs.rm(file(key, ext), { force: true });
      }
    }
  }

  function initialize() {
    if (!ready) {
      ready = recover().catch(error => { ready = null; throw error; });
      if (cleanupIntervalMs && !timer) {
        timer = setInterval(() => cleanup().catch(onCleanupError), cleanupIntervalMs);
        timer.unref();
      }
    }
    return ready;
  }

  async function cleanup() {
    await initialize();
    for (const [key, session] of sessions) {
      if (busy.has(key) || session.expiresAt > now()) continue;
      busy.add(key);
      try { await remove(key); } finally { busy.delete(key); }
    }
  }

  function canReserve(owner, size) {
    // Include completed receipts in the metadata cap, not in the file budget.
    if (sessions.size >= maxRecords) return false;
    // Reserve the entire declared size up front so active uploads can finish.
    let count = 0, owned = 0, total = size;
    for (const item of sessions.values()) {
      if (item.photo) continue;
      count++;
      if (item.owner === owner) owned++;
      total += item.size;
    }
    return count < maxTotal && owned < maxPerUser && total <= maxReservedBytes;
  }

  async function append(key, bytes, offset) {
    const flags = constants.O_RDWR | noFollow | (offset ? 0 : constants.O_CREAT | constants.O_EXCL);
    const handle = await fs.open(file(key, "bin"), flags, 0o600);
    try {
      if ((await handle.stat()).size !== offset) throw new Error("Neskladen obseg prenosa.");
      let position = 0;
      while (position < bytes.length) {
        const result = await handle.write(bytes, position, bytes.length - position, offset + position);
        if (!result.bytesWritten) throw new Error("Zapis dela priloge ni uspel.");
        position += result.bytesWritten;
      }
      await handle.sync();
    } finally { await handle.close(); }
  }

  async function saveChunk(req, key, session, bytes, hash) {
    const { offset, size, kind } = session;
    const next = { ...session, lastStart: offset, hash, offset: offset + bytes.length };
    try {
      await append(key, bytes, offset);
      if (next.offset === size) {
        const handle = await fs.open(file(key, "bin"), constants.O_RDONLY | noFollow);
        const stream = handle.createReadStream();
        try {
          const result = await finish(req, { kind, stream, size });
          if (!result?.photo) throw new Error("Manjka potrdilo o naloženi prilogi.");
          // Only the small receipt is needed if the final HTTP reply is lost.
          const { data, thumbnailData, ...photo } = result.photo;
          next.photo = photo;
        } finally {
          stream.destroy();
          await handle.close();
        }
      }
      next.expiresAt = Math.min(now() + ttlMs, next.photo?.uploadExpiresAt || Infinity);
      await commit(key, next);
    } catch (error) {
      // Retrying the final POST must remain possible if conversion or the
      // database failed: do not advertise offset=size without a receipt.
      await fs.rm(file(key, "writing"), { force: true });
      const invalid = [400, 413, 415, 422].includes(error.status);
      if (!offset || invalid) await remove(key);
      else {
        const handle = await fs.open(file(key, "bin"), constants.O_WRONLY | noFollow);
        try { await handle.truncate(offset); } finally { await handle.close(); }
      }
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 503;
      return fail(status, invalid ? error.message : "Prenosa ni bilo mogoče dokončati. Poskusi znova.", invalid ? 0 : offset);
    }
    if (next.photo) {
      await fs.rm(file(key, "bin"), { force: true }).catch(onCleanupError);
      return { status: 201, body: { photo: next.photo } };
    }
    return { status: 200, body: { offset: next.offset } };
  }

  async function post(req, key, owner, kind, current) {
    const range = describe(req, kind, maxBytes(kind));
    if (range.status) return range;
    const { type, name, size, start, length } = range;
    if (current && (current.kind !== kind || current.size !== size || current.name !== name || current.type !== type)) {
      return fail(409, "Podatki o prilogi so se spremenili. Začni nov prenos.", current.offset);
    }
    const offset = current?.offset || 0;
    const replay = current && start === current.lastStart && start + length === offset;
    if (!replay && (start !== offset || current?.photo)) return conflict(offset);
    if (!current) {
      if (!canReserve(owner, size)) {
        await cleanup();
        if (!canReserve(owner, size)) return fail(429, "Preveč prenosov. Končaj prejšnje priloge ali poskusi pozneje.");
      }
      current = { type, name, kind, owner, size, offset, expiresAt: now() + ttlMs };
      sessions.set(key, current);
    }
    const bytes = await readChunk(req, length);
    if (!bytes) {
      if (!offset) sessions.delete(key);
      return fail(400, "Del priloge ni bil prejet v celoti.", offset);
    }
    const hash = digest(bytes);
    if (replay) {
      if (current.hash !== hash) return conflict(offset);
      return { status: 200, body: current.photo ? { photo: current.photo } : { offset } };
    }
    return saveChunk(req, key, current, bytes, hash);
  }

  async function upload(req, { userId, kind, transferId }) {
    if (!userId || !UUID.test(transferId) || !["image", "pdf", "video"].includes(kind)) {
      return fail(400, "Neveljaven prenos priloge.");
    }
    const owner = digest(String(userId));
    const key = digest(owner + ":" + transferId.toLowerCase());
    await initialize();
    if (busy.has(key)) {
      const current = sessions.get(key);
      if (req.method === "GET" && current?.kind === kind && !current.photo && current.expiresAt > now()) {
        return { status: 200, body: { offset: current.offset } };
      }
      return conflict(current?.offset || 0);
    }
    if (!["GET", "DELETE", "POST"].includes(req.method)) return fail(405, "Nepodprta metoda.");
    const writing = req.method === "POST";
    if (writing && receiving >= maxConcurrent) return fail(429, "Preveč sočasnih prenosov.");
    if (writing) receiving++;
    busy.add(key);
    try {
      let current = sessions.get(key);
      if (current && current.expiresAt <= now()) {
        await remove(key);
        current = null;
      }
      if (writing) return await post(req, key, owner, kind, current);
      if (!current || current.kind !== kind) return fail(404, "Prenos priloge ni na voljo.");
      if (req.method === "DELETE") {
        await remove(key);
        return { status: 200, body: { cancelled: true } };
      }
      return { status: 200, body: current.photo ? { photo: current.photo } : { offset: current.offset } };
    } finally {
      if (writing) receiving--;
      busy.delete(key);
    }
  }

  upload.cleanup = cleanup;
  upload.close = () => clearInterval(timer);
  return upload;
}

module.exports = { createResumableUpload };
