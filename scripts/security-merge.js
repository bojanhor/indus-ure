"use strict";

// Only run on trusted main. The unprivileged pull_request workflow tests the
// proposed code; this job downloads two immutable JSON blobs, never PR code.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");

const REPO = "bojanhor/indus-ure";
const WORKFLOW = "ure-security-tests.yml";
const FILES = ["package.json", "package-lock.json"];
const sha = value => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
const id = value => Number.isSafeInteger(value) && value > 0;
const bot = user => user?.id === 49699333 && user.login === "dependabot[bot]";
const success = item => item?.status === "completed" && item.conclusion === "success";

function isWindow(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Ljubljana", weekday: "short", hour: "2-digit", hourCycle: "h23"
  }).formatToParts(date);
  const { weekday, hour } = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return ["Mon", "Tue", "Wed", "Thu"].includes(weekday) && Number(hour) >= 9 && Number(hour) < 15;
}

function validPull(pr, base) {
  return sha(base) && id(pr?.number) && pr.state === "open" && pr.draft === false && bot(pr.user)
    && pr.base?.repo?.full_name === REPO && pr.base.ref === "main" && pr.base.sha === base
    && pr.head?.repo?.full_name === REPO && sha(pr.head.sha) && pr.head.sha !== base
    && typeof pr.head.ref === "string" && pr.head.ref.startsWith("dependabot/npm_and_yarn/")
    && pr.commits === 1 && [1, 2].includes(pr.changed_files);
}

function validCommit(commit, base, head) {
  return sha(base) && sha(head) && head !== base && commit?.sha === head
    && Array.isArray(commit.parents) && commit.parents.length === 1 && commit.parents[0]?.sha === base
    && bot(commit.author) && (bot(commit.committer)
      || (commit.committer?.login === "web-flow" && commit.committer.id === 19864447))
    && commit.commit?.verification?.verified === true && commit.commit.verification.reason === "valid";
}

function validFiles(files) {
  return Array.isArray(files) && [1, 2].includes(files.length)
    && files.every(file => file?.status === "modified" && FILES.includes(file.filename))
    && new Set(files.map(file => file.filename)).size === files.length
    && files.some(file => file.filename === "package-lock.json");
}

function validRun(run, head, number, workflowId) {
  return sha(head) && id(number) && id(workflowId) && id(run?.id) && run.workflow_id === workflowId
    && run.path === ".github/workflows/" + WORKFLOW && run.event === "pull_request"
    && run.head_sha === head && run.repository?.full_name === REPO && run.head_repository?.full_name === REPO
    && success(run) && bot(run.actor) && Array.isArray(run.pull_requests)
    && run.pull_requests.some(pr => pr?.number === number && pr.head?.sha === head && pr.base?.ref === "main");
}

function validJobs(jobs, runId) {
  return id(runId) && Array.isArray(jobs) && jobs.length === 1 && jobs[0]?.run_id === runId
    && jobs[0].name === "security-tests" && success(jobs[0])
    && Array.isArray(jobs[0].steps) && jobs[0].steps.length > 0 && jobs[0].steps.every(success);
}

// Also usable by the separate read-only deployment verifier. A newer failed,
// running, skipped or incomplete run must never fall back to an old green run.
async function trustedRun(api, head, number) {
  if (!sha(head) || !id(number)) return false;
  const workflow = await api("/actions/workflows/" + WORKFLOW);
  if (!id(workflow?.id) || workflow.state !== "active" || workflow.path !== ".github/workflows/" + WORKFLOW) return false;
  const result = await api("/actions/workflows/" + workflow.id + "/runs?event=pull_request&head_sha=" + head + "&per_page=100");
  if (!Array.isArray(result?.workflow_runs) || result.total_count !== result.workflow_runs.length || !result.total_count
      || !result.workflow_runs.every(run => id(run?.id))) return false;
  const latest = result.workflow_runs.reduce((a, b) => a.id > b.id ? a : b);
  if (!validRun(latest, head, number, workflow.id)) return false;
  const jobs = await api("/actions/runs/" + latest.id + "/jobs?filter=latest&per_page=100");
  return jobs?.total_count === 1 && validJobs(jobs.jobs, latest.id);
}

function github(token) {
  return async (route, body) => {
    const response = await fetch("https://api.github.com/repos/" + REPO + route, {
      method: body ? "PUT" : "GET", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json",
        "content-type": "application/json", "x-github-api-version": "2022-11-28" },
      body: body && JSON.stringify(body)
    });
    if (!response.ok) throw new Error("GitHub request failed");
    return response.json();
  };
}

async function manifests(api, commit, dir) {
  const tree = commit.commit.tree.sha;
  if (!sha(tree)) throw new Error("Invalid tree");
  const root = await api("/git/trees/" + tree);
  if (root.sha !== tree || root.truncated !== false) throw new Error("Incomplete tree");
  fs.mkdirSync(dir);
  for (const name of FILES) {
    const entry = root.tree.find(item => item.path === name);
    if (entry?.mode !== "100644" || entry.type !== "blob" || !sha(entry.sha) || !id(entry.size)
        || entry.size > 1024 * 1024) throw new Error("Invalid manifest entry");
    const blob = await api("/git/blobs/" + entry.sha);
    if (blob.encoding !== "base64" || blob.sha !== entry.sha) throw new Error("Invalid blob");
    const bytes = Buffer.from(blob.content, "base64");
    const digest = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
    if (bytes.length !== entry.size || digest !== entry.sha) throw new Error("Invalid bytes");
    JSON.parse(bytes.toString("utf8"));
    fs.writeFileSync(path.join(dir, name), bytes, { flag: "wx" });
  }
}

async function eligible(api, base, candidate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ure-dependency-review-"));
  try {
    const before = path.join(dir, "base");
    const after = path.join(dir, "candidate");
    await manifests(api, base, before);
    await manifests(api, candidate, after);
    return require("./security-update").assess(before, after)?.eligible === true;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const token = process.env.GH_TOKEN;
  delete process.env.GH_TOKEN; // No GitHub token in child processes used by assess().
  const base = process.env.GITHUB_SHA;
  if (!token || !sha(base) || process.env.GITHUB_REPOSITORY !== REPO || process.env.GITHUB_REF !== "refs/heads/main"
      || !["schedule", "workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME)) throw new Error("Untrusted context");
  if (!isWindow()) return console.log("Outside the Ljubljana update window.");
  const api = github(token);
  const current = await api("/commits/main");
  if (current.sha !== base) throw new Error("Main has changed");
  const open = await api("/pulls?state=open&base=main&per_page=100");
  for (const summary of open) {
    if (!bot(summary.user) || !id(summary.number)) continue;
    const route = "/pulls/" + summary.number;
    const pr = await api(route);
    if (!validPull(pr, base) || pr.number !== summary.number) continue;
    const head = pr.head.sha;
    const commit = await api("/commits/" + head);
    if (!validCommit(commit, base, head) || !validFiles(commit.files) || pr.changed_files !== commit.files.length) continue;
    if (!await trustedRun(api, head, pr.number) || !await eligible(api, current, commit)) continue;

    // The merge API pins head but does not support a base CAS. Recheck both
    // immediately and rely on strict up-to-date branch protection on main.
    const fresh = await api(route);
    if (!validPull(fresh, base) || fresh.number !== pr.number || fresh.head.sha !== head
        || fresh.mergeable !== true || fresh.mergeable_state !== "clean"
        || (await api("/git/ref/heads/main")).object?.sha !== base || !isWindow()) return;
    const result = await api(route + "/merge", { sha: head, merge_method: "merge" });
    if (result.merged !== true || !sha(result.sha)) throw new Error("Not merged");
    console.log("Merged eligible security PR #" + pr.number + ".");
    return;
  }
  console.log("No eligible signed security patch.");
}

module.exports = { isWindow, validPull, validCommit, validFiles, validRun, validJobs, trustedRun };
if (require.main === module) main().catch(() => {
  console.error("Security merge stopped; inspect the PR and its test status.");
  process.exitCode = 1;
});
