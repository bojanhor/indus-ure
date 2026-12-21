"use strict";

function createMonthDayOrder() {
  let saving = false;

  function eligible(todo, key) {
    return Boolean(state.user && !state.offlineMode && !todo?._taskGroup && todo?.date === key
      && CalendarOrder.eligible(todo)
      && (state.user.role === "boss" || todo.syncUser === state.user.id || todo.createdBy === state.user.id));
  }
  const cards = day => [...(day?.querySelectorAll("[data-month-order-id]") || [])];
  const cell = key => $("calendar").querySelector(`.day[data-date="${key}"]`);

  function markCard(item, todo, key) {
    if (!eligible(todo, key)) return;
    item.dataset.monthOrderId = todo.id;
    item.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
    item.addEventListener("keydown", event => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      const rows = cards(cell(key));
      const index = rows.indexOf(item), direction = event.key === "ArrowUp" ? -1 : 1;
      const target = rows[index + direction];
      if (target) void commit(todo.id, target.dataset.monthOrderId, direction < 0 ? "before" : "after", key, true);
    });
  }
  function clearTarget(drag) {
    drag.orderTarget?.classList.remove("month-order-before", "month-order-after");
    drag.orderTarget = null;
    drag.orderPlacement = "";
    drag.overOrderLane = false;
  }
  function target(drag, hit, y) {
    clearTarget(drag);
    if (!drag.canOrderWithinDay || saving || hit?.closest(".day")?.dataset.date !== drag.originDate) return;
    const host = hit.closest(".day-single-untimed");
    if (!host || (hit.closest(".day-todo") && !hit.closest("[data-month-order-id]")) || hit.closest(".month-group")) return;
    const rows = cards(host);
    if (rows.length < 2) return;
    drag.overOrderLane = true;
    const direct = hit.closest("[data-month-order-id]");
    const row = direct || rows.find(item => y <= item.getBoundingClientRect().bottom) || rows.at(-1);
    if (!row || row === drag.item) return;
    const rect = row.getBoundingClientRect();
    const placement = y < rect.top + rect.height / 2 ? "before" : "after";
    const targetIndex = rows.indexOf(row), sourceIndex = rows.indexOf(drag.item);
    if (sourceIndex === targetIndex + (placement === "before" ? -1 : 1)) return;
    drag.orderTarget = row;
    drag.orderPlacement = placement;
    row.classList.add(`month-order-${placement}`);
  }
  async function commit(sourceId, targetId, placement, key, restoreFocus = false) {
    if (saving || state.view !== "calendar" || state.offlineMode || !targetId || sourceId === targetId) return;
    const visibleIds = cards(cell(key)).map(item => item.dataset.monthOrderId);
    if (!visibleIds.includes(sourceId) || !visibleIds.includes(targetId)) return;
    saving = true;
    $("calendar").setAttribute("aria-busy", "true");
    const revision = beginTodoMutation();
    try {
      const result = await api("/api/todos/calendar-order", {
        method: "POST", body: JSON.stringify({ sourceId, targetId, placement, visibleIds })
      });
      if (isCurrentTodoRevision(revision)) {
        state.todos = result.todos;
        render();
        if (restoreFocus && state.view === "calendar") {
          cards(cell(key)).find(item => item.dataset.monthOrderId === sourceId)?.focus({ preventScroll: true });
        }
      }
    } catch (error) {
      showNotice(isNetworkError(error) ? "Za razvrščanje potrebuješ povezavo s strežnikom." : error.message);
    } finally {
      finishTodoMutation();
      saving = false;
      $("calendar").removeAttribute("aria-busy");
    }
  }

  return { markCard, target, clearTarget, commit };
}
