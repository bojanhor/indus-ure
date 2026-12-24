// Scenes are immutable. Only the displayed photograph is decoded, even
// when moving back and forth through a large set of field photographs.
function createPhotoEditor({
  $, state, sceneTools, createLocalUuid, isPdfAttachment, isVideoAttachment,
  attachmentSource, canvasAsLimitedJpegDataUrl, renderTodoFormPhotos, showNotice, moduleValues
}) {
  const ui = id => $("photoEditor" + id);
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const degrees = value => ((value + 540) % 360 + 360) % 360 - 180;
  const replaceItem = (scene, item) => ({ ...scene, items: scene.items.map(v => v.id === item.id ? item : v) });
  const selected = () => editor.scene.items.find(item => item.id === editor.selectedId);
  const active = () => editor.text || selected();
  const context = () => ui("Canvas").getContext("2d");
  const point = event => ({ x: event.clientX, y: event.clientY });
  const preferencesKey = () => "indus-photo-style:" + state.user?.id;
  let editor, session, loading = 0, hintTimer, frame, holdTimer, resizeObserver;
  const pointers = new Map();
  let gesture = null;
  let lastTap = null;

  function preferences() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(preferencesKey())); } catch {}
    const color = (value, fallback) => /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
    return {
      pen: color(saved?.pen, "#f83240"), text: color(saved?.text, "#ffffff"),
      size: clamp(Number(saved?.size) || moduleValues.appConfig.editor.photoBrushPixels || 3, 2, 30)
    };
  }

  function storeStyle() {
    try { localStorage.setItem(preferencesKey(), JSON.stringify(session.style)); } catch {}
  }

  function hint(message = "", duration = 2300) {
    clearTimeout(hintTimer);
    ui("Hint").hidden = !message;
    ui("Hint").textContent = message;
    if (message && duration) hintTimer = setTimeout(() => hint(), duration);
  }

  function sourceFor(photo) {
    if (photo.imageEdit?.source) return photo.imageEdit.source;
    if (photo.data) return { data: photo.data };
    return { attachmentId: photo.attachmentId, ...(photo.uploadId ? { uploadId: photo.uploadId } : {}) };
  }

  function editable(photo) {
    if (!photo || photo.uploading || photo.uploadError || isVideoAttachment(photo) || isPdfAttachment(photo)) return false;
    if (!state.todoDialogPhotos.includes(photo) || state.todoHistoryPreviewActive) return false;
    const row = [...$("todoFormPhotoList").querySelectorAll(".edit-todo-form-photo")]
      .find(button => button.dataset.photoId === photo.id);
    return !row || (!row.matches(":disabled") && !row.closest("[inert]"));
  }

  async function openPhotoEditor(photo) {
    if (!editable(photo) || ui("Dialog").open) return;
    const photos = state.todoDialogPhotos.filter(editable);
    session = { photos, records: new Map(), style: preferences(), userId: state.user?.id };
    await displayPhoto(photos.indexOf(photo));
  }

  async function displayPhoto(index) {
    const photo = session?.photos[index];
    if (!editable(photo) || session.userId !== state.user?.id) return;
    const token = ++loading;
    const source = sourceFor(photo);
    const image = new Image();
    if (editor) ui("Dialog").querySelector("form").inert = true;
    try {
      image.src = source.data || (source.attachmentId ? "/api/attachments/" + encodeURIComponent(source.attachmentId) : attachmentSource(photo));
      await image.decode();
      if (token !== loading || !editable(photo) || session.userId !== state.user?.id) return;
      const width = image.naturalWidth, height = image.naturalHeight;
      const baseline = photo.imageEdit || { version: 1, source, width, height, turn: 0, crop: { x: 0, y: 0, w: width, h: height }, items: [] };
      const record = session.records.get(photo) || {
        photo, baseline, scene: baseline, history: [], redo: [], comment: photo.comment || ""
      };
      if (editor) editor.image = null;
      session.records.set(photo, record);
      state.photoEditor = editor = Object.assign(record, {
        index, image, selectedId: "", tool: "pen", text: null, crop: null, scale: 1, preview: null, original: false
      });
      ui("Caption").value = editor.comment;
      ui("CaptionBox").hidden = true;
      ui("More").setAttribute("aria-expanded", "false");
      ui("Nav").hidden = session.photos.length < 2;
      ui("Prev").disabled = index === 0;
      ui("Next").disabled = index + 1 === session.photos.length;
      ui("Position").textContent = (index + 1) + "/" + session.photos.length;
      hint();
      if (!ui("Dialog").open) ui("Dialog").showModal();
      updateViewport();
      syncUi();
      fit();
    } catch {
      if (token === loading) showNotice("Izvirnika ni mogoče odpreti. Preveri povezavo in poskusi znova.");
      if (!editor && token === loading) session = null;
    } finally {
      if (token === loading) ui("Dialog").querySelector("form").inert = false;
    }
  }

  function draw() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!editor) return;
    let scene = editor.preview || editor.scene;
    if (editor.original) {
      scene = { ...scene, crop: { x: 0, y: 0, w: scene.width, h: scene.height }, turn: 0 };
    } else if (editor.text) {
      const items = scene.items.filter(item => item.id !== editor.text.id);
      if (editor.text.text.trim()) items.push(editor.text);
      scene = { ...scene, items };
    }
    const canvas = ui("Canvas");
    canvas.style.width = scene.crop.w * editor.scale + "px";
    sceneTools.render(canvas, editor.image, scene, {
      selectedId: editor.text || editor.crop ? "" : editor.selectedId, scale: editor.scale, original: editor.original
    });
    if (editor.crop && !editor.original) {
      const { x, y, w, h } = editor.crop;
      const ctx = context(), unit = 1 / editor.scale;
      ctx.save();
      ctx.fillStyle = "#0009";
      ctx.beginPath();
      ctx.rect(0, 0, canvas.width, canvas.height);
      ctx.rect(x, y, w, h);
      ctx.fill("evenodd");
      ctx.strokeStyle = ctx.fillStyle = "#fff";
      ctx.lineWidth = 1.5 * unit;
      ctx.strokeRect(x, y, w, h);
      for (const a of [x, x+w]) for (const b of [y, y+h]) {
        ctx.fillRect(a - 5 * unit, b - 5 * unit, 10 * unit, 10 * unit);
      }
      ctx.restore();
    }
  }

  function paint() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function fit() {
    if (!editor) return;
    const shell = ui("Shell");
    const { w, h } = editor.original ? { w: editor.scene.width, h: editor.scene.height } : editor.scene.crop;
    editor.scale = Math.max(.001, Math.min(shell.clientWidth / w, shell.clientHeight / h));
    editor.fitted = true;
    draw();
    shell.scrollLeft = shell.scrollTop = 0;
  }

  function viewPoint(p) {
    const box = ui("Canvas").getBoundingClientRect();
    return { x: (p.x - box.left) / editor.scale, y: (p.y - box.top) / editor.scale };
  }

  function center() {
    const box = ui("Shell").getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  }

  function zoom(ratio, before = center(), after = before) {
    const shell = ui("Shell");
    const anchor = viewPoint(before);
    const { w, h } = editor.scene.crop;
    const min = Math.min(shell.clientWidth / w, shell.clientHeight / h);
    editor.scale = clamp(editor.scale * ratio, min, Math.max(min * 6, 4));
    editor.fitted = editor.scale === min;
    ui("Canvas").style.width = w * editor.scale + "px";
    const box = ui("Canvas").getBoundingClientRect();
    shell.scrollLeft += box.left + anchor.x * editor.scale - after.x;
    shell.scrollTop += box.top + anchor.y * editor.scale - after.y;
    paint();
  }

  function syncUi() {
    const item = active();
    const text = item?.type === "text";
    const label = text || item?.type === "number" || (!item && editor.tool === "number");
    const pending = Boolean(editor.text || editor.crop);
    const color = item?.color || session.style.pen;
    const caption = !ui("CaptionBox").hidden;
    ui("CaptionToggle").setAttribute("aria-pressed", String(caption));
    ui("CaptionToggle").disabled = pending;
    ui("Tools").hidden = pending || caption;
    ui("Style").hidden = caption || Boolean(editor.crop) || (!item && editor.tool === "eraser");
    ui("Selection").hidden = pending || !item || caption;
    ui("Angle").hidden = ui("EditText").hidden = !text;
    if (text) ui("TextRotation").value = degrees(item.rotation + editor.scene.turn * 90);
    ui("TextTools").hidden = !item || !label;
    ui("TextEditor").hidden = !editor.text;
    ui("Size").hidden = label;
    ui("Size").value = item ? item.size * editor.scale / (item.type === "marker" ? 4 : 1) : session.style.size;
    ui("Color").value = color;
    ui("Colors").querySelectorAll("[data-ink]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.ink === color)));
    ui("Tools").querySelectorAll("[data-photo-tool]").forEach(b =>
      b.setAttribute("aria-pressed", String(b.dataset.photoTool === editor.tool)));
    ui("PendingActions").hidden = !pending;
    ui("PendingLabel").textContent = editor.crop ? "Izrez" : editor.text ? editor.text.text.length + "/500" : "";
    ui("ConfirmPending").disabled = Boolean(editor.text && !editor.text.text.trim());
    ui("Undo").disabled = pending || !editor.history.length;
    ui("Redo").disabled = pending || !editor.redo.length;
    ui("Clear").disabled = !editor.scene.items.length;
    paint();
  }

  function change(scene, id = "", merge = false) {
    if (scene === editor.scene) return;
    if (!merge) {
      editor.history.push(editor.scene);
      if (editor.history.length > 50) editor.history.shift();
    }
    editor.redo.length = 0;
    editor.scene = scene;
    editor.selectedId = id;
    syncUi();
  }

  function historyStep(reverse) {
    const from = reverse ? editor.redo : editor.history;
    if (!from.length) return;
    (reverse ? editor.history : editor.redo).push(editor.scene);
    const previous = editor.scene;
    editor.scene = from.pop();
    if (!selected()) editor.selectedId = "";
    syncUi();
    if (editor.scene.crop !== previous.crop) fit();
  }

  function rotatePhotoEditor(direction) {
    change(sceneTools.rotate(editor.scene, direction));
    fit();
    hint(direction < 0 ? "Slika je zasukana levo." : "Slika je zasukana desno.");
  }

  // Clamp the rotated text box, not just its centre. Recalculate from
  // requested size on every keystroke so deleting a long line grows it back.
  function fitLabel(item) {
    const { w, h } = editor.scene.crop;
    const pos = sceneTools.toView(editor.scene, item);
    const angle = ((item.rotation || 0) + editor.scene.turn * 90) * Math.PI / 180;
    const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle));
    let dx, dy;
    for (let i = 0; i < 5; i++) {
      const box = sceneTools.selection(context(), item, editor.scale);
      dx = (box.w * cos + box.h * sin) / 2;
      dy = (box.h * cos + box.w * sin) / 2;
      if (dx <= w / 2 && dy <= h / 2) break;
      item = { ...item, size: Math.max(.1, item.size * .98 * Math.min(w / (2 * dx), h / (2 * dy))) };
    }
    const fitted = sceneTools.toSource(editor.scene, {
      x: clamp(pos.x, dx, w - dx), y: clamp(pos.y, dy, h - dy)
    });
    return { ...item, ...fitted };
  }

  function updateTextDraft() {
    const area = ui("Text");
    area.style.height = "auto";
    area.style.height = (area.scrollHeight + 3) + "px";
    editor.text = fitLabel({ ...editor.text, ...editor.anchor, size: editor.requestedSize, text: area.value });
    if (editor.text.text.trim()) hint();
    syncUi();
  }

  function startText(item = null) {
    const input = ui("Text");
    const { w } = editor.scene.crop;
    const location = sceneTools.toSource(editor.scene, viewPoint(center()));
    editor.text = item || {
      ...location, id: createLocalUuid(), type: "text", text: "", color: session.style.text,
      size: clamp(moduleValues.appConfig.editor.photoTextPixels / editor.scale, .1, 2048),
      maxWidth: w * .89, rotation: degrees(-90 * editor.scene.turn), background: false
    };
    editor.anchor = { x: editor.text.x, y: editor.text.y };
    editor.requestedSize = editor.text.size;
    editor.selectedId = item?.id || "";
    input.value = editor.text.text;
    syncUi();
    updateTextDraft();
    if (item) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    } else hint("Dotakni se mesta za napis.");
  }

  function confirmPending() {
    if (editor.text) {
      const text = editor.text;
      if (!text.text.trim()) {
        ui("Text").focus();
        return false;
      }
      if (!editor.selectedId && !room()) return false;
      const next = editor.selectedId ? replaceItem(editor.scene, text)
        : { ...editor.scene, items: [...editor.scene.items, text] };
      ui("Text").blur();
      editor.text = null;
      change(next, text.id);
    } else if (editor.crop) {
      const { x, y, w, h } = editor.crop;
      const crop = { x: x + editor.scene.crop.x, y: y + editor.scene.crop.y, w, h };
      editor.crop = null;
      change({ ...editor.scene, crop });
      fit();
    }
    hint();
    return true;
  }

  function cancelPending() {
    ui("Text").blur();
    editor.text = editor.crop = null;
    hint();
    syncUi();
  }

  function room() {
    if (editor.scene.items.length < 200) return true;
    hint("Na sliki je že 200 oznak. Najprej odstrani katero od njih.");
    return false;
  }

  function adjust(changes, merge = false) {
    const item = active();
    if (!item) return;
    let result = { ...item, ...changes };
    if (editor.text) {
      if (changes.size) editor.requestedSize = changes.size;
      editor.text = result;
      updateTextDraft();
    } else {
      if (["number","text"].includes(item.type)) result = fitLabel(result);
      change(replaceItem(editor.scene, result), item.id, merge);
    }
  }

  function chooseColor(color) {
    session.style[active()?.type === "text" ? "text" : "pen"] = color;
    storeStyle();
    if (active()) adjust({ color });
    else syncUi();
  }

  function beginCrop() {
    const { w, h } = editor.scene.crop;
    const x = Math.floor(w / 10), y = Math.floor(h / 10);
    editor.crop = { x, y, w: w - x * 2, h: h - y * 2 };
    editor.selectedId = "";
    syncUi();
    fit();
    hint("Premakni robove ali označi nov izrez.");
  }

  function cropAction({ x, y }, box) {
    const edge = 18 / editor.scale;
    const across = Math.abs(x - box.x) <= edge ? "l" : Math.abs(x - box.x - box.w) <= edge ? "r" : "";
    const down = Math.abs(y - box.y) <= edge ? "t" : Math.abs(y - box.y - box.h) <= edge ? "b" : "";
    return across + down || (x > box.x && x < box.x + box.w && y > box.y && y < box.y + box.h ? "move" : "new");
  }

  function cropTo(g, p) {
    const { w, h } = editor.scene.crop, b = g.before, a = g.action;
    if (a === "move") return { ...b,
      x: clamp(Math.round(b.x + p.x - g.start.x), 0, w - b.w),
      y: clamp(Math.round(b.y + p.y - g.start.y), 0, h - b.h) };
    const x = clamp(Math.round(p.x), 0, w), y = clamp(Math.round(p.y), 0, h);
    const x1 = a === "new" ? Math.round(g.start.x) : a.includes("l") ? x : b.x;
    const x2 = a === "new" || a.includes("r") ? x : b.x + b.w;
    const y1 = a === "new" ? Math.round(g.start.y) : a.includes("t") ? y : b.y;
    const y2 = a === "new" || a.includes("b") ? y : b.y + b.h;
    return { x: Math.min(x1, x2, w - 1), y: Math.min(y1, y2, h - 1),
      w: Math.max(1, Math.abs(x1 - x2)), h: Math.max(1, Math.abs(y1 - y2)) };
  }

  function pinch() {
    const [a, b] = pointers.values();
    return { span: Math.max(dist(a,b),1), center: { x: (a.x+b.x)/2, y: (a.y+b.y)/2 } };
  }

  function endOriginal() {
    clearTimeout(holdTimer);
    const previous = editor?.original;
    if (!previous) return;
    editor.original = false;
    editor.scale = previous.scale;
    editor.fitted = previous.fitted;
    hint();
    draw();
    ui("Shell").scrollTo(previous.left, previous.top);
  }

  function previewOriginal() {
    if (!editor || !gesture || gesture.moved || pointers.size !== 1) return;
    const shell = ui("Shell");
    editor.original = { scale: editor.scale, fitted: editor.fitted, left: shell.scrollLeft, top: shell.scrollTop };
    editor.preview = null;
    gesture.mode = "original";
    hint("Izvirnik", 0);
    fit();
  }

  function hitAt(scene, p) {
    return sceneTools.hitTest(context(), scene, p, editor.scale, editor.selectedId, moduleValues.appConfig.editor.photoTouchPixels);
  }

  function eraseAt(p) {
    const scene = editor.preview || editor.scene;
    const hit = hitAt(scene, p);
    if (!hit) return;
    editor.preview = { ...scene, items: scene.items.filter(item => item.id !== hit.id) };
    paint();
  }

  function cancelGesture() {
    endOriginal();
    if (gesture?.mode === "crop") editor.crop = gesture.before;
    gesture = editor.preview = null;
    paint();
  }

  function pointerDown(event) {
    if (!editor || event.button > 1) return;
    event.preventDefault();
    ui("Shell").setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, point(event));
    ui("More").setAttribute("aria-expanded", "false");
    if (pointers.size > 1) {
      cancelGesture();
      gesture = { mode: "pinch", ...pinch() };
      return;
    }
    const p = point(event), start = viewPoint(p), scene = editor.scene;
    const g = gesture = { id: event.pointerId, p, start, from: sceneTools.toSource(scene, start), moved: false };
    if (event.button === 1 || event.altKey || editor.space || start.x < 0 || start.y < 0 ||
        start.x > scene.crop.w || start.y > scene.crop.h) {
      g.mode = "pan";
      return;
    }
    if (editor.crop) {
      g.mode = "crop"; g.before = editor.crop; g.action = cropAction(start, editor.crop);
      return;
    }
    if (editor.text) { g.mode = "place"; return; }
    holdTimer = setTimeout(previewOriginal, 550);
    if (editor.tool === "eraser") {
      g.mode = "erase";
      eraseAt(start);
      return;
    }
    const hit = hitAt(scene, start);
    if (hit) {
      g.mode = "select";
      g.item = scene.items.find(item => item.id === hit.id);
      g.action = hit.action;
      g.wasSelected = editor.selectedId === hit.id;
      return;
    }
    if (editor.selectedId) { g.mode = "deselect"; return; }
    if (!room()) return;
    g.mode = "create";
    const type = editor.tool;
    const size = type === "number" ? 18 : session.style.size * (type === "marker" ? 4 : 1);
    const item = { type, id: createLocalUuid(), color: session.style.pen, size: clamp(size / editor.scale, .1, 2048) };
    if (type === "number") {
      const highest = scene.items.reduce((n, other) => Math.max(n, other.number || 0), 0);
      if (highest >= 999) { hint("Dosežena je številka 999."); return; }
      g.item = fitLabel({ ...item, ...g.from, number: highest + 1 });
    } else if (type === "pen" || type === "marker") {
      g.item = { ...item, points: [g.from] };
      g.remaining = 20000 - scene.items.reduce((n, other) => n + (other.points?.length || 0), 0);
      if (g.remaining <= 0) { g.item = null; hint("Risba je preobsežna. Odstrani katero od potez."); }
    } else g.item = { ...item, x1: g.from.x, y1: g.from.y, x2: g.from.x, y2: g.from.y };
  }

  function pointerMove(event) {
    if (!editor || !pointers.has(event.pointerId)) return;
    event.preventDefault();
    const p = point(event), prev = pointers.get(event.pointerId);
    pointers.set(event.pointerId, p);
    const g = gesture;
    if (!g) return;
    if (g.mode === "pinch" && pointers.size >= 2) {
      const next = pinch();
      zoom(next.span / g.span, g.center, next.center);
      Object.assign(g, next);
      return;
    }
    if (event.pointerId !== g.id || g.mode === "original") return;
    if (!g.moved && dist(g.p, p) < 3) return;
    g.moved = true;
    clearTimeout(holdTimer);
    const view = viewPoint(p), scene = editor.scene, src = sceneTools.toSource(scene, view);
    if (g.mode === "pan") {
      ui("Shell").scrollBy(prev.x - p.x, prev.y - p.y);
    } else if (g.mode === "crop") {
      editor.crop = cropTo(g, view);
    } else if (g.mode === "erase") {
      const steps = Math.max(1, Math.ceil(dist(prev, p) / 6));
      for (let i = 1; i <= steps; i++) eraseAt(viewPoint({ x: prev.x + (p.x-prev.x)*i/steps, y: prev.y + (p.y-prev.y)*i/steps }));
    } else if (g.mode === "place") {
      editor.anchor = src;
      editor.text = fitLabel({ ...editor.text, ...src });
    } else if (g.mode === "select") {
      let result = g.action === "move" ? sceneTools.translate(g.item, src.x - g.from.x, src.y - g.from.y)
        : sceneTools.resize(context(), g.item, g.from, src, g.action);
      if (result.x !== undefined) result = fitLabel(result);
      editor.preview = replaceItem(scene, result);
    } else if (g.mode === "create" && g.item) {
      const item = g.item;
      if (item.points) {
        if (item.points.length >= g.remaining) { hint("Dosežena je meja risbe."); return; }
        if (dist(item.points.at(-1), src) * editor.scale < 1) return;
        item.points.push(src);
      } else if (item.type === "number") g.item = fitLabel({ ...item, ...src });
      else { item.x2 = src.x; item.y2 = src.y; }
      editor.preview = { ...scene, items: [...scene.items, g.item] };
    }
    paint();
  }

  function pointerUp(event) {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    if (!editor || !gesture) return;
    clearTimeout(holdTimer);
    const g = gesture;
    if (g.mode === "pinch" || event.type !== "pointerup") {
      cancelGesture();
      return;
    }
    if (event.pointerId !== g.id) return;
    gesture = null;
    const next = editor.preview;
    editor.preview = null;
    if (g.mode === "original") { endOriginal(); return; }
    if (g.mode === "place") {
      editor.anchor = sceneTools.toSource(editor.scene, viewPoint(point(event)));
      editor.text = fitLabel({ ...editor.text, ...editor.anchor });
      ui("Text").focus({ preventScroll: true });
      hint();
    } else if (g.mode === "select") {
      if (next) change(next, g.item.id);
      else if (g.wasSelected && g.item.type === "text") startText(g.item);
      else editor.selectedId = g.item.id;
    } else if (g.mode === "erase") {
      if (next) change(next);
    } else if (g.mode === "deselect") {
      editor.selectedId = "";
    } else if (g.mode === "create" && g.item) {
      if (next) change(next);
      else if (g.item.type === "number") change({ ...editor.scene, items: [...editor.scene.items, g.item] });
      else if (lastTap && Date.now() - lastTap.time < 350 && dist(g.p, lastTap) < 30) {
        if (editor.fitted) zoom(2, g.p, g.p);
        else fit();
        lastTap = null;
      } else lastTap = { ...g.p, time: Date.now() };
    }
    syncUi();
  }

  function changed(record) {
    return record.scene !== record.baseline || record.comment !== (record.photo.comment || "");
  }

  function cacheResult() {
    if (editor.original || gesture || !confirmPending()) return false;
    if (editor.scene === editor.baseline || editor.rendered === editor.scene) return true;
    try {
      // The public image is always a plain JPEG without editing controls.
      const canvas = ui("Canvas");
      sceneTools.render(canvas, editor.image, editor.scene);
      editor.data = canvasAsLimitedJpegDataUrl(canvas);
      const ratio = Math.min(1, 260 / Math.max(canvas.width, canvas.height));
      const thumb = document.createElement("canvas");
      thumb.width = Math.max(1, Math.round(canvas.width * ratio));
      thumb.height = Math.max(1, Math.round(canvas.height * ratio));
      thumb.getContext("2d").drawImage(canvas, 0, 0, thumb.width, thumb.height);
      const thumbnail = thumb.toDataURL("image/jpeg", .72);
      editor.thumbnailData = thumbnail.length <= 100000 ? thumbnail : "";
      editor.rendered = editor.scene;
      return true;
    } catch (error) {
      hint(error.message, 5000);
      return false;
    } finally { paint(); }
  }

  function applyPhotos() {
    if (!cacheResult()) return;
    const records = [...session.records.values()].filter(changed);
    if (session.userId !== state.user?.id || !records.every(record => editable(record.photo))) {
      hint("Urejanje tega opravila ni več na voljo. Fotografij nisem spremenil.", 5000);
      return;
    }
    const updates = new Map();
    for (const { photo, scene, baseline, data, thumbnailData, comment } of records) {
      const fields = { comment };
      if (scene !== baseline) Object.assign(fields, {
        data, imageEdit: scene, thumbnailData, thumbnailUrl: "", mimeType: "image/jpeg"
      });
      updates.set(photo, fields);
    }
    const total = state.todoDialogPhotos.reduce((size, photo) => size + (updates.get(photo)?.data || photo.data || "").length, 0);
    if (total > 4800000) {
      hint("Urejene slike so skupaj prevelike. Zmanjšaj izrez ali shrani manj slik naenkrat.", 5000);
      return;
    }
    for (const [photo, fields] of updates) Object.assign(photo, fields);
    renderTodoFormPhotos();
    ui("Dialog").close();
  }

  function requestClose() {
    if (!editor) return;
    if (editor.crop || editor.text?.text.trim() || [...session.records.values()].some(changed)) {
      if (!$("photoDiscardDialog").open) $("photoDiscardDialog").showModal();
    } else ui("Dialog").close();
  }

  function reset() {
    loading++;
    clearTimeout(holdTimer);
    clearTimeout(hintTimer);
    cancelAnimationFrame(frame);
    frame = 0;
    pointers.clear();
    gesture = lastTap = session = state.photoEditor = editor = null;
    ui("Dialog").querySelector("form").inert = false;
    ui("Text").value = ui("Caption").value = "";
    ui("Canvas").width = ui("Canvas").height = 1;
    ui("Canvas").style.width = "";
    if ($("photoDiscardDialog").open) $("photoDiscardDialog").close();
  }

  function updateViewport() {
    if (!editor) return;
    const viewport = window.visualViewport;
    ui("Dialog").style.setProperty("--pe-height", (viewport?.height || window.innerHeight) + "px");
    ui("Dialog").style.setProperty("--pe-top", (viewport?.offsetTop || 0) + "px");
  }

  function installPhotoEditor() {
    const on = (id, name, fn) => ui(id).addEventListener(name, fn);
    const click = (id, fn) => on(id, "click", fn);
    const shell = ui("Shell");
    for (const swatch of ui("Colors").querySelectorAll("[data-ink]")) {
      swatch.style.setProperty("--ink-sample", swatch.dataset.ink);
    }
    resizeObserver = new ResizeObserver(() => {
      if (editor && ui("Dialog").open && editor.fitted && shell.clientWidth && shell.clientHeight) fit();
    });
    resizeObserver.observe(shell);
    window.visualViewport?.addEventListener("resize", updateViewport);
    window.visualViewport?.addEventListener("scroll", updateViewport);
    window.addEventListener("resize", updateViewport);
    ui("Dialog").querySelector("form").addEventListener("submit", event => event.preventDefault());
    on("Dialog", "close", reset);
    on("Dialog", "cancel", event => {
      event.preventDefault();
      if (editor.text || editor.crop) cancelPending();
      else if (!ui("CaptionBox").hidden) ui("CaptionDone").click();
      else requestClose();
    });
    $("todoDialog").addEventListener("close", () => {
      if (ui("Dialog").open) ui("Dialog").close();
      else if (session) reset();
    });
    click("Close", requestClose);
    click("Save", applyPhotos);
    $("photoEditorContinue").addEventListener("click", () => $("photoDiscardDialog").close());
    $("photoEditorDiscard").addEventListener("click", () => {
      $("photoDiscardDialog").close();
      ui("Dialog").close();
    });
    for (const [id, delta] of [["Prev",-1],["Next",1]]) {
      click(id, () => { if (cacheResult()) displayPhoto(editor.index + delta); });
    }
    click("Undo", () => historyStep(false));
    click("Redo", () => historyStep(true));
    click("More", () => ui("More").setAttribute("aria-expanded", String(ui("More").getAttribute("aria-expanded") !== "true")));
    on("Tools", "click", event => {
      const button = event.target.closest("button");
      if (!button || button === ui("More")) return;
      ui("More").setAttribute("aria-expanded", "false");
      if (!button.dataset.photoTool) return;
      editor.selectedId = "";
      if (button.dataset.photoTool === "text") { startText(); return; }
      editor.tool = button.dataset.photoTool;
      syncUi();
      if (editor.tool === "marker") hint("Flomaster");
    });
    click("RotateLeft", () => rotatePhotoEditor(-1));
    click("RotateRight", () => rotatePhotoEditor(1));
    click("Crop", beginCrop);
    click("Fit", fit);
    click("ZoomIn", () => zoom(1.3));
    click("ZoomOut", () => zoom(1 / 1.3));
    click("Clear", () => change({ ...editor.scene, items: [] }));
    click("Delete", () => change({ ...editor.scene, items: editor.scene.items.filter(item => item.id !== editor.selectedId) }));
    click("FinishText", () => { editor.selectedId = ""; syncUi(); });
    click("EditText", () => startText(selected()));
    click("CaptionToggle", () => {
      ui("CaptionBox").hidden = !ui("CaptionBox").hidden;
      syncUi();
      if (!ui("CaptionBox").hidden) ui("Caption").focus({ preventScroll: true });
    });
    click("CaptionDone", () => { ui("CaptionBox").hidden = true; syncUi(); });
    on("Caption", "input", () => { editor.comment = ui("Caption").value; });
    on("Caption", "keydown", event => {
      if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); ui("CaptionDone").click(); }
    });
    click("ConfirmPending", confirmPending);
    click("CancelPending", cancelPending);
    on("Text", "input", updateTextDraft);
    on("Text", "keydown", event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        confirmPending();
      }
    });
    click("Colors", event => {
      const color = event.target.closest("[data-ink]")?.dataset.ink;
      if (color) chooseColor(color);
    });
    on("Color", "change", () => chooseColor(ui("Color").value));
    for (const [id, factor] of [["TextLarger", 1.15],["TextSmaller", 1 / 1.15]]) {
      click(id, () => adjust({ size: clamp(active().size * factor, .1, 2048) }));
    }
    for (const id of ["TextRotation", "Size"]) {
      let adjusting = false;
      on(id, "input", () => {
        const value = Number(ui(id).value);
        if (id === "TextRotation") {
          adjust({ rotation: degrees(value - editor.scene.turn * 90) }, adjusting);
        } else {
          session.style.size = value;
          if (selected()) adjust({ size: clamp(value * (selected().type === "marker" ? 4 : 1) / editor.scale, .1, 2048) }, adjusting);
          storeStyle();
        }
        adjusting = true;
      });
      on(id, "change", () => { adjusting = false; });
    }
    on("Shell", "pointerdown", pointerDown);
    on("Shell", "pointermove", pointerMove);
    for (const name of ["pointerup","pointercancel","lostpointercapture"]) on("Shell", name, pointerUp);
    on("Shell", "contextmenu", event => event.preventDefault());
    shell.addEventListener("wheel", event => {
      if (!editor) return;
      event.preventDefault();
      zoom(event.deltaY > 0 ? .85 : 1.18, point(event), point(event));
    }, { passive: false });
    on("Dialog", "keydown", event => {
      if (!editor || event.target.matches("input,textarea")) return;
      if (event.code === "Space" && !event.target.matches("button")) editor.space = true;
      if (editor.text || editor.crop) return;
      if (event.key === "Delete" && selected()) ui("Delete").click();
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        historyStep(event.shiftKey);
      }
    });
    on("Dialog", "keyup", event => { if (editor && event.code === "Space") editor.space = false; });
  }
  return { openPhotoEditor, installPhotoEditor };
}
