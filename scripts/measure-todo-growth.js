"use strict";
const path = require('node:path');
Object.assign(process.env,{NODE_ENV:'test', DATABASE_URL:'', DISABLE_OPERATIONAL_MONITOR:'true', DATA_DIR:path.join(__dirname,'qa-load-empty'), GOOGLE_CLIENT_ID:'', GOOGLE_CLIENT_SECRET:''});
const s = require('../outputs/server');
const user={id:'bojan',role:'boss',name:'QA'};
const users={bojan:user,ibro:{id:'ibro',role:'worker',name:'QA2'}};
const make = n => {
  const d={todos:[], users, settings:{}, attachments:{}, payrolls:[], clientBills:[], settlementCorrections:[],debts:[],entries:[]};
  for(let i=0;i<n;i++){
    const day = new Date(Date.UTC(2026,11,14-Math.floor(i/8))).toISOString().slice(0,10);
    const archived=i<n*.75;
    const t={id:'assignment-'+i, assignmentGroupId:'event-'+i, date:day, endDate:day, syncUser:'ibro', createdBy:'ibro', title:'Terenski preizkus '+i, notes:'Osnovni opis opravila.', photos:[], status:archived?'execution':'open', start:archived?'10:00':'', end:archived?'11:00':'', done:archived, client:'Test',clientId:'client', archivedAt:archived?day+'T15:00:00Z':'',history:Array.from({length:7},(_,i)=>({action:'Sprememba '+i,by:user.id,byName:user.name,at:day})),revisionHistory:[{snapshot:{title:'Prejšnja različica',date:day,notes:'Več podatkov '.repeat(21)}}]};
    d.todos.push(t);
    if(archived){
      if(i%5===0) d.clientBills.push({id:'bill-'+i,status:'confirmed',eventIds:[],confirmedAt:day+'T15:00:00Z'});
      if(i%50===0) d.payrolls.push({id:'p-'+i,status:'confirmed',workerId:'ibro',lines:[]});
      d.clientBills.at(-1).eventIds.push(t.assignmentGroupId);
      d.payrolls.at(-1).lines.push({todoId:t.id});
    }
  }
  return d;
};


if (!global.gc) throw Error("Run node --expose-gc scripts/measure-todo-growth.js");
const hash = require("node:crypto");
function measure(db, repeats) {
  const ms = [];
  let bytes, functional;
  for (let n=0;n<repeats;n++) {
    const start = performance.now();
    const rows = s.visibleTodosForUser(db,user);
    ms.push(Math.round((performance.now()-start)*10)/10);
    if(rows.length !== db.todos.length) throw Error("Izpad vrstice");
    bytes = Buffer.byteLength(JSON.stringify(rows));
    functional = hash.createHash("sha256").update(JSON.stringify(rows, (key, value) =>
      ["history","revisionHistory","historyDeferred"].includes(key) ? undefined : value)).digest("hex").slice(0,16);
  }
  return {rows:db.todos.length, ms, bytes, functional};
}
function liveHeap() { global.gc(); global.gc(); return process.memoryUsage().heapUsed; }
console.log(process.version);
measure(make(100),3);
for (const n of [500,1000,2000,4000,...(process.argv.includes("--long")?[24000]:[])]) {
  const db = make(n);
  liveHeap();
  console.log(JSON.stringify(measure(db,3)));
}
const fixed = make(250);
const samples = process.argv.includes("--soak") ? 100 : 5;
for (let i=1;i<=samples;i++) {
  measure(fixed,12);
  const heap = liveHeap();
  if (i <= 5 || i % 10 === 0) console.log(JSON.stringify({iterations:i*12,liveHeap:heap}));
}
