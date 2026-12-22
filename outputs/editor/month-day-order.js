"use strict";

function createMonthDayOrder() {
  let saving = false;
  const cell = key => $("calendar").querySelector(`.day[data-date="${key}"]`);
  const cards = host => [...host.querySelectorAll(
    ":scope > [data-month-order-id], :scope > .month-group > .month-group-head > [data-month-order-id]"
  )];
  const unit = card => card.closest(".month-group-head")?.parentElement || card;
  const hostFor = (day, group) => group?.querySelector(".month-group-members") || day.querySelector(".day-single-untimed");

  function eligible(todo) {
    return Boolean(state.user && !state.offlineMode && (todo._taskGroup || taskDragActions.canGroup(todo))
      && (!todo.endDate || todo.endDate === todo.date));
  }
  function markCard(item, todo, key) {
    if (!eligible(todo)) return;
    item.dataset.monthOrderId = todo.id;
    item.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
    item.addEventListener("keydown", event => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      const host = item.closest(".month-group-members, .day-single-untimed");
      if (!host) return;
      const rows = cards(host);
      const index = rows.indexOf(item), direction = event.key === "ArrowUp" ? -1 : 1;
      const target = rows[index + direction];
      if (target) void commit(intent(todo, key, host, rows, target, direction < 0 ? "before" : "after"), true);
    });
  }

  function intent(todo, date, host, rows, target, placement) {
    const raw = todo._taskGroup ? todo : state.todos.find(item => item.id === todo.id) || todo;
    return {
      sourceId: todo.id, sourceDate: raw.date || "", fromGroupId: taskGroupUi.currentGroupId(raw),
      baseUpdatedAt: raw.updatedAt, revision: todo._taskGroup ? todo.revision : undefined,
      date, targetGroupId: host.closest(".month-group")?.dataset.monthGroupId || "",
      targetId: target?.dataset.monthOrderId || "", placement,
      visibleIds: rows.map(item => item.dataset.monthOrderId)
    };
  }
  function clearTarget(drag) {
    drag.orderTarget?.classList.remove("month-order-before", "month-order-after");
    drag.orderLine?.remove();
    drag.orderTarget = null;
    drag.orderIntent = null;
    drag.overOrderLane = false;
  }
  // The outer edges belong to the day, the middle to the folder. Leave
  // room after the last child for both "last in folder" and "after folder".
  function groupAt(drag, hit, y) {
    const group = hit?.closest(".month-group");
    if (!group || !navigator.onLine || !taskDragActions.canGroup(drag.todo)) return null;
    if (!drag.canOrderWithinDay || group.closest(".day-multiday-slot")) return group;
    const rect = group.getBoundingClientRect();
    const edge = Math.min(10, rect.height * .2);
    return y < rect.top + edge || y > rect.bottom - (taskGroupUi.isMonthListExpanded(group) ? 5 : edge) ? null : group;
  }
  function target(drag, hit, y, group) {
    clearTarget(drag);
    const day = hit?.closest(".day");
    if (!drag.canOrderWithinDay || saving || !day || (group && !taskGroupUi.isMonthListExpanded(group))) return;
    const host = hostFor(day, group);
    const rows = cards(host);
    const sourceIndex = rows.findIndex(item => item.dataset.monthOrderId === drag.todo.id);
    drag.overOrderLane = true;
    const direct = group ? hit.closest(".task-group-event-link") :
      hit.closest(".month-group")?.querySelector(".month-group-head > .day-todo") || hit.closest(".day-todo");
    const row = rows.includes(direct) ? direct : rows.find(item => y <= unit(item).getBoundingClientRect().bottom) || rows.at(-1);
    const rect = row ? unit(row).getBoundingClientRect() :
      (group ? group.querySelector(".month-group-head") : day.querySelector(".day-head")).getBoundingClientRect();
    const before = row && y < rect.top + rect.height / 2;
    const index = rows.indexOf(row);
    if (sourceIndex >= 0 && (index === sourceIndex || index + (before ? -1 : 1) === sourceIndex)) return;
    const placement = before ? "before" : "after";
    drag.orderIntent = intent(drag.todo, day.dataset.date, host, rows, row, placement);
    drag.orderTarget = row || host;
    drag.orderTarget.classList.add(`month-order-${placement}`);
    // Keep the preview beside the slot so both neighbouring titles stay readable.
    const ghostWidth = Math.min(drag.ghostWidth, 195, Math.max(rect.left, innerWidth - rect.right) - 22);
    if (ghostWidth > 65) {
      const left = innerWidth - rect.right >= ghostWidth + 18 ? rect.right + 12 : rect.left - ghostWidth - 12;
      drag.ghostElement.style.left = left + "px";
      drag.ghostElement.style.width = ghostWidth + "px";
    }
    const line = drag.orderLine ||= document.createElement("div");
    line.className = "month-order-line";
    line.setAttribute("aria-hidden", "true");
    line.style.left = rect.left + "px";
    line.style.width = rect.width + "px";
    const gap = group ? 1.5 : 3.5;
    line.style.top = (before ? rect.top - gap : rect.bottom + gap) - 2 + "px";
    document.body.append(line);
  }

  async function commit(move, restoreFocus = false) {
    if (saving || state.view !== "calendar" || state.offlineMode || !move) return;
    saving = true;
    $("calendar").setAttribute("aria-busy", "true");
    const revision = beginTodoMutation();
    try {
      const result = await api("/api/todos/calendar-order", {
        method: "POST", body: JSON.stringify(move)
      });
      if (isCurrentTodoRevision(revision)) {
        state.todos = result.todos;
        state.taskGroups = result.taskGroups;
        if (move.targetGroupId !== move.fromGroupId) taskDragActions.rememberGroup(move.targetGroupId);
        render();
        saveOfflineSnapshotSoon();
        if (restoreFocus && state.view === "calendar") {
          cell(move.date)?.querySelector(`[data-month-order-id="${CSS.escape(move.sourceId)}"]`)?.focus({ preventScroll: true });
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

  return { eligible, markCard, groupAt, target, clearTarget, commit };
}
