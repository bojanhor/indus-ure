const assert = require("node:assert/strict");
const test = require("node:test");
const { Writable } = require("node:stream");
const unzipper = require("unzipper");
const { workerPayrollXlsxEntries, workerPayrollXlsxReport, sendWorkerPayrollXlsx, buildPayrollSnapshot, normalizePayroll } = require("../outputs/server");

function sampleReport() {
  return {
    worker: { id: "ibro", name: "Ibro", billing: { exportTitle: "Ibrahim Etemaj" } },
    range: { from: "2026-08-01", to: "2026-08-15" },
    payroll: {
      status: "draft",
      lines: [{ date: "2026-08-04", start: "07:00", end: "10:30", title: "Montaža", client: "Primer d.o.o.", status: "completed", hourlyRate: 15, workerKm: 12, kmRate: 0.22, commuteKm: 4 }],
      payments: [{ createdAt: "2026-08-10T09:00:00.000Z", amount: 20, note: "Delno plačilo" }]
    },
    advances: [{ date: "2026-08-05", amount: 30, reason: "Material" }],
    receipts: [],
    purchases: [{ date: "2026-08-06", amount: 5, reason: "Zasebni nakup" }]
  };
}

test("XLSX obračun delavca vsebuje urejevalne formule in finančne postavke", () => {
  const workbook = workerPayrollXlsxEntries(sampleReport());
  assert.equal(workbook.summary[0][0].value, "OBRAČUN DELAVCA");
  assert.equal(workbook.details[1][3].formula, "IF(OR(B2=\"\",C2=\"\"),0,ROUND((C2-B2)*1440,0)/60)");
  assert.match(workbook.details[1][5].formula, /ROUND\(D2\*E2,2\)/);
  assert.equal(workbook.details[1][13].formula, "ROUND(F2+M2,2)");
  assert.match(workbook.details[1][11].formula, /ROUND\(J2\*K2,2\)/);
  assert.equal(workbook.details[1][12].formula, "ROUND(I2+L2,2)");
  assert.match(workbook.summary[8][1].formula, /Založeno/);
  assert.deepEqual(workbook.finances.slice(1).map((row) => row[1]), ["Založeno", "Osebni nakup", "Že izplačano"]);
});

test("XLSX obračun je veljaven ZIP s tremi berljivimi listi", async () => {
  const chunks = [];
  const response = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  response.writeHead = (status, headers) => { response.statusCode = status; response.headers = headers; };
  await sendWorkerPayrollXlsx(response, sampleReport());
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["Content-Type"], /spreadsheetml/);
  const archive = await unzipper.Open.buffer(Buffer.concat(chunks));
  const files = archive.files.map((file) => file.path);
  assert.deepEqual(files.sort(), ["[Content_Types].xml", "_rels/.rels", "docProps/app.xml", "docProps/core.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml", "xl/worksheets/sheet3.xml"].sort());
  const detailXml = (await archive.files.find((file) => file.path === "xl/worksheets/sheet2.xml").buffer()).toString("utf8");
  assert.match(detailXml, /<f>IF\(OR\(B2=&quot;&quot;,C2=&quot;&quot;\),0,ROUND\(\(C2-B2\)\*1440,0\)\/60\)<\/f><v>3.5<\/v>/);
  const summaryXml = (await archive.files.find(file => file.path === "xl/worksheets/sheet1.xml").buffer()).toString("utf8");
  assert.match(summaryXml, /<c r="B14"[^>]*><f>ROUND\(B8\+B13,2\)<\/f><v>61\.02<\/v>/);
});

test("XLSX: plačana malica, popravki brez ur, centi in poznejša izplačila se ujemajo s potrditvijo", () => {
  const { range, worker } = sampleReport();
  const date = range.from;
  const lines = [
    { status: "meal", minutes: 45, start: "12:00", end: "13:00", hourlyRate: 20 },
    { minutes: 15, start: "08:00", end: "08:15", hourlyRate: 17.30 },
    { minutes: 15, start: "08:15", end: "08:30", hourlyRate: 17.30 },
    ...[7, 8, 4].map(hours => ({ minutes: hours * 60, correction: true, hourlyRate: 15, workAmount: hours * 15 })),
    { minutes: 0, correction: true, hourlyRate: 20, workAmount: -5.50 }
  ].map((line, index) => ({ ...line, date, todoId: "test" + index }));
  const payroll = { ...range, workerId: worker.id, status: "confirmed", lines,
    payments: [{ id: "p", amount: 10, createdAt: "2026-08-31T23:10:00Z" }],
    advanceIds: ["a"], advanceAmount: 30 };
  const db = { users: { ibro: worker }, payrolls: [payroll], debts: [{ id: "a", amount: 70, date }] };
  const before = structuredClone(db);
  const report = workerPayrollXlsxReport(db, worker.id, range);
  const { details, summary, finances } = workerPayrollXlsxEntries(report);
  assert.deepEqual(db, before);
  assert.equal(details[1][3], 0.75);
  assert.deepEqual(details.slice(1).map(row => row[5].value), [15, 4.33, 4.33, 105, 120, 60, -5.5]);
  assert.equal(summary[4][1].value, 20.25);
  assert.equal(summary[4][3].value, 303.16);
  assert.equal(summary[8][1].value, 30);
  assert.match(finances[1][2], /Potrjeni seštevek/);
  assert.equal(finances[2][0], Date.UTC(2026, 8, 1) / 86400000 + 25569);
  assert.equal(summary[13][1].value, 323.16);
  assert.equal(summary[13][1].value, report.payroll.remainingAmount);
});

test("XLSX: details of new confirmations are frozen; legacy paid totals need no new records", () => {
  const { worker, range } = sampleReport();
  const db = { users: { ibro: worker }, todos: [{ id: "work", syncUser: "ibro", date: range.from,
    start: "10:00", end: "11:00", status: "execution", billingHourlyRate: 20, workFromHome: true }],
    debts: [{ id: "a", type: "advance", person: "ibro", amount: 30, reason: "Material", date: range.from, photos: [{}] }] };
  const frozen = buildPayrollSnapshot(db, "ibro", range, { status: "archiving" });
  db.payrolls = [normalizePayroll({ ...frozen, status: "confirmed" }, db)];
  db.debts[0].amount = 70;
  db.debts[0].reason = "Spremenjeno";
  const confirmed = workerPayrollXlsxReport(db, "ibro", range);
  assert.deepEqual(confirmed.advances, [{ id: "a", amount: 30, reason: "Material", date: range.from }]);
  assert.equal(workerPayrollXlsxEntries(confirmed).summary[13][1].value, 50);
  delete db.payrolls[0].financialLines;
  db.debts = [];
  db.payrolls[0].status = "paid";
  const before = structuredClone(db);
  const legacy = workerPayrollXlsxEntries(workerPayrollXlsxReport(db, "ibro", range));
  assert.equal(legacy.summary[11][1].value, 50);
  assert.equal(legacy.summary[13][1].value, 0);
  assert.deepEqual(db, before);
});

test("XLSX exposes independent travel rates and preserves historical rounding", () => {
  const report = sampleReport();
  report.payroll.lines[0] = { ...report.payroll.lines[0], workerKm: 3, kmRate: 0.49, commuteKm: 14, commuteKmRate: 0.22, workerKmAmount: 1.47, commuteKmAmount: 3.08, kmAmount: 4.55 };
  let row = workerPayrollXlsxEntries(report).details[1];
  assert.equal(row[7], 0.49);
  assert.equal(row[10], 0.22);
  assert.equal(row[17], 0);
  report.payroll.lines[0] = { ...sampleReport().payroll.lines[0], workerKm: 0.1, commuteKm: 0.1, kmRate: 0.25, kmAmount: 0.05 };
  row = workerPayrollXlsxEntries(report).details[1];
  assert.equal(row[17], -0.01);
  assert.equal(Number((Number((row[6] * row[7]).toFixed(2)) + row[17] + Number((row[9] * row[10]).toFixed(2))).toFixed(2)), 0.05);
});
