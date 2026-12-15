"use strict";
// Installed separately, root-owned. Only GitHub's public READ API is needed
// on the host. A merge to main alone is never permission to execute code.
const fs=require("node:fs");
const path=require("node:path");
const {spawnSync}=require("node:child_process");
const {createHash}=require("node:crypto");
const {validPull,validCommit,validFiles,trustedRun,isWindow}=require("./security-merge");
const repo="bojanhor/indus-ure", base="/opt/indus-ure", data="/var/lib/indus-ure-security";
const hex=x=>typeof x==="string" && /^[a-f0-9]{40}$/.test(x);
const live=()=>path.basename(fs.realpathSync(base+"/current"));
const stamp=()=>new Date().toISOString();
const zero={critical:0,high:0,moderate:0,low:0};
const files=["package.json","package-lock.json"];
function requireOk(value,why) { if(!value) throw Error(why); }
function write(name,object,mode=0o600) {
  const file=data+"/"+name;
  fs.writeFileSync(file+".new", JSON.stringify(object)+"\n",{mode});
  fs.renameSync(file+".new",file);
}
function read(name) {
  return fs.existsSync(data+"/"+name)?JSON.parse(fs.readFileSync(data+"/"+name,"utf8")):{};
}
function run(file,args,input) {
  const r=spawnSync(file,args,{cwd:"/",encoding:"utf8",input,timeout:4200000,maxBuffer:2**20});
  if (r.error || r.status!==0) {
    const err=Error("Failed: "+path.basename(file)+" ("+r.status+")");
    err.exit=r.status;
    throw err;
  }
  return r.stdout;
}
function sandbox(task,args,input,mail=false) {
  const common=["--quiet","--pipe","--collect","--wait","-p","ProtectSystem=strict","-p","ProtectHome=yes",
    "-p","PrivateTmp=yes","-p","PrivateDevices=yes","-p","NoNewPrivileges=yes","-p","MemoryMax=512M","-p","RuntimeMaxSec=5min"];
  return run("/usr/bin/systemd-run",[...common,...(mail?["-p","User=indus-ure","-p","EnvironmentFile=/etc/indus-ure.env"]:
    ["-p","User=indus-ure-patch","-p","WorkingDirectory="+base+"/current","-E","HOME=/tmp"]),
    "/usr/bin/node",__dirname+"/"+task+".js",...args],input);
}
function mail(state,kind,pending) {
  const message={kind,initial:!!pending?.initial,...state.counts};
  if (pending) Object.assign(message,{pr:pending.pr,sha:pending.head});
  const key=kind+":"+(pending?.head || state.revision)+":"+(kind==="alert"?JSON.stringify(state.counts):"");
  state.sent ||= {};
  if (state.sent[kind]===key) return;
  sandbox("security-mail",[],JSON.stringify(message),true);
  state.sent[kind]=key;
  write("state.json",state);
  console.log("Ure notification accepted: "+kind);
}
async function api(route) {
  const res=await fetch("https://api.github.com/repos/"+repo+route,{
    headers:{Accept:"application/vnd.github+json","User-Agent":"INDUS-Ure-security"},redirect:"error",signal:AbortSignal.timeout(20000)});
  requireOk(res.ok,"GitHub read "+res.status);
  return res.json();
}
function healthyMerge(pending,pr,merge,head) {
  if (!hex(pending.head)||!hex(pending.base)||!hex(merge?.sha)||!hex(head?.commit?.tree?.sha)) return false;
  const who = pr?.merged_by;
  return pr.number===pending.pr && pr.merged===true && pr.base?.repo?.full_name===repo && pr.base.ref==="main" &&
    pr.head?.repo?.full_name===repo && pr.head.sha===pending.head && head.sha===pending.head &&
    pr.merge_commit_sha===merge.sha && merge.parents?.length===2 &&
    merge.parents[0].sha===pending.base && merge.parents[1].sha===pending.head &&
    merge.commit?.tree?.sha===head.commit.tree.sha &&
    (who?.login==="bojanhor" || (!pending.manual && !pending.initial && who?.login==="github-actions[bot]" && who.id===41898282));
}
function scan(state) {
  const release=live();
  const report=JSON.parse(sandbox("security-update",["scan"]));
  requireOk(live()===release && Object.keys(zero).every(n=>Number.isSafeInteger(report[n]) && report[n]>=0),"Invalid audit");
  state.counts=Object.fromEntries(Object.keys(zero).map(k=>[k,report[k]]));
  state.checkedAt=stamp();
  if (state.revision!==release) {
    state.revision=release;
    delete state.pending;
    delete state.merge;
    delete state.failure;
    state.sent={};
  }
  console.log("Audit "+release+": "+JSON.stringify(state.counts));
  return report.packages.length;
}
function report(state,status) {
  write("state.json",state);
  write("status.json",{checkedAt:state.checkedAt || null,...state.counts,state:status},0o644);
}
function blobId(buf) { return createHash("sha1").update("blob "+buf.length+"\0").update(buf).digest("hex"); }
async function downloadPair(commit,dir) {
  const tree=await api("/git/trees/"+commit.commit.tree.sha);
  requireOk(tree.truncated===false && tree.sha===commit.commit.tree.sha,"Invalid tree");
  for (const name of files) {
    const item=tree.tree.find(x=>x.path===name);
    requireOk(item?.mode==="100644" && item.type==="blob" && hex(item.sha) && item.size<1024*1024,"Manifest");
    const result=await api("/git/blobs/"+item.sha);
    const buf=Buffer.from(result.content,"base64");
    requireOk(result.encoding==="base64" && buf.length===item.size && blobId(buf)===item.sha,"Invalid blob");
    fs.writeFileSync(path.join(dir,name),buf,{mode:0o644,flag:"wx"});
  }
}
function comparePair(dir) {
  return JSON.parse(sandbox("security-update",["assess",base+"/current",dir])).eligible===true;
}
function policies(dir) {
  const lock=JSON.parse(fs.readFileSync(dir+"/package-lock.json","utf8"));
  requireOk(lock.lockfileVersion===3 && !!lock.packages?.[""],"Unsupported lockfile");
  for (const [k,v] of Object.entries(lock.packages)) if(k) {
    const u=new URL(v.resolved);
    requireOk(!v.link && (!v.hasInstallScript || (k==='node_modules/fsevents' && v.dev && v.optional && v.os?.join()==='darwin')) && u.origin==="https://registry.npmjs.org" && !u.username && !u.password &&
      /^sha512-[A-Za-z0-9+/]{86}==$/.test(v.integrity),"Unsafe dependency source");
  }
}

async function inspectBot(pr,state) {
  const sha=pr.head?.sha, expected=state.merge || pr.base.sha;
  if (!validPull({...pr,state:"open"},expected) || !(state.merge || expected.startsWith(state.revision))) return;
  const commit=await api("/commits/"+sha);
  if (!validCommit(commit,expected,sha)|| !validFiles(commit.files)|| !(await trustedRun(api,sha,pr.number))) return;
  const dir=fs.mkdtempSync(data+"/review-");
  try {
    await downloadPair(commit,dir);
    policies(dir);
    fs.chmodSync(dir,0o755);
    const auto=comparePair(dir);
    return {pr:pr.number,base:expected,head:sha,manual:!auto,initial:false};
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
async function stageBot(state,commit) {
  const p=state.pending, target=base+"/releases/"+p.head;
  requireOk(hex(p.head) && !fs.existsSync(target) && state.revision===live(),"Candidate conflict");
  const source=fs.realpathSync(base+"/current");
  requireOk(source===base+"/releases/"+state.revision,"Unexpected live path");
  // Carry forward vetted code only, never scripts from a PR checkout.
  fs.cpSync(source,target,{recursive:true,filter:f=>{
    if (["node_modules",...files].includes(path.relative(source,f))) return false;
    const s=fs.lstatSync(f);
    requireOk(s.uid===0 && (s.isDirectory()||s.isFile()) && !(s.mode&0o022),"Unsafe base");
    return true;
  }});
  await downloadPair(commit,target);
  policies(target);
  if (!p.manual) requireOk(comparePair(target),"No longer auto-eligible");
  run("/usr/local/sbin/security-build",[p.head]);
  run("/usr/local/sbin/security-qa",[p.head]);
}
async function activate(state,pr) {
  const p=state.pending;
  requireOk(pr.merged && hex(pr.merge_commit_sha) && p.head===pr.head.sha,"Changed approval");
  const [merge,head]=await Promise.all([api("/commits/main"),api("/commits/"+p.head)]);
  requireOk(healthyMerge(p,pr,merge,head),"Review or revision mismatch");
  if (!p.initial) {
    if (!isWindow()) return;
    if (!p.staged) {
      requireOk(validCommit(head,p.base,p.head) && validFiles(head.files) && await trustedRun(api,p.head,p.pr),"Invalid CI");
      report(state,"testing");
      p.staged=false;
      await stageBot(state,head);
      p.staged=true;
      write("state.json",state);
    }
  }
  requireOk(live()===state.revision && (await api("/commits/main")).sha===merge.sha,"Stale release");
  const result=JSON.parse(sandbox("security-update",["report",base+"/releases/"+p.head]));
  requireOk(!result.packages.length,"New security alerts before activation");
  try {
    console.log(run("/usr/local/sbin/security-activate",[p.head,state.revision,p.initial?"initial":"regular"]).trim());
  } catch(e) {
    if ([7,8].includes(e.exit)) return;
    state.failure=e.exit===4?"rolled-back":"deploy-failed";
    throw e;
  }
  requireOk(live()===p.head,"Unexpected activation result");
  state.revision=p.head;
  state.merge=merge.sha;
  state.counts=zero;
  state.checkedAt=stamp();
  state.sent={};
  delete state.pending;
  report(state,"ok");
}
async function poll(state) {
  const p=state.pending;
  const pr=await api("/pulls/"+p.pr);
  if (pr.merged) return activate(state,pr);
  if(pr.state!=="open" || pr.head.sha!==p.head || pr.base.sha!==p.base) {
    delete state.pending;
    if (p.initial) throw Error("Initial proposal closed or changed");
    return;
  }
  if (p.manual) mail(state,"approve",p);
}
async function start(state,prNumber,head,baseSha) {
  requireOk(!state.pending && hex(head) && hex(baseSha) && baseSha.startsWith(live()) &&
    head!==baseSha && Number.isSafeInteger(prNumber) && prNumber>0,"Invalid proposal");
  const pr=await api("/pulls/"+prNumber);
  requireOk(pr.state==="open" && pr.draft===false && pr.user.login==="bojanhor" &&
    pr.head.repo.full_name===repo && pr.base.repo.full_name===repo &&
    pr.head.sha===head && pr.base.sha===baseSha && pr.base.ref==="main","Invalid initial PR");
  requireOk(fs.existsSync("/var/lib/indus-ure/qa/"+head+".sha256"),"Missing QA proof");
  const result=JSON.parse(sandbox("security-update",["report",base+"/releases/"+head]));
  requireOk(!result.packages.length,"Pending security findings");
  scan(state);
  state.pending={pr:prNumber,base:baseSha,head,manual:true,initial:true,staged:true};
  report(state,"pending");
  mail(state,"approve",state.pending);
}
async function discover(state) {
  const baseSha=state.merge || state.revision;
  const current=await api("/commits/main");
  if (!current.sha.startsWith(baseSha)) {
    if (current.parents.length!==2 || !current.parents[0].sha.startsWith(baseSha)) return;
    const list=await api("/commits/"+current.sha+"/pulls");
    const entry=list.find(x=>x.merge_commit_sha===current.sha);
    if (!entry || !Number.isSafeInteger(entry.number)) return;
    const pr=await api("/pulls/"+entry.number);
    // GitHub now reports updated base SHA on some closed PRs.
    pr.base.sha=current.parents[0].sha;
    const found=await inspectBot(pr,state);
    if (found && !found.manual) state.pending=found;
    else if (!found) throw Error("The new release was not a verified security proposal");
    return;
  }
  const open=await api("/pulls?state=open&base=main&per_page=100");
  for (const entry of open.filter(x=>x.user?.id===49699333).slice(0,4)) {
    const found=await inspectBot(await api("/pulls/"+entry.number),state);
    // Automatic merges are discovered on main, not authorized by an open PR.
    if (found?.manual) { state.pending=found; return; }
  }
}

async function main([command,pr,head,baseSha]) {
  requireOk(process.getuid()===0 && ["tick","check","watch","initial"].includes(command),"Invalid command");
  const state={counts:zero,...read("state.json")};
  if(command==="watch") {
    if (!state.checkedAt || Date.now()-Date.parse(state.checkedAt)>86400000 || state.failure) mail(state,"failed");
    return;
  }
  if(command==="initial") return start(state,Number(pr),head,baseSha);
  const due=command==="check" || state.revision!==live() || !state.checkedAt || Date.now()-Date.parse(state.checkedAt)>=4*3600000-15000;
  if (!due && !state.pending) return;
  let checking=due;
  try {
    if(due) {
      const issues=scan(state);
      checking=false;
      report(state,state.failure || (issues?"pending":"ok"));
      if (!issues || state.failure) return;
      if (!state.pending) await discover(state);
    }
    if (state.failure) return;
    if (state.pending) await poll(state);
    if (!state.pending && (state.counts.high||state.counts.critical)) mail(state,"alert");
    if (state.sent && !state.failure) delete state.sent.failed;
    report(state,state.pending?"pending":Object.values(state.counts).some(Boolean)?"blocked":"ok");
  } catch(e) {
    if (state.pending?.staged===false) state.failure="deploy-failed";
    const failed=state.failure || (checking?"failed":"blocked");
    report(state,failed);
    mail(state,failed==="rolled-back"?"rollback":"failed");
    throw e;
  }
}
if(require.main===module) main(process.argv.slice(2)).catch(e=>{
  console.error("Security maintenance stopped:",e.message.slice(0,150));process.exitCode=1;
});
module.exports={healthyMerge,policies};
