"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const { formatNotice, sendNotice } = require("../scripts/security-mail");

const owner = "bojan@indus.si";
const env = {
  GOOGLE_DRIVE_OWNER_EMAIL: owner, DATABASE_URL: "postgresql://localhost/test",
  GOOGLE_CLIENT_ID: "test-id", GOOGLE_CLIENT_SECRET: "test-secret", GOOGLE_REDIRECT_URI: "https://example.invalid"
};
const alert = { kind: "alert", critical: 1, high: 1, moderate: 9, low: 0, initial: false };
const approve = { ...alert, kind: "approve", pr: 17, sha: "ab".repeat(20) };

function mocks({ account = owner, tokens = { refresh_token: "unit-test" }, id = "test-message" } = {}) {
  const calls = [];
  let auth;
  const result = { calls };
  class Client {
    async connect() { calls.push("connect"); }
    async query(sql, params) {
      calls.push("query");
      assert.match(sql, /^SELECT \(SELECT data->'google'->'tokens' FROM public\.indus_users WHERE lower\(data->>'email'\) = \$1\) AS tokens$/);
      assert.deepEqual(params, [owner]);
      return { rows: [{ tokens }] };
    }
    async end() { calls.push("close"); }
  }
  class OAuth2 {
    setCredentials(value) { assert.equal(value, tokens); auth = this; }
  }
  result.deps = { Client, google: {
    auth: { OAuth2 },
    drive(args) {
      assert.equal(args.version, "v3");
      assert.equal(args.auth, auth);
      return { about: { get: async input => {
        calls.push("identity");
        assert.deepEqual(input, { fields: "user(emailAddress)" });
        return { data: { user: { emailAddress: account } } };
      } } };
    },
    gmail(args) {
      calls.push("gmail");
      assert.equal(args.version, "v1");
      assert.equal(args.auth, auth);
      return { users: { messages: { send: async (input, options) => {
        calls.push("send");
        assert.equal(input.userId, "me");
        assert.equal(options.retry, false);
        result.message = Buffer.from(input.requestBody.raw, "base64url").toString();
        return { data: { id } };
      } } } };
    }
  } };
  return result;
}

test("approval is a signed-in GitHub merge decision for the exact revision, not a link action", () => {
  const { text } = formatNotice(approve);
  assert.ok(text.includes(approve.sha));
  assert.deepEqual(text.match(/https?:\/\/\S+/g), ["https://github.com/bojanhor/indus-ure/pull/17"]);
  assert.match(text, /Create a merge commit.*Merge pull request.*Confirm merge.*Squash.*Rebase/);
  assert.match(text, /ne pomeni odobritve/);
  assert.match(text, /ne izpolnjuje pogojev/);
  assert.doesNotMatch(text, /zunaj rednega termina/);
  const first = formatNotice({ ...approve, initial: true }).text;
  assert.match(first, /Archiver 8.*ZIP.*XLSX.*qs.*unzipper.*Googlovega/);
  assert.match(first, /enkratno objavo.*varnostni kopiji.*zunaj rednega termina/);
});

test("alerts, failures and rollbacks do not offer approval", () => {
  for (const kind of ["alert", "failed", "rollback"]) {
    const { text } = formatNotice({ ...alert, kind });
    assert.ok(text.includes("https://github.com/bojanhor/indus-ure/security"));
    assert.doesNotMatch(text, /\/pull\/|Confirm merge/);
  }
});

test("only typed notice fields are accepted, before opening the database", async () => {
  const f = mocks();
  for (const patch of [
    { to: "other@example.invalid" }, { url: "https://example.invalid" }, { kind: "constructor" },
    { sha: "abcd" }, { sha: undefined }, { pr: 0 }, { pr: "17" }, { pr: undefined },
    { low: -1 }, { critical: 0.1 }, { high: "3" }, { moderate: null }, { initial: 1 }
  ]) await assert.rejects(sendNotice({ ...approve, ...patch }, env, f.deps));
  assert.deepEqual(f.calls, []);
});

test("no Gmail access if owner configuration, DB credentials or live identity are missing or wrong", async () => {
  for (const email of ["", "other@example.invalid"]) {
    const f = mocks();
    await assert.rejects(sendNotice(alert, { ...env, GOOGLE_DRIVE_OWNER_EMAIL: email }, f.deps));
    assert.deepEqual(f.calls, []);
  }
  const empty = mocks({ tokens: null });
  await assert.rejects(sendNotice(alert, env, empty.deps));
  assert.deepEqual(empty.calls, ["connect", "query", "close"]);
  for (const account of [null, "other@example.invalid"]) {
    const f = mocks({ account });
    await assert.rejects(sendNotice(alert, env, f.deps));
    assert.deepEqual(f.calls, ["connect", "query", "close", "identity"]);
  }
});

test("one owner-only Gmail message after live account verification; success requires a returned id", async () => {
  const f = mocks();
  await sendNotice(approve, env, f.deps);
  assert.deepEqual(f.calls, ["connect", "query", "close", "identity", "gmail", "send"]);
  const [headers, body] = f.message.split("\r\n\r\n");
  assert.deepEqual(headers.split("\r\n").filter(line => /^(From|To|Cc|Bcc):/i.test(line)), ["From: " + owner, "To: " + owner]);
  assert.equal(Buffer.from(body, "base64").toString(), formatNotice(approve).text);
  assert.doesNotMatch(f.message, /unit-test|test-secret/);
  await assert.rejects(sendNotice(alert, env, mocks({ id: " " }).deps), /ni potrjeno/);
});

test("invalid stdin produces only a generic failure message", () => {
  const run = spawnSync(process.execPath, [require.resolve("../scripts/security-mail")], {
    input: "invalid private text", encoding: "utf8", env: { SystemRoot: process.env.SystemRoot }
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr.trim(), "INDUS Ure: pošiljanje varnostnega obvestila ni potrjeno.");
});
