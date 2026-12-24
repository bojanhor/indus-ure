"use strict";

// A verified recovery copy and housekeeping are separate outcomes. Cleanup
// errors must stay visible, but must not turn an intact copy into a failure.
async function runBackupRetention(result, { drive, local, media }) {
  if (result?.status !== "success" || !["localArchive", "driveSize", "driveMd5", "freshDriveRead", "restoreInstructions"].every(key => result.verified?.[key] === true)) {
    throw new Error("Čiščenje zahteva uspešno preverjeno varnostno kopijo.");
  }
  const mediaWarning = result.mediaIntegrity?.status === "warning";
  result.cleanupStatus = mediaWarning ? "warning" : "success";
  // The archive was transferred intact. Keep normal backup rotation, but
  // do not delete possible recovery candidates from the original media tree.
  if (mediaWarning && media) result.mediaCleanup = {
    status: "skipped", skipped: true, removed: 0, freedBytes: 0,
    reason: "Priloge v kopiji se ne ujemajo z evidenco baze."
  };
  for (const [key, run] of [["driveRetention", drive], ["localRetention", local], ...(media && !mediaWarning ? [["mediaCleanup", media]] : [])]) {
    try {
      result[key] = { ...await run(), status: "success" };
    } catch (error) {
      result[key] = { ...error[key], status: "failed", error: String(error.message || error) };
      result.cleanupStatus = "warning";
      // Preserve local copies if off-site cleanup/verification was interrupted.
      if (key === "driveRetention") result.localRetention = { status: "skipped", reason: "Drive čiščenje ni uspelo; lokalne kopije so ohranjene." };
      break;
    }
  }
  return result;
}

function backupCleanupIssue(result) {
  if (result?.status !== "success") return null;
  const details = [["Google Drive", result.driveRetention], ["Lokalno", result.localRetention], ["Priloge", result.mediaCleanup]]
    .filter(([, item]) => item?.status === "failed")
    .map(([label, item]) => `${label}: ${item.error}`).join("; ").slice(0, 600);
  const integrity = result.mediaIntegrity;
  if (integrity?.status === "warning") {
    return {
      code: details ? "backup-media-and-cleanup-warning" : "backup-media-integrity-warning",
      severity: "warning",
      title: details ? "Težave s prilogami in čiščenjem kopij" : "Varnostna kopija: preveri priloge",
      message: `Prenos arhiva je preverjen, vendar je prizadetih ${integrity.affectedAttachments} od ${integrity.expectedAttachments} zapisov prilog. `
        + `Manjkajoči izvirniki: ${integrity.missingOriginals}, predogledi: ${integrity.missingThumbnails}. `
        + `Prazne datoteke: ${integrity.emptyOriginals + integrity.emptyThumbnails}, napačna velikost: ${integrity.sizeMismatches}, `
        + `napačen SHA-256: ${integrity.hashMismatches}, nepreverljivi izvirniki: ${integrity.unverifiableOriginals}. `
        + "Čiščenje prilog je preskočeno. Preveri izvorno mapo MEDIA_DIR, evidenco indus_attachments in starejše kopije."
        + (details ? ` Tudi čiščenje starih kopij ni uspelo. ${details}` : "")
    };
  }
  if (result.cleanupStatus !== "warning") return null;
  return { code: "backup-cleanup-failed", severity: "warning", title: "Kopija je uspela; čiščenje kopij ni uspelo",
    message: `Nova recovery varnostna kopija je izdelana in preverjena. Čiščenje starih kopij je bilo prekinjeno. ${details}`.trim() };
}

module.exports = { runBackupRetention, backupCleanupIssue };
