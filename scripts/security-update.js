"use strict";
// Runs on the trusted base, not from a dependency branch. No npm hooks, no
// forced upgrades, no install from git/file URLs and no approval via flags.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { isDeepStrictEqual: same } = require("node:util");
const registry = "https://registry.npmjs.org/";
const names = ["critical","high","moderate","low"];
const allowed = new Set(["pg","pdfkit","pdfjs-dist","archiver","nodemailer","qs","gaxios","googleapis","googleapis-common","minimatch","glob","cross-spawn"]);
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
const readPair = dir => ({ pkg: read(dir, "package.json"), lock: read(dir, "package-lock.json") });

function npm(dir, args) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot:process.env.SystemRoot,
    USERPROFILE:process.env.USERPROFILE, LOCALAPPDATA:process.env.LOCALAPPDATA,
    TEMP:process.env.TEMP, TMP:process.env.TMP, NPM_CONFIG_USERCONFIG:process.platform === "win32" ? "NUL" : "/dev/null" };
  const flags = ["--ignore-scripts","--no-fund","--registry="+registry,"--fetch-retries=1","--fetch-timeout=30000"];
  const exe = process.platform === "win32" ? process.execPath : "npm";
  const prefix = process.platform === "win32" ? [path.join(path.dirname(process.execPath),"node_modules/npm/bin/npm-cli.js")] : [];
  const result = spawnSync(exe, [...prefix, ...args, ...flags], { cwd:dir, env, timeout:180000, maxBuffer:8*1024*1024, encoding:"utf8" });
  if (result.error || !(result.status === 0 || (args[0] === "audit" && result.status === 1)))
    throw Error("npm " + args[0] + " failed or timed out");
  return result.stdout;
}
function audit(dir) {
  const data = JSON.parse(npm(dir, ["audit","--package-lock-only","--omit=dev","--json"]));
  const counts = data.metadata?.vulnerabilities;
  if (data.auditReportVersion !== 2 || data.error || !data.vulnerabilities || !counts ||
      !names.every(n=>Number.isSafeInteger(counts[n]) && counts[n]>=0) ||
      Object.keys(data.vulnerabilities).length !== counts.total ||
      !Number.isSafeInteger(data.metadata.dependencies?.prod) || data.metadata.dependencies.prod < 1)
    throw Error("Missing or incomplete npm audit");
  return {counts:Object.fromEntries(names.map(k=>[k,counts[k]])), findings:data.vulnerabilities};
}
function patch(old, next) {
  const re = /^([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  const a = re.exec(old), b = re.exec(next);
  return !!a && !!b && a[1] === b[1] && a[2] === b[2] && +b[3] > +a[3];
}
function inspect(before, after) {
  const a=before.lock, b=after.lock;
  if (a.lockfileVersion !== 3 || !a.packages?.[""] || !b.packages?.[""] ||
      !same({...a,packages:null},{...b,packages:null}) ||
      !same(Object.keys(a.packages).sort(),Object.keys(b.packages).sort())) return "graph";
  const pkg=structuredClone(before.pkg), root=structuredClone(a.packages[""]);
  const changes = [];
  for (const [key,x] of Object.entries(a.packages)) {
    const y=b.packages[key];
    if (!key || same(x,y)) continue;
    const name=key.split("node_modules/").pop();
    if (!allowed.has(name) || x.dev || x.link || x.hasInstallScript || !patch(x.version,y.version)) return "manual";
    if (y.resolved !== registry+name+"/-/"+name+"-"+y.version+".tgz" ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(y.integrity) || x.integrity===y.integrity ||
        !same({...x,version:y.version,resolved:y.resolved,integrity:y.integrity},y)) return "metadata";
    changes.push({name,key,version:y.version,integrity:y.integrity});
    if (key === "node_modules/"+name && pkg.dependencies[name] !== after.pkg.dependencies?.[name]) {
      const prefix = /^([~^]?)/.exec(pkg.dependencies[name])[1];
      if (pkg.dependencies[name] !== prefix+x.version || after.pkg.dependencies[name] !== prefix+y.version) return "manifest";
      pkg.dependencies[name] = root.dependencies[name] = prefix+y.version;
    }
  }
  if (!same(pkg,after.pkg) || !same(root,b.packages[""])) return "manifest";
  return changes.length && new Set(changes.map(c=>c.name)).size===1 ? changes : "batch";
}
function decision(changes, old, updated) {
  if (typeof changes==="string") return {eligible:false,reason:changes};
  const known = Object.keys(old.findings);
  if (!changes.every(c=>old.findings[c.name]?.nodes?.includes(c.key)) ||
      Object.keys(updated.findings).some(n=>!known.includes(n)) ||
      changes.some(c=>updated.findings[c.name]) ||
      names.some(level=>updated.counts[level]>old.counts[level]))
    return {eligible:false,reason:"audit"};
  const issues = findings => Object.values(findings).flatMap(f=>f.via.filter(v=>typeof v==="object").map(v=>v.source));
  const prev = issues(old.findings);
  if (!prev.length || issues(updated.findings).some(id=>!id || !prev.includes(id))) return {eligible:false,reason:"advisory"};
  return {eligible:true,reason:"security-patch"};
}
function assess(base, candidate) {
  const changes=inspect(readPair(base),readPair(candidate));
  if (typeof changes==="string") return {eligible:false,reason:changes};
  const result=decision(changes,audit(base),audit(candidate));
  if (result.eligible) for (const c of changes) {
    const dist=JSON.parse(npm(base,["view",c.name+"@"+c.version,"dist.integrity","--json"]));
    if (dist!==c.integrity) return {eligible:false,reason:"integrity"};
  }
  return result;
}
function summary(report) {
  return {...report.counts,packages:Object.keys(report.findings).sort()};
}
function main([cmd,...args]) {
  const dir=process.cwd();
  if (cmd==="report" && args.length===1) return console.log(JSON.stringify(summary(audit(args[0]))));
  if (cmd==="assess" && args.length===2) return console.log(JSON.stringify(assess(...args)));
  if (cmd==="scan" || cmd==="verify") {
    const report=audit(dir);
    console.log(JSON.stringify(summary(report)));
    if (cmd==="verify" && Object.keys(report.findings).length) process.exitCode=1;
    return;
  }
  // Manual proposals are explicit version choices; the output is still
  // subject to review, CI, backup and the same release gate as a bot PR.
  if (cmd==="prepare" && args.length) {
    const before=audit(dir);
    console.log("Before",JSON.stringify(summary(before)));
    const {pkg}=readPair(dir);
    for(const spec of args) {
      const match=/^([a-z0-9.-]+(?:\/[a-z0-9.-]+)?)=(\d+\.\d+\.\d+)$/.exec(spec);
      if (!match) throw Error("Invalid proposal");
      const [,key,version]=match;
      if (Object.hasOwn(pkg.dependencies,key)) pkg.dependencies[key]=(pkg.dependencies[key].startsWith("^")?"^":"")+version;
      else if (key==="qs") pkg.overrides.qs=version;
      else if (key==="googleapis-common/gaxios") pkg.overrides["googleapis-common"]={gaxios:version};
      else if (key==="readdir-glob/minimatch") pkg.overrides["readdir-glob"]={minimatch:version};
      else throw Error("Unknown dependency");
    }
    fs.writeFileSync("package.json",JSON.stringify(pkg,null,2)+"\n");
    npm(dir,["install","--package-lock-only","--no-audit"]);
    const after=audit(dir);
    console.log("After",JSON.stringify(summary(after)));
    if (Object.keys(after.findings).length) process.exitCode=1;
    return;
  }
  throw Error("Use scan, verify, assess BASE CANDIDATE or prepare name=version ...");
}
if(require.main===module) main(process.argv.slice(2));
module.exports={audit,inspect,decision,assess,patch};
