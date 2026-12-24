// editor/media-preview: explicit dependencies; factory creation has no I/O or UI effects.
function createMediaPreview({
  $,
  state,
  escapeHtml,
  openTodoDialog,
  openPhotoEditor,
  showNotice,
  moduleValues
}) {
function attachmentSource(photo) {
      return String(photo?.data || photo?.url || "");
    }

function attachmentThumbnailSource(photo) {
      const thumbnail = String(photo?.thumbnailData || photo?.thumbnailUrl || "");
      if (thumbnail) return thumbnail;
      const source = attachmentSource(photo);
      // Legacy photographs may not have a generated thumbnail. Use their
      // protected original URL as a lazy-loaded fallback in the report.
      return /^data:image\//i.test(source) || /^\/api\/attachments\//.test(source) ? source : "";
    }

function isPdfAttachment(photo) {
      return String(photo?.mimeType || "").toLowerCase() === "application/pdf"
        || attachmentSource(photo).startsWith("data:application/pdf;base64,")
        || /\.pdf$/i.test(String(photo?.name || ""));
    }

function isVideoAttachment(photo) {
      return String(photo?.mimeType || "").toLowerCase().startsWith("video/")
        || /\.(mp4|mov|m4v|webm|avi|mkv)$/i.test(String(photo?.name || ""));
    }

function attachmentLabel(photo) {
      if (isVideoAttachment(photo)) return "Video";
      if (isPdfAttachment(photo)) return "PDF dokument";
      return "Fotografija";
    }

function attachmentDisplayName(photo) {
      return String(photo?.name || "").trim() || attachmentLabel(photo);
    }

function attachmentSymbolMarkup(photo) {
      const type = isVideoAttachment(photo) ? "video" : isPdfAttachment(photo) ? "pdf" : "photo";
      const label = type === "video" ? "VIDEO" : type === "pdf" ? "PDF" : "FOTO";
      return `<span class="todo-attachment-file-icon is-${type}" aria-hidden="true">${label}</span>`;
    }

function pdfThumbnailMarkup(photo, showBadge = false) {
      const thumbnail = attachmentThumbnailSource(photo);
      if (!thumbnail) return "PDF";
      return `<img src="${escapeHtml(thumbnail)}" alt="Predogled prve strani PDF">${showBadge ? `<span class="pdf-thumbnail-badge">PDF</span>` : ""}`;
    }

function pointerGestureMetrics(pointers, predicate = null) {
      const source = [...pointers.values()];
      const points = (predicate ? source.filter(predicate) : source).slice(0, 2);
      if (points.length < 2) return null;
      const [first, second] = points;
      return {
        distance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
        center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 }
      };
    }

function scrollerViewportCenter(scroller) {
      const rect = scroller.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }

function setZoomedElementWidth(scroller, element, width, anchor = null) {
      const before = element.getBoundingClientRect();
      const ratioX = anchor && before.width ? (anchor.x - before.left) / before.width : 0.5;
      const ratioY = anchor && before.height ? (anchor.y - before.top) / before.height : 0.5;
      element.style.width = `${Math.max(1, Math.round(width))}px`;
      if (!anchor || !before.width || !before.height) return;
      const after = element.getBoundingClientRect();
      scroller.scrollLeft += after.left + ratioX * after.width - anchor.x;
      scroller.scrollTop += after.top + ratioY * after.height - anchor.y;
    }

function setAttachmentPreviewZoom(value, anchor = null) {
      const preview = state.attachmentPreview;
      const image = $("attachmentPreviewImage");
      const body = image.closest(".attachment-preview-body");
      const zoom = Math.max(10, Math.min(500, Number(value) || 100));
      if (preview) preview.zoom = zoom;
      $("attachmentPreviewZoomValue").textContent = `${Math.round(zoom)} %`;
      if (image.naturalWidth && body) setZoomedElementWidth(body, image, image.naturalWidth * zoom / 100, anchor);
    }

function fitAttachmentPreview() {
      const image = $("attachmentPreviewImage");
      const body = image.closest(".attachment-preview-body");
      if (!image.naturalWidth || !image.naturalHeight || !body) return;
      // Measure the actual space left by the caption and wrapping toolbar.
      image.style.width = "";
      const widthRatio = Math.max(0.1, (body.clientWidth - 20) / image.naturalWidth);
      const heightRatio = Math.max(0.1, (body.clientHeight - 20) / image.naturalHeight);
      const zoom = Math.min(100, Math.floor(Math.min(widthRatio, heightRatio) * 100));
      setAttachmentPreviewZoom(Math.max(10, zoom));
      body.scrollLeft = 0;
      body.scrollTop = 0;
    }

function flushAttachmentPreviewGesture(preview = state.attachmentPreview) {
      if (!preview || state.attachmentPreview !== preview) return;
      preview.gestureFrame = 0;
      const pending = preview.pendingGesture;
      preview.pendingGesture = null;
      if (!pending) return;
      const body = $("attachmentPreviewImage").closest(".attachment-preview-body");
      const gesture = preview.gesture;
      if (!body || !gesture) return;
      if (pending.type === "pinch") {
        if (preview.pointers.size < 2 || gesture.type !== "pinch") return;
        const rawRatio = pending.metrics.distance / Math.max(1, gesture.lastDistance);
        const ratio = Math.max(0.8, Math.min(1.25, rawRatio));
        // Scale around the previous finger centre, then move the image by the
        // centre delta.  These are complementary operations, not competing
        // anchor points.
        if (Math.abs(rawRatio - 1) >= 0.004) setAttachmentPreviewZoom(preview.zoom * ratio, gesture.lastCenter);
        body.scrollLeft -= pending.metrics.center.x - gesture.lastCenter.x;
        body.scrollTop -= pending.metrics.center.y - gesture.lastCenter.y;
        preview.gesture = { type: "pinch", lastDistance: pending.metrics.distance, lastCenter: pending.metrics.center };
        return;
      }
      if (pending.type !== "pan" || gesture.type !== "pan" || gesture.pointerId !== pending.pointerId) return;
      body.scrollLeft -= pending.x - gesture.lastX;
      body.scrollTop -= pending.y - gesture.lastY;
      preview.gesture = { type: "pan", pointerId: pending.pointerId, lastX: pending.x, lastY: pending.y };
    }

function queueAttachmentPreviewGesture(preview, next) {
      if (!preview || state.attachmentPreview !== preview) return;
      preview.pendingGesture = next;
      if (preview.gestureFrame) return;
      preview.gestureFrame = requestAnimationFrame(() => flushAttachmentPreviewGesture(preview));
    }

function previewableAttachmentPhotos(photos) {
      return (photos || []).filter((item) => !isPdfAttachment(item) && !isVideoAttachment(item) && Boolean(attachmentSource(item)));
    }

function updateAttachmentPreviewNavigation() {
      const preview = state.attachmentPreview;
      const navigation = $("attachmentPreviewNavigation");
      const count = preview?.photos?.length || 0;
      navigation.hidden = count < 2;
      const previous = $("attachmentPreviewPrevious");
      const next = $("attachmentPreviewNext");
      const focused = document.activeElement;
      previous.disabled = !preview || preview.index <= 0;
      next.disabled = !preview || preview.index >= count - 1;
      if (focused === next && next.disabled) previous.focus({ preventScroll: true });
      if (focused === previous && previous.disabled) next.focus({ preventScroll: true });
      $("attachmentPreviewPosition").textContent = count > 1 ? `${preview.index + 1}/${count}` : "";
    }

function editablePhotoComment(photo) {
      // A report may show the same ID as an open editor. Only use the live
      // draft object, and always honor the form's current edit permissions.
      const task = $("todoDialog").open && state.todoDialogPhotos.includes(photo);
      const advance = $("advanceDialog").open && state.advancePhotos?.includes(photo);
      if ((!task && !advance) || (task && state.todoHistoryPreviewActive)) return null;
      const list = $(task ? "todoFormPhotoList" : "advancePhotoList");
      const key = task ? "photoCommentId" : "advancePhotoCommentId";
      return [...list.querySelectorAll(".todo-form-photo-comment")].find(input =>
        input.dataset[key] === photo.id && !input.matches(":disabled") && !input.readOnly
      ) || null;
    }

function syncPreviewCaption(photo) {
      const input = editablePhotoComment(photo);
      const comment = $("attachmentPreviewComment");
      comment.readOnly = !input;
      comment.value = input ? input.value : photo.comment || "";
      comment.scrollTop = 0;
      $("attachmentPreviewCaption").hidden = !input && !comment.value;
      $("attachmentPreviewEdit").hidden = $("advanceDialog").open
        || ($("todoDialog").open ? !input : !state.attachmentPreview?.todoId);
    }

function showAttachmentPreviewPhoto(photo) {
      const preview = state.attachmentPreview;
      if (!preview || !photo) return;
      preview.photo = photo;
      syncPreviewCaption(photo);
      $("attachmentPreviewTitle").textContent = "Fotografija";
      const image = $("attachmentPreviewImage");
      image.alt = "Predogled fotografije";
      image.onload = () => requestAnimationFrame(fitAttachmentPreview);
      image.src = attachmentSource(photo);
      if (image.complete) requestAnimationFrame(fitAttachmentPreview);
      updateAttachmentPreviewNavigation();
    }

function moveAttachmentPreview(offset) {
      const preview = state.attachmentPreview;
      if (!preview?.photos?.length) return;
      const index = Math.max(0, Math.min(preview.photos.length - 1, preview.index + offset));
      if (index === preview.index) return;
      preview.index = index;
      showAttachmentPreviewPhoto(preview.photos[index]);
    }

function openAttachmentPreview(photo, context = {}) {
      if (isPdfAttachment(photo) || isVideoAttachment(photo)) {
        const link = document.createElement("a");
        link.href = attachmentSource(photo);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        document.body.appendChild(link);
        link.click();
        link.remove();
        return;
      }
      const candidates = previewableAttachmentPhotos(context.photos || [photo]);
      const photos = candidates.includes(photo) ? candidates : [photo];
      const index = photos.indexOf(photo);
      state.attachmentPreview = {
        photo,
        todoId: context.todoId || "",
        photos,
        index,
        zoom: 100,
        pointers: new Map(),
        gesture: null,
        gestureFrame: 0,
        pendingGesture: null
      };
      const image = $("attachmentPreviewImage");
      image.draggable = false;
      const dialog = $("attachmentPreviewDialog");
      if (!dialog.open) dialog.showModal();
      showAttachmentPreviewPhoto(state.attachmentPreview.photo);
    }


function renderTodoPhotoHtml(todo) {
      if (!(todo.photos || []).length) return "";
      return `<div class="todo-photos-inline">${todo.photos.map((photo) => {
        const label = attachmentLabel(photo);
        const name = attachmentDisplayName(photo);
        const thumbnail = !isPdfAttachment(photo) && !isVideoAttachment(photo) ? attachmentThumbnailSource(photo) : "";
        const media = `<button class="todo-image-preview" type="button" data-photo-id="${escapeHtml(photo.id)}" aria-label="Odpri prilogo ${escapeHtml(name)}">${thumbnail ? `<img src="${escapeHtml(thumbnail)}" alt="">` : attachmentSymbolMarkup(photo)}</button>`;
        return `<article class="photo-card">
          ${media}
          <div>
            <strong>${escapeHtml(name)}</strong>
            <span class="todo-meta">${escapeHtml(label)}</span>
            ${photo.comment ? `<span class="todo-meta">${escapeHtml(photo.comment)}</span>` : ""}
          </div>
        </article>`;
      }).join("")}</div>`;
    }


function finishAttachmentPreviewPointer(event) {
      const preview = state.attachmentPreview;
      if (!preview) return;
      if (preview.gestureFrame) cancelAnimationFrame(preview.gestureFrame);
      preview.gestureFrame = 0;
      flushAttachmentPreviewGesture(preview);
      preview.pointers.delete(event.pointerId);
      preview.pendingGesture = null;
      const remaining = [...preview.pointers.entries()][0];
      if (remaining) {
        preview.gesture = { type: "pan", pointerId: remaining[0], lastX: remaining[1].x, lastY: remaining[1].y };
      } else {
        preview.gesture = null;
        moduleValues.attachmentPreviewBody.classList.remove("is-panning");
      }
    }

function installMediaPreviewBindings1() {
    $("attachmentPreviewZoomOut").addEventListener("click", () => {
      const body = $("attachmentPreviewImage").closest(".attachment-preview-body");
      setAttachmentPreviewZoom((state.attachmentPreview?.zoom || 100) / 1.25, scrollerViewportCenter(body));
    });
    $("attachmentPreviewZoomIn").addEventListener("click", () => {
      const body = $("attachmentPreviewImage").closest(".attachment-preview-body");
      setAttachmentPreviewZoom((state.attachmentPreview?.zoom || 100) * 1.25, scrollerViewportCenter(body));
    });
    $("attachmentPreviewFit").addEventListener("click", fitAttachmentPreview);
    $("attachmentPreviewPrevious").addEventListener("click", () => moveAttachmentPreview(-1));
    $("attachmentPreviewNext").addEventListener("click", () => moveAttachmentPreview(1));
    $("attachmentPreviewComment").addEventListener("input", event => {
      const photo = state.attachmentPreview?.photo;
      if (!photo) return;
      const comment = event.currentTarget;
      const input = editablePhotoComment(photo);
      if (comment.readOnly || !input) return syncPreviewCaption(photo);
      // The form stores a single-line caption. Route edits through its usual
      // input handler so both the attachment and the creation draft update.
      input.value = comment.value.replace(/[\r\n]+/g, " ").slice(0, 500);
      if (input.value !== comment.value) comment.value = input.value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    $("attachmentPreviewDialog").addEventListener("keydown", event => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.target === $("attachmentPreviewComment")) {
        if (event.key === "Enter") {
          event.preventDefault();
          event.target.blur();
        }
        return;
      }
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      moveAttachmentPreview(event.key === "ArrowLeft" ? -1 : 1);
    });
}

function installMediaPreviewBindings2() {
    moduleValues.attachmentPreviewBody.addEventListener("pointerdown", (event) => {
      const preview = state.attachmentPreview;
      if (!preview || (event.pointerType === "mouse" && event.button !== 0)) return;
      event.preventDefault();
      moduleValues.attachmentPreviewBody.setPointerCapture(event.pointerId);
      if (preview.gestureFrame) cancelAnimationFrame(preview.gestureFrame);
      preview.gestureFrame = 0;
      flushAttachmentPreviewGesture(preview);
      preview.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      moduleValues.attachmentPreviewBody.classList.add("is-panning");
      if (preview.pointers.size >= 2) {
        const metrics = pointerGestureMetrics(preview.pointers);
        preview.pendingGesture = null;
        preview.gesture = metrics ? { type: "pinch", lastDistance: metrics.distance, lastCenter: metrics.center } : null;
      } else {
        preview.gesture = { type: "pan", pointerId: event.pointerId, lastX: event.clientX, lastY: event.clientY };
      }
    });
    moduleValues.attachmentPreviewBody.addEventListener("pointermove", (event) => {
      const preview = state.attachmentPreview;
      if (!preview?.pointers.has(event.pointerId)) return;
      event.preventDefault();
      preview.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (preview.pointers.size >= 2) {
        const metrics = pointerGestureMetrics(preview.pointers);
        if (!metrics) return;
        if (preview.gesture?.type !== "pinch") {
          preview.gesture = { type: "pinch", lastDistance: metrics.distance, lastCenter: metrics.center };
          return;
        }
        queueAttachmentPreviewGesture(preview, { type: "pinch", metrics });
        return;
      }
      const gesture = preview.gesture;
      if (gesture?.type !== "pan" || gesture.pointerId !== event.pointerId) return;
      queueAttachmentPreviewGesture(preview, { type: "pan", pointerId: event.pointerId, x: event.clientX, y: event.clientY });
    });
    moduleValues.attachmentPreviewBody.addEventListener("pointerup", finishAttachmentPreviewPointer);
    moduleValues.attachmentPreviewBody.addEventListener("pointercancel", finishAttachmentPreviewPointer);
    moduleValues.attachmentPreviewBody.addEventListener("lostpointercapture", finishAttachmentPreviewPointer);
    $("attachmentPreviewEdit").addEventListener("click", async () => {
      const preview = state.attachmentPreview;
      if (!preview?.photo) return;
      try {
        $("attachmentPreviewDialog").close();
        if (!$("todoDialog").open) {
          const todo = state.todos.find((item) => item.id === preview.todoId);
          if (!todo) return;
          await openTodoDialog(todo);
        }
        if (!$("todoDialog").open) return;
        const photo = state.todoDialogPhotos.find((item) => item.id === preview.photo.id);
        if (photo && editablePhotoComment(photo)) openPhotoEditor(photo);
      } catch (error) {
        showNotice(error.message);
      }
    });
    $("attachmentPreviewDialog").addEventListener("close", () => {
      const preview = state.attachmentPreview;
      if (preview?.gestureFrame) cancelAnimationFrame(preview.gestureFrame);
      const image = $("attachmentPreviewImage");
      image.removeAttribute("src");
      image.style.width = "";
      $("attachmentPreviewComment").value = "";
      $("attachmentPreviewComment").readOnly = true;
      $("attachmentPreviewCaption").hidden = true;
      state.attachmentPreview = null;
      const body = image.closest(".attachment-preview-body");
      body.scrollLeft = 0;
      body.scrollTop = 0;
      body.classList.remove("is-panning");
    });
    $("attachmentPreviewDialog").addEventListener("click", (event) => {
      if (event.target === event.currentTarget) event.currentTarget.close();
    });
}

  return {
    attachmentSource,
    attachmentThumbnailSource,
    isPdfAttachment,
    isVideoAttachment,
    attachmentLabel,
    attachmentDisplayName,
    attachmentSymbolMarkup,
    openAttachmentPreview,
    renderTodoPhotoHtml,
    installMediaPreviewBindings1,
    installMediaPreviewBindings2
  };
}
