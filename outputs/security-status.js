"use strict";

const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");

const MAX_BYTES = 4096;
const DAY = 24 * 60 * 60 * 1000;
const STATES = new Set(["ok", "failed", "pending", "blocked", "deploy-failed", "rolled-back", "testing"]);

function statusIssues(status, now) {
  if (!STATES.has(status?.state) || !["critical", "high", "moderate", "low"].every(key =>
    Number.isSafeInteger(status[key]) && status[key] >= 0)) throw new Error("Invalid status");
  const issues = [];
  if (status.state === "failed") {
    issues.push({ code: "security-scan-failed", severity: "warning", title: "Varnostni pregled ni uspel",
      message: "Samodejni pregled knjižnic INDUS Ure ni uspel. Preveri delovanje posodobitev." });
    if (!status.checkedAt) return issues; // No successful scan yet.
  }
  const checkedAt = Date.parse(status.checkedAt);
  if (typeof status.checkedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(status.checkedAt)
      || !Number.isFinite(checkedAt) || checkedAt > now + 5 * 60 * 1000) throw new Error("Invalid timestamp");
  if (now - checkedAt > DAY) {
    issues.push({ code: "security-scan-stale", severity: "warning", title: "Varnostni pregled zamuja",
      message: "Od zadnjega uspešnega pregleda knjižnic INDUS Ure je minilo več kot 24 ur. Preveri delovanje samodejnih posodobitev." });
  }
  if (status.state === "deploy-failed") {
    issues.push({ code: "security-deploy-failed", severity: "critical", title: "Objava varnostne posodobitve ni uspela",
      message: "Preveri delovanje INDUS Ure in dnevnik objave, preden posodobitev ponoviš." });
  } else if (status.state === "rolled-back") {
    issues.push({ code: "security-deploy-rollback", severity: "critical", title: "Varnostna posodobitev je bila razveljavljena",
      message: "Obnovljena je bila prejšnja različica INDUS Ure. Preveri razlog za povrnitev in ponovno pripravi popravek." });
  } else if (["pending", "blocked"].includes(status.state) && (status.critical || status.high)) {
    issues.push({ code: status.critical ? "security-review-critical" : "security-review-high",
      severity: status.critical ? "critical" : "warning", title: "Varnostna opozorila zahtevajo pregled",
      message: `Knjižnice INDUS Ure: kritična opozorila: ${status.critical}, visoka: ${status.high}. Preveri izpostavljenost in predlagane posodobitve.` });
  }
  return issues;
}

// The updater only shares a bounded summary. Never forward file contents,
// paths, package names, subprocess logs or exceptions to the app or SMTP.
async function readSecurityAlerts(file, now = Date.now()) {
  if (!file) return [];
  try {
    if (!path.isAbsolute(file)) throw new Error("Invalid location");
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("Invalid file");
      const data = Buffer.alloc(MAX_BYTES + 1);
      const { bytesRead } = await handle.read(data, 0, data.length, 0);
      if (bytesRead !== stat.size) throw new Error("Incomplete status");
      return statusIssues(JSON.parse(data.toString("utf8", 0, bytesRead)), now);
    } finally {
      await handle.close();
    }
  } catch {
    return [{ code: "security-status-unavailable", severity: "warning", title: "Stanje varnostnih posodobitev ni na voljo",
      message: "Poročilo o pregledu knjižnic INDUS Ure manjka, je neberljivo ali ni veljavno. Preveri delovanje samodejnih posodobitev." }];
  }
}

module.exports = { readSecurityAlerts };
