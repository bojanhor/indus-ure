"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { inspect, decision, patch } = require("../scripts/security-update");
const key="node_modules/pg";
function fixture(version) {
  const pkg={name:"indus-ure",dependencies:{pg:"^"+version},scripts:{test:"trusted"}};
  const item={version,integrity:"sha512-"+Buffer.alloc(64,Number(version.split(".").at(-1))).toString("base64"),
    resolved:"https://registry.npmjs.org/pg/-/pg-"+version+".tgz"};
  return {pkg,lock:{lockfileVersion:3,packages:{"":{dependencies:pkg.dependencies},[key]:item}}};
}
const old=fixture("8.2.1");
const report={counts:{low:0,moderate:0,high:0,critical:1},findings:{pg:{nodes:[key],via:[{source:123}]}}};
const clean={counts:{low:0,moderate:0,high:0,critical:0},findings:{}};
test("security: only real patch of the installed vulnerable component",()=>{
  const delta=inspect(old,fixture("8.2.2"));
  assert.equal(decision(delta,report,clean).eligible,true);
  assert.equal(decision(delta,clean,clean).eligible,false);
  assert.equal(decision(delta,report,report).eligible,false);
  for(const v of ["8.2.0","8.2.1","8.2.2-beta","8.3.0","9.0.0","8.2.02"]) assert.equal(patch("8.2.1",v),false);
  assert.equal(patch("0.12.3","0.12.5"),false);
});
test("security: reject manifest, graph, script, source and integrity changes",()=>{
  for (const change of [f=>f.pkg.scripts.test="other", f=>f.lock.packages.other={}, f=>f.lock.packages[key].hasInstallScript=true,
    f=>f.lock.packages[key].resolved="https://invalid.invalid/file",f=>f.lock.packages[key].integrity="sha1-xyz",
    f=>f.lock.packages[key].dependencies={other:"^2.2.0"}, f=>f.pkg.overrides={pg:"8.2.2"}]) {
    const next=fixture("8.2.2");change(next);
    assert.equal(decision(inspect(old,next),report,clean).eligible,false);
  }
});
