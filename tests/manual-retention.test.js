"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");

const source = fs.readFileSync(path.join(__dirname, "../deploy/indus-ure-local-dump"), "utf8").replace(/\r\n/g, "\n");

test("manual dumps require a locked, isolated, successful restore before publishing and rotating", () => {
  const steps = ["flock -xn", "mktemp -d", "pg_dump --host=", "initdb ", "listen_addresses=",
    "current_setting('data_directory')", "pg_restore --no-owner", "FROM pg_tables", 'check_pair ".$name"',
    'mv -T -- "$work" "$name"', 'check_pair "$name"', 'rm -- "$dir/database.dump.sha256"'];
  let at = -1;
  for (const step of steps) {
    const index = source.indexOf(step);
    assert.ok(index > at, step);
    at = index;
  }
  assert.match(source, /env -i .*PGHOST="\$work" PGPORT=55439/);
  assert.match(source, /--auth-local=peer --auth-host=reject/);
  assert.match(source, /pg_restore .*--exit-on-error/);
  assert.match(source, /^keep=7$/m);
});

// Exercise the real retention code with private dummy files, never run pg_dump
// or access /var/backups. Requires GNU Bash, stat and sha256sum on Linux.
const posix = { skip: process.platform !== "linux" };
function fixture(t) {
  const start = source.indexOf("shopt -s nullglob dotglob");
  assert.notEqual(start, -1);
  const retention = source.slice(start);
  assert.doesNotMatch(retention, /\/var\/|pg_dump|pg_ctl|rm -rf/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ure-retention-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const names = Array.from({ length: 8 }, (_, i) => `indus-ure-20270101T012345.00000000${i}Z-ab12CD34`);
  const pending = "." + names[7];
  for (const folder of [...names.slice(0, 7), pending]) {
    const root = path.join(dir, folder);
    fs.mkdirSync(root, { mode: 0o700 });
    const content = Buffer.from("test " + folder);
    fs.writeFileSync(path.join(root, "database.dump"), content, { mode: 0o600 });
    const hash = createHash("sha256").update(content).digest("hex");
    fs.writeFileSync(path.join(root, "database.dump.sha256"), hash + "  database.dump\n", { mode: 0o600 });
  }
  const run = () => spawnSync("/bin/bash", ["-c", [
    "set -euo pipefail", "umask 077", "base=$PWD", "keep=7", "name=$1", 'work="$base/.$name"', retention
  ].join("\n"), "qa", names[7]], { cwd: dir, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, encoding: "utf8" });
  return { dir, names, run, pending };
}

test("an eighth verified manual dump rotates only the oldest managed pair", posix, t => {
  const { dir, names, run } = fixture(t);
  const legacy = ["prior-repair.dump", "indus-ure-20260701T012345Z-abcdefgh", ".orphan"];
  for (const name of legacy) fs.writeFileSync(path.join(dir, name), "protected");
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(dir).sort(), [...names.slice(1), ...legacy].sort());
});

for (const issue of ["damaged survivor", "linked victim", "unexpected extra file", "invalid pending checksum"]) {
  test("manual retention preserves every old pair on " + issue, posix, t => {
    const { dir, names, run, pending } = fixture(t);
    const victim = path.join(dir, names[0], "database.dump");
    if (issue === "damaged survivor") fs.appendFileSync(path.join(dir, names[6], "database.dump"), "bad");
    if (issue === "linked victim") {
      fs.renameSync(victim, path.join(dir, "outside"));
      fs.symlinkSync(path.join(dir, "outside"), victim);
    }
    if (issue === "unexpected extra file") fs.writeFileSync(path.join(dir, names[0], "unknown"), "protected");
    if (issue === "invalid pending checksum") fs.writeFileSync(path.join(dir, pending, "database.dump.sha256"), "malformed");
    const before = fs.readdirSync(dir).sort();
    const result = run();
    assert.notEqual(result.status, 0);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
    assert.ok(fs.existsSync(victim));
  });
}
