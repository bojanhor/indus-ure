"use strict";

function pruneExpiredSessions(sessions, now = Date.now()) {
  let removed = 0;
  for (const [hash, session] of Object.entries(sessions || {})) {
    if (!session || Number(session.expiresAt) <= now) {
      delete sessions[hash];
      removed++;
    }
  }
  return removed;
}

// The business snapshot intentionally never loads expired sessions. Reaping
// them separately therefore cannot change its CAS revision or undo history.
// Both cutoffs have existing indexes. Limit each pass and never wait behind
// another writer to remove a row; the next pass picks up anything skipped.
async function prunePostgresAuth(pool) {
  const sessions = await pool.query(`
    with expired as (
      select token_hash from indus_sessions where expires_at <= now()
      order by expires_at limit 1000 for update skip locked
    )
    delete from indus_sessions s using expired
    where s.token_hash = expired.token_hash and s.expires_at <= now()`);
  return { sessions: sessions.rowCount, attempts: await prunePostgresAccessAttempts(pool) };
}

async function prunePostgresAccessAttempts(pool) {
  const attempts = await pool.query(`
    with expired as (
      select id from indus_access_attempts where created_at < now() - interval '180 days'
      order by created_at limit 1000 for update skip locked
    )
    delete from indus_access_attempts a using expired
    where a.id = expired.id and a.created_at < now() - interval '180 days'`);
  return attempts.rowCount;
}

// Runs even on an idle server with the operational monitor disabled. Do not
// queue additional passes if the store or the JSON mutation queue is busy.
function startAuthMaintenance({ pruneMemory, pruneStorage, onError }) {
  let pending = false;
  async function sweep() {
    if (pending) return;
    pending = true;
    try { await pruneStorage(); }
    catch (error) { onError(error); }
    finally { pending = false; }
  }
  const memory = setInterval(pruneMemory, 60_000);
  const storage = setInterval(sweep, 10 * 60_000);
  memory.unref();
  storage.unref();
  void sweep();
  return () => { clearInterval(memory); clearInterval(storage); };
}

module.exports = { pruneExpiredSessions, prunePostgresAuth, prunePostgresAccessAttempts, startAuthMaintenance };
