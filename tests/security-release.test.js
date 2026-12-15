"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {healthyMerge,policies}=require("../scripts/security-runner");
test("approval: only exact merge of approved SHA and tree by owner, not a GET or other merger",()=>{
  const base="a".repeat(40), sha="b".repeat(40), tree="c".repeat(40), tip="d".repeat(40);
  const repo={full_name:"bojanhor/indus-ure"}, pending={head:sha,base,pr:12,manual:true,initial:true};
  const pr={number:12,merged:true,base:{ref:"main",repo},head:{sha,repo},merge_commit_sha:tip,merged_by:{login:"bojanhor"}};
  const merge={sha:tip,parents:[{sha:base},{sha}],commit:{tree:{sha:tree}}}, head={sha,commit:{tree:{sha:tree}}};
  assert.ok(healthyMerge(pending,pr,merge,head));
  const bot={...pr,merged_by:{login:"github-actions[bot]",id:41898282}};
  assert.ok(healthyMerge({...pending,manual:false,initial:false},bot,merge,head));
  for (const bad of [bot,{...pr,merged:false},{...pr,merged_by:{login:"notowner"}},{...pr,number:2}])
    assert.equal(healthyMerge(pending,bad,merge,head),false);
  assert.equal(healthyMerge(pending,pr,{...merge,parents:[{sha:base}]},head),false);
  assert.equal(healthyMerge(pending,pr,{...merge,commit:{tree:{sha:tip}}},head),false);
  assert.equal(healthyMerge({...pending,base:tip},pr,merge,head),false);
});
test("release manifests contain npm SHA512 packages and no executable installs on Linux",()=>policies(require("node:path").resolve(__dirname,"..")));
