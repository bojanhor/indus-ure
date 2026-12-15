"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { isWindow, validPull, validCommit, validFiles, trustedRun } = require("../scripts/security-merge");

const base = "a".repeat(40);
const head = "b".repeat(40);
const bot = { login: "dependabot[bot]", id: 49699333 };
const lookalike = { ...bot, id: 123 };
const repo = { full_name: "bojanhor/indus-ure" };
const other = { full_name: "other/indus-ure" };
const pr = {
  user: bot, number: 12, state: "open", draft: false, commits: 1, changed_files: 1,
  base: { ref: "main", sha: base, repo },
  head: { ref: "dependabot/npm_and_yarn/pg-8.0.1", sha: head, repo }
};
const commit = {
  sha: head, parents: [{ sha: base }], author: bot, committer: bot,
  commit: { verification: { verified: true, reason: "valid" } }
};

test("merge uses Ljubljana local time including daylight saving and excludes Friday", () => {
  for (const [iso, expected] of [
    ["2026-07-06T06:59:59Z", false], ["2026-07-06T07:00:00Z", true],
    ["2026-07-09T12:59:59Z", true], ["2026-07-09T13:00:00Z", false],
    ["2026-12-15T07:59:59Z", false], ["2026-12-15T08:00:00Z", true],
    ["2026-12-17T13:59:59Z", true], ["2026-12-17T14:00:00Z", false],
    ["2026-12-18T10:00:00Z", false], ["2026-12-19T10:00:00Z", false], ["2026-12-20T10:00:00Z", false]
  ]) assert.equal(isWindow(new Date(iso)), expected, iso);
});

test("only open single-commit Dependabot npm PRs in Ure from current main qualify", () => {
  assert.equal(validPull(pr, base), true);
  for (const change of [
    { user: lookalike }, { user: { ...bot, login: "other" } }, { draft: true }, { state: "closed" },
    { commits: 2 }, { changed_files: 3 }, { base: { ...pr.base, ref: "dev" } },
    { base: { ...pr.base, sha: "c".repeat(40) } }, { base: { ...pr.base, repo: other } },
    { head: { ...pr.head, repo: other } }, { head: { ...pr.head, ref: "feature" } },
    { head: { ...pr.head, sha: "main" } }
  ]) assert.equal(validPull({ ...pr, ...change }, base), false, JSON.stringify(change));
});

test("bot PR ownership alone is insufficient: require signed, unedited bot commit with exact parent", () => {
  assert.equal(validCommit(commit, base, head), true);
  const webFlow = { login: "web-flow", id: 19864447 };
  assert.equal(validCommit({ ...commit, committer: webFlow }, base, head), true);
  for (const change of [
    { author: lookalike }, { committer: lookalike }, { committer: { ...webFlow, id: 123 } },
    { sha: base }, { parents: [{ sha: head }] }, { parents: [{ sha: base }, { sha: head }] },
    { commit: { verification: { verified: false, reason: "valid" } } },
    { commit: { verification: { verified: true, reason: "unknown_key" } } }, { commit: {} }
  ]) assert.equal(validCommit({ ...commit, ...change }, base, head), false, JSON.stringify(change));
});

test("only modifications to the root npm lock and optionally the manifest are allowed", () => {
  const lock = { filename: "package-lock.json", status: "modified" };
  const manifest = { ...lock, filename: "package.json" };
  assert.equal(validFiles([lock]), true);
  assert.equal(validFiles([manifest, lock]), true);
  for (const files of [[], [manifest], [lock, lock], [{ ...lock, status: "renamed" }],
    [{ ...lock, status: "removed" }], [lock, { ...manifest, status: "added" }]]) assert.equal(validFiles(files), false);
  for (const filename of [".npmrc", "scripts/security-update.js", "sub/package.json", ".github/workflows/ure-security-tests.yml"]) {
    assert.equal(validFiles([lock, { ...lock, filename }]), false);
  }
});

const green = { status: "completed", conclusion: "success" };
const workflow = { id: 35, path: ".github/workflows/ure-security-tests.yml", state: "active" };
const run = {
  ...green, id: 1234, event: "pull_request", workflow_id: workflow.id, path: workflow.path,
  head_sha: head, repository: repo, head_repository: repo, actor: bot, pull_requests: [pr]
};
const job = { ...green, name: "security-tests", run_id: run.id, steps: [green, green] };

// No network or tokens. Match the exact endpoints so branch-based lookups,
// success-only filtering or an accidental write also fail the tests.
function check({ wf = workflow, runs = [run], count = runs.length, jobs = [job] } = {}) {
  return trustedRun(async (route, body) => {
    assert.equal(body, undefined);
    if (route === "/actions/workflows/ure-security-tests.yml") return wf;
    if (route === "/actions/workflows/35/runs?event=pull_request&head_sha=" + head + "&per_page=100") {
      return { total_count: count, workflow_runs: runs };
    }
    if (route === "/actions/runs/1234/jobs?filter=latest&per_page=100") return { total_count: jobs.length, jobs };
    assert.fail("Unexpected GitHub request: " + route);
  }, head, pr.number);
}

test("successful run must belong to the exact workflow, repository, PR, bot and revision", async () => {
  assert.equal(await check(), true);
  assert.equal(await check({ wf: { ...workflow, state: "disabled_manually" } }), false);
  for (const change of [
    { workflow_id: 38 }, { event: "workflow_dispatch" }, { actor: lookalike }, { head_sha: base },
    { path: "other.yml" }, { head_repository: other }, { repository: other }, { pull_requests: [] },
    { pull_requests: [{ ...pr, number: 2 }] }, { pull_requests: [{ ...pr, head: { sha: base } }] }
  ]) assert.equal(await check({ runs: [{ ...run, ...change }] }), false, JSON.stringify(change));
});

test("missing, partial, errored or superseded test evidence never grants permission", async () => {
  assert.equal(await check({ runs: [] }), false);
  assert.equal(await check({ count: 101 }), false);
  for (const change of [{ conclusion: "failure" }, { conclusion: "skipped" }, { conclusion: "cancelled" }, { status: "in_progress" }]) {
    const newer = { ...run, ...change, id: run.id + 1 };
    assert.equal(await check({ runs: [run, newer] }), false);
    assert.equal(await check({ runs: [newer, run] }), false);
  }
  await assert.rejects(trustedRun(async () => { throw new Error("offline"); }, head, pr.number), /offline/);
});

test("green workflow cannot hide a skipped, wrong, missing or failed job or step", async () => {
  assert.equal(await check({ jobs: [] }), false);
  assert.equal(await check({ jobs: [job, job] }), false);
  for (const change of [
    { name: "other" }, { run_id: 123 }, { conclusion: "skipped" }, { status: "queued" },
    { steps: [] }, { steps: [green, { ...green, conclusion: "skipped" }] },
    { steps: [{ ...green, conclusion: "failure" }] }
  ]) assert.equal(await check({ jobs: [{ ...job, ...change }] }), false, JSON.stringify(change));
});
