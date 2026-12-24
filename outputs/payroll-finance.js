"use strict";

// Shared by payroll details and Excel. Do not infer the original individual
// amounts if the only reliable information left is a confirmed category total.
const PayrollFinance = (() => {
  const cents = n => Math.round(Number(n || 0) * 100);
  const localDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Ljubljana", year: "numeric", month: "2-digit", day: "2-digit" });
  function paymentDate(timestamp) {
    if (!timestamp) return "";
    const date = new Date(timestamp);
    return Number.isFinite(date.getTime()) ? localDay.format(date) : "";
  }
  function payments(payroll) {
    const entries = (payroll?.payments || []).map(payment => ({
      ...payment, date: paymentDate(payment.createdAt)
    }));
    // Older "paid" snapshots can contain an aggregate but no individual records.
    if (!entries.length && payroll?.paidAmount > 0) {
      entries.push({ amount: payroll.paidAmount, date: paymentDate(payroll.paidAt), note: "Plačano v celoti (brez posameznih zapisov)" });
    }
    return entries.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  }
  function category(payroll, key, items) {
    const ids = payroll[key + "Ids"] || [];
    const byId = new Map((payroll.financialLines || items || []).map(item => [String(item.id), item]));
    const rows = ids.map(id => byId.get(String(id))).filter(Boolean);
    const amount = Number(payroll[key + "Amount"] || 0);
    if (rows.length === ids.length && rows.reduce((sum, item) => sum + cents(item.amount), 0) === cents(amount)) return rows;
    return [{ amount, date: "", reason: "Potrjeni seštevek – prvotne postavke niso več razpoložljive", aggregate: true }];
  }
  return { payments, category };
})();
if (typeof module !== "undefined" && module.exports) module.exports = PayrollFinance;
