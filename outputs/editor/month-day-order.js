"use strict";

function createMonthDayOrder() {
  const menu = $("monthDayMenu"), start = $("monthDayStartOrder"), status = $("monthDayOrderStatus");
  const scope = () => `${state.user?.id || ""}:${state.workContext || ""}`;
  let date = "", modeScope = "", trigger = null, pinned = false;
  let openTimer = 0, closeTimer = 0, saving = false;

  function eligible(todo, key) {
    return Boolean(state.user && !state.offlineMode && !todo?._taskGroup && todo?.date === key
      && CalendarOrder.eligible(todo)
      && (state.user.role === "boss" || todo.syncUser === state.user.id || todo.createdBy === state.user.id));
  }
  const cards = day => [...(day?.querySelectorAll("[data-month-order-id]") || [])];
  const cell = key => $("calendar").querySelector(`.day[data-date="${key}"]`);

  function clearMenuTimers() {
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
  }
  function hideMenu() {
    clearMenuTimers();
    trigger?.setAttribute("aria-expanded", "false");
    menu.hidden = true;
    trigger = null;
    pinned = false;
  }
  function positionMenu() {
    if (!trigger?.isConnected || menu.hidden) return;
    const box = trigger.getBoundingClientRect(), shell = trigger.closest(".calendar-shell").getBoundingClientRect();
    if (box.right <= Math.max(0, shell.left) || box.left >= Math.min(innerWidth, shell.right)
      || box.bottom < 0 || box.top > innerHeight) { hideMenu(); return; }
    const panel = menu.getBoundingClientRect(), gap = 6;
    menu.style.left = `${Math.max(gap, Math.min(box.right - panel.width, innerWidth - panel.width - gap))}px`;
    menu.style.top = `${Math.max(gap, box.bottom + gap + panel.height <= innerHeight ? box.bottom + gap : box.top - panel.height - gap)}px`;
  }
  function showMenu(button, click = false) {
    if (!button.isConnected || monthTodoPointerDrag?.active) return;
    if (trigger === button && pinned && click) { hideMenu(); return; }
    hideMenu();
    trigger = button;
    pinned = click;
    trigger.setAttribute("aria-expanded", "true");
    start.textContent = date === button.dataset.monthDayOptions ? "Končaj razvrščanje" : "Razvrsti opravila";
    menu.hidden = false;
    positionMenu();
    if (click) start.focus({ preventScroll: true });
  }
  function scheduleClose() {
    clearMenuTimers();
    if (!pinned) closeTimer = window.setTimeout(hideMenu, 220);
  }
  function activeDay() {
    return state.view === "calendar" && !state.offlineMode && modeScope === scope() && date ? date : "";
  }
  function setMode(key, { focus = true } = {}) {
    const previous = date;
    hideMenu();
    clearMonthTodoPointerDrag();
    date = key;
    modeScope = key ? scope() : "";
    renderMonth();
    if (focus) {
      const destination = key ? cards(cell(key))[0] : cell(previous)?.querySelector("[data-month-day-options]");
      destination?.focus({ preventScroll: true });
    }
  }
  function beforeRender() {
    hideMenu();
    if (date && !activeDay()) { date = ""; modeScope = ""; }
  }
  function afterRender() {
    if (date && cards(cell(date)).length < 2) { date = ""; modeScope = ""; }
    status.hidden = !date;
    $("monthDayOrderDate").textContent = date ? parseDate(date).toLocaleDateString("sl-SI") : "";
    $("calendar").classList.toggle("is-month-ordering", Boolean(date));
  }
  function appendMenu(head, key, sortable) {
    if (!sortable) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "month-day-options";
    button.dataset.monthDayOptions = key;
    button.textContent = activeDay() === key ? "↕" : "⋯";
    button.setAttribute("aria-label", `Možnosti dneva ${parseDate(key).toLocaleDateString("sl-SI")}`);
    button.setAttribute("aria-controls", menu.id);
    button.setAttribute("aria-expanded", "false");
    head.classList.add("has-month-day-options");
    button.addEventListener("pointerenter", event => {
      if (event.pointerType !== "mouse" || pinned || monthTodoPointerDrag) return;
      clearMenuTimers();
      openTimer = window.setTimeout(() => showMenu(button), 230);
    });
    button.addEventListener("pointerleave", scheduleClose);
    button.addEventListener("click", event => { event.stopPropagation(); showMenu(button, true); });
    // The parent day header itself opens the timeline on Enter/Space.
    button.addEventListener("keydown", event => event.stopPropagation());
    head.append(button);
  }
  function markCard(item, todo, key) {
    if (!eligible(todo, key)) return;
    item.dataset.monthOrderId = todo.id;
    if (activeDay() !== key) return;
    item.setAttribute("aria-keyshortcuts", "ArrowUp ArrowDown");
    item.addEventListener("keydown", event => {
      if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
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
  }
  function target(drag, hit, y) {
    clearTarget(drag);
    if (activeDay() !== drag.originDate || saving || hit?.closest(".day")?.dataset.date !== drag.originDate) return;
    const host = hit.closest(".day-single-untimed");
    if (!host || (hit.closest(".day-todo") && !hit.closest("[data-month-order-id]")) || hit.closest(".month-group")) return;
    const rows = cards(host);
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
    if (saving || activeDay() !== key || !targetId || sourceId === targetId) return;
    const visibleIds = cards(cell(key)).map(item => item.dataset.monthOrderId);
    if (!visibleIds.includes(sourceId) || !visibleIds.includes(targetId)) return;
    saving = true;
    status.setAttribute("aria-busy", "true");
    const revision = beginTodoMutation();
    try {
      const result = await api("/api/todos/calendar-order", {
        method: "POST", body: JSON.stringify({ sourceId, targetId, placement, visibleIds })
      });
      if (isCurrentTodoRevision(revision)) {
        state.todos = result.todos;
        render();
        if (restoreFocus && activeDay() === key) {
          cards(cell(key)).find(item => item.dataset.monthOrderId === sourceId)?.focus({ preventScroll: true });
        }
      }
    } catch (error) {
      showNotice(isNetworkError(error) ? "Za razvrščanje potrebuješ povezavo s strežnikom." : error.message);
    } finally {
      finishTodoMutation();
      saving = false;
      status.removeAttribute("aria-busy");
    }
  }

  start.addEventListener("click", () => {
    const key = trigger?.dataset.monthDayOptions;
    if (key) setMode(date === key ? "" : key);
  });
  $("monthDayOpenTimeline").addEventListener("click", () => {
    const key = trigger?.dataset.monthDayOptions;
    if (!key) return;
    if (date) setMode("", { focus: false }); else hideMenu();
    openDayTimeline(key);
  });
  $("monthDayFinishOrder").addEventListener("click", () => setMode(""));
  menu.addEventListener("pointerenter", clearMenuTimers);
  menu.addEventListener("pointerleave", scheduleClose);
  document.addEventListener("pointerdown", event => {
    if (trigger && !trigger.contains(event.target) && !menu.contains(event.target)) hideMenu();
  }, { passive: true });
  window.addEventListener("scroll", positionMenu, { capture: true, passive: true });
  window.addEventListener("resize", positionMenu);
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || state.view !== "calendar" || document.querySelector("dialog[open]")) return;
    if (trigger) { const button = trigger; hideMenu(); button.focus({ preventScroll: true }); }
    else if (activeDay()) setMode("");
  });
  return { eligible, activeDay, beforeRender, afterRender, appendMenu, markCard, hideMenu, target, clearTarget, commit };
}
