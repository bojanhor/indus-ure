"use strict";

function createTaskGroupUi() {
  const dialog = $("taskGroupDialog");
  const form = $("taskGroupForm");
  const schedule = $("taskGroupSchedule");
  const groupControlId = id => id.replace(/^todoForm/, "taskGroup").replace("TodoForm", "TaskGroup");
  const scheduleControl = id => id === "todoForm" ? form : $(groupControlId(id));
  // Share the task editor's controls and picker without sharing its form state.
  function copySchedulePart(source) {
    const copy = source.cloneNode(true);
    for (const node of [copy, ...copy.querySelectorAll("[id]")]) {
      if (node.id) node.id = groupControlId(node.id);
    }
    return copy;
  }
  schedule.prepend(copySchedulePart($("todoFormDate").closest(".todo-date-range-field")));
  schedule.append(copySchedulePart($("todoFormQuickTimePicker")));
  const dateFrom = $("taskGroupDate");
  const dateTo = $("taskGroupEndDate");
  dateFrom.name = "date";
  dateTo.name = "endDate";
  const timeState = { get user() { return state.user; }, todoTimePickerOpen: false };
  const timePicker = createTimeEntryEditor({
    $: scheduleControl, state: timeState, config: appConfig.editor, localStorage,
    clearFormValidationError, onTimeChanged: () => {},
    storageKeyPrefix: "indus-ure-last-group-time-", canSetAllDay: () => true
  });
  timePicker.bindTodoFormQuickTimePicker();
  function syncSchedule({ startChanged = false, clearTimes = false, resetPicker = false } = {}) {
    if (!dateFrom.value) dateTo.value = "";
    else if (!dateTo.value || dateTo.value < dateFrom.value || (startChanged && dateTo.dataset.auto === "true")) dateTo.value = dateFrom.value;
    dateTo.dataset.auto = String(dateFrom.value === dateTo.value);
    for (const [input, label] of [[dateFrom, $("taskGroupDateWeekday")], [dateTo, $("taskGroupEndDateWeekday")]]) {
      const day = input.value ? new Date(input.value + "T12:00:00").getDay() : NaN;
      label.textContent = Number.isInteger(day) ? "(" + ["ned", "pon", "tor", "sre", "čet", "pet", "sob"][day] + ")" : "";
    }
    const multiDay = Boolean(dateFrom.value && dateTo.value > dateFrom.value);
    for (const field of [form.elements.start, form.elements.end]) {
      field.disabled = multiDay;
      if (multiDay || clearTimes) field.value = "";
    }
    if (multiDay || clearTimes || resetPicker) {
      timeState.todoTimePickerOpen = false;
      timeState.todoTimePickerTarget = "start";
      timeState.todoTimePickerMode = "hour";
      timeState.todoTimeShiftDuration = null;
    }
    timePicker.renderTodoFormQuickTimePicker();
  }
  dateFrom.addEventListener("change", () => syncSchedule({ startChanged: true }));
  dateTo.addEventListener("change", () => syncSchedule());
  function setStartDate(value, options) {
    dateFrom.value = value;
    syncSchedule({ ...options, startChanged: true });
    dateFrom.focus();
  }
  $("setTaskGroupDateToday").onclick = () => setStartDate(dateKey(new Date()));
  $("advanceTaskGroupDate").onclick = () => setStartDate(shiftDateKey(dateFrom.value || dateKey(new Date()), 1));
  $("clearTaskGroupDate").onclick = () => setStartDate("", { clearTimes: true });
  function setEndDate(value) {
    if (dateFrom.value && value < dateFrom.value) return showNotice("Datum do ne more biti pred datumom od.");
    if (!dateFrom.value) dateFrom.value = dateKey(new Date());
    dateTo.value = value;
    syncSchedule();
    dateTo.focus();
  }
  $("setTaskGroupEndDateToday").onclick = () => setEndDate(dateKey(new Date()));
  $("advanceTaskGroupEndDate").onclick = () => setEndDate(shiftDateKey(dateTo.value || dateFrom.value || dateKey(new Date()), 1));
  $("deleteTaskGroup").innerHTML = taskActionIcons.remove;
  $("addTaskGroupMember").innerHTML = taskActionIcons.locate;
  let editing = null, dayReturn = null, saving = false;
  let monthCreation = false;
  const run = work => work().catch(error => showNotice(error.message));
  const groups = () => state.taskGroups || [];
  const members = group => contextTodos().filter(todo => group.eventIds.includes(todoEventId(todo)) && TaskGroups.active(todo));
  function inContext(group) {
    return isAdminView() || group.ownerId === activeWorkerId() || members(group).length > 0;
  }
  function card(group, workerIds = null) {
    const visibleMembers = members(group);
    return {
      ...TaskGroups.card(group, [...new Set(visibleMembers.flatMap(todoAssigneeIds))]),
      // Derived presentation only: never change the group's own priority or order.
      hasUrgentMember: visibleMembers.some(todo => todo.urgent && calendarWorkerMatchesIds(todo, workerIds))
    };
  }
  function calendarCards(workerIds, locateGroupId = null) {
    return groups().filter(group => group.date && inContext(group))
      .map(group => card(group, workerIds)).filter(item => calendarWorkerMatchesIds(item, workerIds) || item.groupId === locateGroupId);
  }
  function collapseKey() { return `indus-ure:task-groups:${state.user?.id}:${state.workContext}`; }
  function collapsed() {
    try { return new Set(JSON.parse(localStorage.getItem(collapseKey()) || "[]")); } catch { return new Set(); }
  }
  function board(todos) {
    const visibleGroups = groups().filter(inContext);
    // Keep membership for hidden groups too, so their tasks don't fall
    // through into the standalone list just because the group has a date.
    const byEvent = new Map(visibleGroups.flatMap(group => group.eventIds.map(id => [id, group.id])));
    const groupList = state.todoSortMode === "manual_undated" ? visibleGroups.filter(group => !group.date) : visibleGroups;
    return { byEvent, groupList, cards: groupList.map(group => card(group)), childRows: new Map(groupList.map(group => [
      group.id, todos.filter(todo => byEvent.get(todoEventId(todo)) === group.id)
    ])) };
  }
  function searchGroups() {
    return groups().filter(inContext);
  }
  function reveal(id) {
    if (state.view !== "todos") setView("todos");
    if (state.todoSortMode !== "manual") {
      $("todoSortMode").value = "manual";
      $("todoSortMode").dispatchEvent(new Event("change", { bubbles: true }));
    }
    requestAnimationFrame(() => {
      const head = document.querySelector(`#todoItems .task-group-card[data-task-group-id="${CSS.escape(id)}"] .task-group-head`);
      if (head) focusTodoSearchResult(head, head.querySelector(".task-group-toggle"));
    });
  }
  function header(item, children) {
    const group = groups().find(group => group.id === item.groupId);
    const folded = collapsed().has(group.id);
    const outer = document.createElement("section");
    outer.className = "task-group-card";
    outer.dataset.taskGroupId = group.id;
    const head = document.createElement("div");
    const urgency = taskUrgencyLabel(item);
    head.className = `todo-item task-group-head${urgency ? " urgent" : ""}`;
    head.dataset.todoId = item.id;
    const count = children.length, ending = count % 100;
    const countText = count + (ending === 1 ? " dogodek" : ending === 2 ? " dogodka" : [3, 4].includes(ending) ? " dogodki" : " dogodkov");
    const summary = [todoDateTimeLabel(item), urgency, countText,
      children.some(todoChangeNotice) ? "Spremenjeno" : ""].filter(Boolean).join(" · ");
    head.innerHTML = `<button class="drag-handle" type="button" aria-label="Povleci skupino">::</button>
      <button type="button" class="task-group-toggle" aria-expanded="${!folded}"><span class="task-group-chevron" aria-hidden="true">${folded ? "▸" : "▾"}</span> ${taskActionIcons.group} <strong>${escapeHtml(group.title)}</strong><small>${escapeHtml(summary)}</small></button>
      <button type="button" class="todo-edit-icon task-group-edit" aria-label="Uredi skupino" title="Uredi skupino">${taskActionIcons.edit}</button>`;
    bindTodoDragHandle(head, item.id);
    const body = document.createElement("div");
    body.className = "task-group-body";
    body.hidden = folded;
    const toggle = head.querySelector(".task-group-toggle");
    toggle.addEventListener("click", () => {
      const saved = collapsed();
      body.hidden = !body.hidden;
      if (body.hidden) saved.add(group.id); else saved.delete(group.id);
      localStorage.setItem(collapseKey(), JSON.stringify([...saved]));
      toggle.setAttribute("aria-expanded", String(!body.hidden));
      toggle.firstElementChild.textContent = body.hidden ? "▸" : "▾";
    });
    head.querySelector(".task-group-edit").onclick = () => run(() => open(group.id));
    outer.append(head, body);
    return { outer, body };
  }
  function currentGroupId(todo) {
    if (!todo || todo._taskGroup) return "";
    return groups().find(group => group.eventIds.includes(todoEventId(todo)))?.id || "";
  }
  function calendarProjection(todo, followers = null) {
    if (!TaskGroups.active(todo)) return todo;
    const id = todoEventId(todo);
    const group = followers ? followers.get(id) : groups().find(group => group.date && group.eventIds.includes(id));
    return TaskGroups.withGroupDate(todo, group);
  }
  function projectCalendarTodos(todos) {
    const followers = new Map(groups().filter(group => group.date).flatMap(group => group.eventIds.map(id => [id, group])));
    return todos.map(todo => calendarProjection(todo, followers));
  }
  function sortedMembers(todos) {
    todos.sort(todoManualCategorySort);
    const preferred = sortedTodosForMode(todos);
    const chosen = new Set(preferred.map(todo => todo.id));
    return [...preferred, ...todos.filter(todo => !chosen.has(todo.id))];
  }
  const openMonthLists = new Map();
  const monthDisclosures = new WeakMap();
  function setMonthDisclosure(toggle, panel, title, expanded) {
    const label = `${expanded ? "Skrij" : "Prikaži"} opravila v skupini: ${title}`;
    panel.hidden = !expanded;
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  }
  function appendMonthCard(host, card, todo, day, { showToggle = true } = {}) {
    const groupId = todo.groupId;
    const group = groups().find(item => item.id === groupId);
    if (!group) { host.append(card); return; }
    const section = document.createElement("div");
    section.className = "month-group";
    section.dataset.monthGroupId = groupId;
    const head = document.createElement("div");
    head.className = "month-group-head";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "icon-btn month-group-toggle";
    toggle.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const panel = document.createElement("div");
    panel.className = "month-group-members";
    const panelId = key => `month-group-members-${groupId}-${key}`;
    panel.id = panelId(day);
    panel.setAttribute("role", "group");
    panel.setAttribute("aria-label", `Opravila v skupini: ${todo.title}`);
    toggle.setAttribute("aria-controls", panel.id);
    function setExpanded(expanded) {
      setMonthDisclosure(toggle, panel, todo.title, expanded);
      // Continuations without a label only show the toggle while open.
      toggle.hidden = !showToggle && !expanded;
      if (!expanded || panel.childNodes.length) return;
      const visible = sortedMembers(uniqueTodosByEventId(members(group).filter(item =>
        calendarWorkerMatchesIds(item, state.calendarWorkerIds) || todoEventId(item) === todo._locateMemberId)));
      const positions = new Map((group.monthOrderIds || []).map((id, i) => [id, i + 1]));
      visible.sort((a, b) => (positions.get(todoEventId(a)) || 0) - (positions.get(todoEventId(b)) || 0));
      for (const item of visible) {
        const row = createMonthTodoCard(item);
        row.classList.add("task-group-event-link");
        monthDayOrder.markCard(row, item, day);
        row.addEventListener("pointerdown", event => beginMonthTodoPointerDrag(event, row, item, day));
        row.addEventListener("lostpointercapture", cancelMonthTodoPointerDrag);
        row.onclick = event => {
          if (Date.now() - lastMonthTodoDragAt < 450) { event.preventDefault(); return; }
          run(() => openTodoDialog(item));
        };
        panel.append(row);
      }
      if (!visible.length) {
        const empty = document.createElement("span");
        empty.className = "month-group-empty";
        empty.textContent = "Ni opravil za ta pogled.";
        panel.append(empty);
      }
    }
    function changeExpanded(expanded) {
      const previous = openMonthLists.get(groupId);
      if (expanded && previous && previous !== day) {
        // A multi-day group can be shown at the start of several weeks.
        // Close the previous list before expanding the new position.
        const previousPanel = $(panelId(previous));
        monthDisclosures.get(previousPanel?.parentElement)?.setExpanded(false);
      }
      if (expanded) openMonthLists.set(groupId, day);
      else if (previous === day) openMonthLists.delete(groupId);
      setExpanded(expanded);
      queueMonthAlignment();
    }
    toggle.onclick = () => changeExpanded(panel.hidden);
    monthDisclosures.set(section, { panel, setExpanded, changeExpanded });
    setExpanded(openMonthLists.get(groupId) === day);
    head.append(card, toggle);
    section.append(head, panel);
    host.append(section);
  }
  function isMonthListExpanded(section) {
    return monthDisclosures.get(section)?.panel.hidden === false;
  }
  function expandMonthList(section) {
    if (!isMonthListExpanded(section)) monthDisclosures.get(section)?.changeExpanded(true);
  }
  function restoreDay() {
    if (!dayReturn) return;
    const snapshot = dayReturn;
    dayReturn = null;
    openDayTimeline(snapshot.date, { viewSnapshot: snapshot, previous: dialog });
  }
  function fillOwners(select) {
    const people = [...new Map([...(state.users || []), state.user].filter(user => user?.id && user.active !== false)
      .map(user => [user.id, user])).values()].sort((a, b) => a.name.localeCompare(b.name, "sl"));
    select.replaceChildren(...people.map(user => new Option(user.name, user.id)));
    select.value = state.user?.id || "";
  }
  async function open(id = "", { monthDate = "", previous = null } = {}) {
    if (saving) return;
    const group = groups().find(group => group.id === id);
    if (id && (!group || !inContext(group))) throw Error("Skupina ni na voljo.");
    if ($("dayTimelineDialog").open) {
      if (state.dayTimelineSaving || state.dayTimelineDrafts.size) throw Error("Najprej shrani ali prekliči spremembe dnevne časovnice.");
      const scroll = $("dayTimelineScroll");
      dayReturn = { date: state.dayTimelineDate, includeArchived: state.dayTimelineIncludeArchived, workerFilter: state.dayTimelineWorkerFilter,
        minuteHeight: state.dayTimelineMinuteHeight, scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft };
      previous = $("dayTimelineDialog");
    }
    editing = group || null;
    monthCreation = !group && isDateKey(monthDate);
    form.reset();
    clearFormValidationError(form);
    const chooseOwner = !group && state.user?.role === "boss";
    $("taskGroupOwnerField").hidden = !chooseOwner;
    $("taskGroupOwner").disabled = !chooseOwner;
    if (chooseOwner) fillOwners($("taskGroupOwner"));
    $("taskGroupTitle").textContent = group ? "Uredi skupino" : "Nova skupina";
    $("addTaskGroupMember").hidden = !group || state.offlineMode;
    $("createTaskGroupTodo").hidden = !group || state.offlineMode;
    $("deleteTaskGroup").hidden = !group;
    for (const key of ["title", "description", "date", "endDate", "start", "end"]) form.elements[key].value = group?.[key] || "";
    if (monthCreation) dateFrom.value = dateTo.value = monthDate;
    form.elements.urgent.checked = Boolean(group?.urgent);
    syncSchedule({ resetPicker: true });
    showEditorModal(dialog, previous);
  }
  function applyGroupChange(data, mutation) {
    if (!isCurrentTodoRevision(mutation)) return;
    state.taskGroups = data.taskGroups;
    if (Array.isArray(data.todos)) state.todos = data.todos;
  }
  async function change(method, values = {}) {
    if (saving) return;
    if (state.offlineMode) throw Error("Za spremembo skupine potrebuješ povezavo.");
    saving = true;
    $("saveTaskGroup").disabled = $("deleteTaskGroup").disabled = true;
    const mutation = beginTodoMutation();
    try {
      const current = editing;
      const path = "/api/task-groups" + (current ? "/" + encodeURIComponent(current.id) : "");
      const request = { ...values, revision: current?.revision };
      let data;
      for (;;) {
        try {
          data = await api(path, { method, body: JSON.stringify(request) });
          break;
        } catch (error) {
          if (method !== "PUT" || error.code !== "group_date_confirmation" || !error.dateConfirmation) throw error;
          if (!dialog.open || editing !== current) return;
          const range = values.endDate && values.endDate !== values.date
            ? formatDate(values.date) + " – " + formatDate(values.endDate) : formatDate(values.date);
          const confirmed = await showAppConfirm(error.message, {
            title: "Nastavim datum skupine: " + range + "?", confirmLabel: "Prepiši datume"
          });
          if (!confirmed || !dialog.open || editing !== current) return;
          request.dateConfirmation = error.dateConfirmation;
        }
      }
      applyGroupChange(data, mutation);
      if (dialog.open && dayReturn) restoreDay();
      else if (dialog.open) await closeModalBeforeTransition(dialog);
      render(); saveOfflineSnapshotSoon();
      if (method === "POST" && data.id) {
        const created = data.taskGroups?.find(group => group.id === data.id);
        if (monthCreation && state.view === "calendar" && created?.date) revealMonthSearchResult(created.date, created.id);
        else reveal(data.id);
      }
    } finally {
      finishTodoMutation();
      saving = false;
      $("saveTaskGroup").disabled = $("deleteTaskGroup").disabled = false;
    }
  }
  $("newTaskGroup").onclick = () => run(() => open());
  $("todoCreationGroup").onclick = () => run(async () => {
    const monthDate = $("todoCreationTabs").dataset.monthGroupDate;
    if (!isDateKey(monthDate) || !$("todoDialog").open || $("todoCreationGroup").hidden) return;
    await open("", { monthDate, previous: $("todoDialog") });
  });
  $("addTaskGroupMember").onclick = () => {
    const group = groups().find(item => item.id === editing?.id);
    if (group && inContext(group)) taskDragActions.chooseTodo(group);
  };
  $("createTaskGroupTodo").onclick = () => run(async () => {
    const group = groups().find(item => item.id === editing?.id);
    if (!group || !inContext(group) || state.offlineMode || saving) return;
    await openTodoDialog({
      _skipPersistedDraft: true, _adminCreate: isAdminView(),
      _createGroupId: group.id, _createGroupTitle: group.title, date: group.date, endDate: group.endDate
    });
  });
  $("closeTaskGroup").onclick = () => dayReturn ? restoreDay() : dialog.close();
  $("deleteTaskGroup").onclick = () => run(async () => {
    const group = editing;
    if (!group || saving || $("deleteTaskGroup").disabled) return;
    if (state.offlineMode) throw Error("Za spremembo skupine potrebuješ povezavo.");
    clearFormValidationError(form);
    $("deleteTaskGroup").disabled = true;
    try {
      if (state.user?.role !== "boss") {
        const check = await api("/api/task-groups/" + encodeURIComponent(group.id) + "?checkDissolve=1", { cache: "no-store" });
        if (!dialog.open || editing !== group || saving) return;
        if (check.revision !== group.revision) throw Error("Skupina se je medtem spremenila. Zapri in ponovno odpri skupino.");
      }
      const confirmed = await showAppConfirm("Razpustim skupino? Dogodki ostanejo med samostojnimi opravili.");
      if (confirmed && dialog.open && editing === group) await change("DELETE");
    } catch (error) {
      if (dialog.open && editing === group) showFormValidationError(form, error.message);
    } finally {
      if (!saving) $("deleteTaskGroup").disabled = false;
    }
  });
  form.onsubmit = event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form));
    return run(() => change(editing ? "PUT" : "POST", { ...values, urgent: form.elements.urgent.checked }));
  };
  dialog.addEventListener("close", restoreDay);
  async function resumeLink() {
    const url = new URL(location.href);
    const id = url.searchParams.get("group");
    if (!id || !state.user || !state.todoSnapshotLoaded || state.startupHydrating || state.offlineMode) return;
    url.searchParams.delete("group"); history.replaceState(history.state, "", url);
    if (!dialog.open && !document.querySelector("dialog[open]")) await run(() => open(id));
  }
  async function moveDate(todo, startDate, endDate) {
    if (state.offlineMode) throw Error("Za premik skupine potrebuješ povezavo.");
    const mutation = beginTodoMutation();
    try {
      const data = await api("/api/task-groups/" + encodeURIComponent(todo.groupId), {
        method: "PUT", body: JSON.stringify({ ...todo, date: startDate, endDate })
      });
      applyGroupChange(data, mutation);
      render(); saveOfflineSnapshotSoon();
    } finally { finishTodoMutation(); }
  }
  return { board, header, card, currentGroupId, calendarProjection, projectCalendarTodos, calendarCards, appendMonthCard,
    isMonthListExpanded, expandMonthList, moveDate, searchGroups, fillOwners, reveal, open: id => run(() => open(id)), resumeLink };
}
