const base = require("./playwright.config.cjs");

// Firefox retargets the compatibility click differently when a pointerup
// closes a dialog. Keep this regression gate in addition to Chromium E2E.
module.exports = {
  ...base,
  // Keep the new settings, sharing and month layout regressions cross-engine.
  testMatch: ["photo-editor.spec.cjs", "attachment-upload.spec.cjs", "advance-attachments.spec.cjs", "preview-caption.spec.cjs", "resume-uploads.spec.cjs", "queued-attachments.spec.cjs", "task-groups.spec.cjs", "task-drag-actions.spec.cjs", "todo-november-19.spec.cjs", "todo-report-options.spec.cjs", "payroll-payments.spec.cjs", "parallel-work-hours.spec.cjs", "time-entry-client-required.spec.cjs", "settlement-field-locks.spec.cjs", "november-todo.spec.cjs", "payroll-entry-rate.spec.cjs", "calendar-dates.spec.cjs", "startup-recovery.spec.cjs", "day-timeline-open.spec.cjs", "day-timeline-safe-drag.spec.cjs", "project-hours-existing.spec.cjs", "todo-october-18.spec.cjs", "calendar-assignees.spec.cjs", "calendar-order.spec.cjs", "absences.spec.cjs", "worker-time-permissions.spec.cjs", "search-calendar-drag.spec.cjs", "search-month-locate.spec.cjs", "modal-transitions.spec.cjs", "client-billing-search.spec.cjs"],
  outputDir: "test-results/firefox",
  use: { ...base.use, browserName: "firefox" }
};
