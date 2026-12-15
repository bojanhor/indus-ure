"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { readSecurityAlerts } = require("../outputs/security-status");

const now = Date.parse("2026-12-15T12:00:00Z");
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ure-status-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "status.json");
  return async status => {
    if (status !== undefined) {
      await fs.writeFile(file, typeof status === "string" ? status : JSON.stringify({
        checkedAt: new Date(now).toISOString(), state: "ok", critical: 0, high: 0, moderate: 2, low: 1, ...status
      }));
    }
    return readSecurityAlerts(file, now);
  };
}

test("security status is opt-in; low priority and in-progress updates are quiet", async t => {
  assert.deepEqual(await readSecurityAlerts(undefined), []);
  assert.deepEqual(await readSecurityAlerts(""), []);
  const check = await fixture(t);
  for (const state of ["ok", "pending", "blocked", "testing"]) assert.deepEqual(await check({ state }), []);
  assert.deepEqual(await check({ state: "testing", critical: 1 }), []);
  assert.deepEqual(await check({ checkedAt: "2026-12-14T13:00:00+01:00" }), []);
  assert.equal((await check({ checkedAt: "2026-12-14T11:59:59Z" }))[0].code, "security-scan-stale");
});

test("security alerts prioritize failures and keep critical escalation distinct from high", async t => {
  const check = await fixture(t);
  for (const [status, code, severity] of [
    [{ state: "failed", checkedAt: null }, "security-scan-failed", "warning"],
    [{ state: "deploy-failed" }, "security-deploy-failed", "critical"],
    [{ state: "rolled-back" }, "security-deploy-rollback", "critical"],
    [{ state: "pending", high: 1 }, "security-review-high", "warning"],
    [{ state: "blocked", critical: 1, high: 1 }, "security-review-critical", "critical"]
  ]) {
    const result = await check({ ...status, error: "PRIVATE-DATA" });
    assert.deepEqual(result.map(issue => [issue.code, issue.severity]), [[code, severity]]);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE-DATA/);
  }
});

test("missing, oversized and invalid status all produce the same safe notification", async t => {
  const check = await fixture(t);
  const missing = await check();
  assert.equal(missing[0].code, "security-status-unavailable");
  assert.doesNotMatch(JSON.stringify(missing), /status\.json/);
  for (const status of [
    "{PRIVATE-DATA", { state: "PRIVATE-DATA" }, { checkedAt: "2026-12-16T12:00:00Z" },
    { checkedAt: null }, { critical: -1 }, { high: "1" }, { low: 0.1 }, { message: "x".repeat(4096) }
  ]) assert.deepEqual(await check(status), missing);
});
