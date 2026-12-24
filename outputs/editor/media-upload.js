// editor/media-upload: explicit dependencies; factory creation has no I/O or UI effects.
function createMediaUpload({
  $,
  state,
  api,
  attachmentDisplayName,
  clearFormValidationError,
  attachmentSource,
  attachmentSymbolMarkup,
  attachmentThumbnailSource,
  createLocalUuid,
  createPdfThumbnailSafely,
  escapeHtml,
  findTodoClient,
  isNewTodoCreationDialog,
  isPdfAttachment,
  isSupportedImageFile,
  isVideoAttachment,
  normalizeClientName,
  openAttachmentPreview,
  openPhotoEditor,
  refreshSessionSecurityContext,
  scheduleTodoCreationDraftSave,
  shareTodoAttachment,
  showNotice,
  todoAttachmentFromFile,
  todoAttachmentsDataLength,
  moduleValues
}) {
function todoWorkspaceFileInfo(value) {
      try {
        const url = new URL(String(value || "").trim());
        if (url.protocol !== "https:" || url.hostname !== "docs.google.com") return null;
        const match = url.pathname.match(/^\/(document|spreadsheets)\/d\/([A-Za-z0-9_-]{10,200})(?:\/|$)/);
        if (!match) return null;
        return {
          kind: match[1] === "document" ? "document" : "spreadsheet",
          fileId: match[2],
          url: url.toString()
        };
      } catch {
        return null;
      }
    }

function todoDriveFileLabel(file) {
      if (file?.kind === "spreadsheet") return "Preglednica";
      if (file?.kind === "video") return "Video";
      return "Dokument";
    }

function renderTodoDriveFilesHtml(files, { removable = false } = {}) {
      return (files || []).map((file) => `
        <div class="todo-drive-file-row">
          <a class="todo-drive-file-link" href="${escapeHtml(file.url)}" target="_blank" rel="noopener noreferrer">
            <span class="todo-drive-kind">${todoDriveFileLabel(file)}</span>
            <span>${escapeHtml(file.name || `Google ${todoDriveFileLabel(file)}`)}</span>
          </a>
          ${removable ? `<button class="danger remove-todo-drive-file" type="button" data-drive-file-id="${escapeHtml(file.id)}">Odstrani</button>` : ""}
        </div>
      `).join("");
    }

function renderTodoFormDriveFiles() {
      $("todoFormDriveFileList").innerHTML = renderTodoDriveFilesHtml(state.todoDialogDriveFiles, { removable: true });
      if ($("todoDialog").open) scheduleTodoCreationDraftSave();
    }


async function createTodoGoogleDriveFile(kind) {
      const title = $("todoFormTask").value.trim();
      if (!title) {
        $("todoFormTask").focus();
        showNotice("Najprej vpiši ime opravila.");
        return;
      }
      const client = findTodoClient($("todoFormClient").value);
      const buttons = [...document.querySelectorAll("[data-create-drive]")];
      buttons.forEach((button) => { button.disabled = true; });
      try {
        const data = await api("/api/todos/drive-files", {
          method: "POST",
          body: JSON.stringify({
            kind,
            title,
            client: client?.name || normalizeClientName($("todoFormClient").value)
          })
        });
        if (!data?.driveFile) throw new Error("Google datoteke ni bilo mogoče ustvariti.");
        if (!state.todoDialogDriveFiles.some((file) => file.fileId === data.driveFile.fileId)) {
          state.todoDialogDriveFiles.push(data.driveFile);
          renderTodoFormDriveFiles();
        }
      } finally {
        buttons.forEach((button) => { button.disabled = false; });
      }
    }

function todoVideoMimeType(file) {
      const nativeType = String(file?.type || "").split(";", 1)[0].trim().toLowerCase();
      if (nativeType.startsWith("video/")) return nativeType;
      const name = String(file?.name || "").toLowerCase();
      const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "";
      return ({
        ".mp4": "video/mp4",
        ".m4v": "video/x-m4v",
        ".mov": "video/quicktime",
        ".webm": "video/webm",
        ".mkv": "video/x-matroska",
        ".avi": "video/x-msvideo",
        ".3gp": "video/3gpp"
      })[extension] || "application/octet-stream";
    }

function isTodoVideoFile(file) {
      return todoVideoMimeType(file).startsWith("video/");
    }

function setTodoVideoUploadStatus(message, stateName = "", percent = null) {
      const status = $("todoFormVideoStatus");
      const progress = $("todoFormVideoProgress");
      const label = status.querySelector("span");
      label.textContent = String(message || "");
      status.hidden = !message;
      status.classList.toggle("hidden", !message);
      progress.hidden = percent === null;
      progress.value = Math.max(0, Math.min(100, Number(percent) || 0));
      if (stateName) status.dataset.state = stateName;
      else delete status.dataset.state;
    }


const chunkSize = 4 * 1024 * 1024;

function postUploadPart(upload, path, start, end, onProgress, csrfRetried = false) {
      return new Promise((resolve, reject) => {
        if (upload.cancelled || upload.userId !== state.user?.id) return reject(new Error("Prenos preklican."));
        const { file } = upload;
        const request = upload.request = new XMLHttpRequest();
        request.open("POST", path, true);
        request.timeout = moduleValues.appConfig.network.uploadTimeoutSeconds * 1000;
        request.responseType = "json";
        request.withCredentials = true;
        request.setRequestHeader("Content-Type", upload.mimeType);
        request.setRequestHeader("X-Indus-File-Name", encodeURIComponent(file.name));
        if (upload.isDraft) request.setRequestHeader("X-Indus-Attachment-Purpose", "draft");
        if (upload.path) request.setRequestHeader("Content-Range", "bytes " + start + "-" + (end - 1) + "/" + file.size);
        if (state.csrfToken) request.setRequestHeader("X-CSRF-Token", state.csrfToken);
        request.upload.addEventListener("progress", event => {
          if (event.lengthComputable) onProgress(Math.min(100, Math.floor(100 * (start + event.loaded) / file.size)));
        });
        request.addEventListener("load", async () => {
          const data = request.response;
          if (!csrfRetried && request.status === 403 && /varnostna potrditev seje manjka/i.test(data?.error || "") && navigator.onLine) {
            try {
              await refreshSessionSecurityContext();
              resolve(await postUploadPart(upload, path, start, end, onProgress, true));
            } catch (error) { reject(error); }
            return;
          }
          if (request.status < 200 || request.status >= 300 || !data) {
            const error = new Error(data?.error || "Nalaganje ni uspelo (HTTP " + request.status + ").");
            error.status = request.status;
            error.offset = data?.offset;
            return reject(error);
          }
          resolve(data);
        });
        const disconnected = () => reject(Object.assign(new Error("Povezava med nalaganjem je bila prekinjena."), { status: 0 }));
        request.addEventListener("error", disconnected);
        request.addEventListener("timeout", disconnected);
        request.addEventListener("abort", () => reject(new Error("Nalaganje je bilo prekinjeno.")));
        request.send(upload.path ? file.slice(start, end) : file);
      });
    }

async function sendAttachmentFile(upload, onProgress) {
      const { file, kind } = upload;
      let start = 0;
      if (upload.path) {
        // The last HTTP reply may have been lost. Trust only the offset
        // committed on the server, not the browser's progress event.
        const saved = await api(upload.path, { recoverSession: false }).catch(error => {
          if (error.status === 404) return { offset: 0 };
          throw error;
        });
        if (saved.photo) return saved;
        if (!Number.isSafeInteger(saved.offset) || saved.offset < 0 || saved.offset >= file.size) {
          throw new Error("Nadaljevanje prenosa ni mogoče.");
        }
        start = saved.offset;
      } else if (file.size > chunkSize) {
        upload.path = "/api/uploads/" + kind + "/" + createLocalUuid();
      }
      while (start < file.size) {
        onProgress(Math.floor(start * 100 / file.size));
        const end = Math.min(file.size, start + chunkSize);
        const data = await postUploadPart(upload, upload.path || "/api/todos/" + kind, start, end, onProgress);
        if (end === file.size && data.photo) return data;
        if (end === file.size || data.offset !== end) throw new Error("Manjka potrditev prenosa priloge.");
        start = end;
        upload.retries = 0;
      }
    }

async function uploadTodoPdfFile(file, onProgress, upload) {
      const maximum = moduleValues.appConfig.uploads.pdfMaxMb;
      if (!file.size || file.size > maximum * 1048576) throw new Error("PDF mora biti neprazen in velik največ " + maximum + " MB.");
      const data = await sendAttachmentFile(upload, onProgress);
      return { ...data.photo, temporaryUpload: true };
    }

function todoImageMimeType(file) {
      const nativeType = String(file?.type || "").split(";", 1)[0].trim().toLowerCase();
      const name = String(file?.name || "").toLowerCase();
      const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "";
      return ({
        ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
        ".gif": "image/gif", ".heic": "image/heic", ".heif": "image/heif", ".avif": "image/avif",
        ".tif": "image/tiff", ".tiff": "image/tiff", ".bmp": "image/bmp", ".jxl": "image/jxl"
      })[extension] || (nativeType.startsWith("image/") ? nativeType : "application/octet-stream");
    }

function isTodoImageFile(file) {
      return todoImageMimeType(file).startsWith("image/");
    }

function canFallbackToBrowserImageProcessing(file) {
      const type = todoImageMimeType(file);
      return isSupportedImageFile(file) && type !== "image/heic" && type !== "image/heif";
    }


// Blob URLs and requests belong only to the editor. Keep the original File
// separately until save, in case the task has to be queued offline.
const localUploads = new Map();
const stagedFiles = new WeakMap();
const renewalAttempts = new WeakMap();
const pendingLifetime = 14 * 24 * 60 * 60 * 1000;
const photoRows = new WeakMap();
const taskTarget = {
      dialog: "todoDialog", list: "todoFormPhotoList", form: "todoForm", field: "todoFormAttachments",
      inputs: ["todoFormAttachmentInput", "todoFormCameraInput", "todoFormVideoInput"],
      get photos() { return state.todoDialogPhotos; },
      get limit() { return moduleValues.maxTodoAttachments; }
    };
const proofTarget = {
      dialog: "advanceDialog", list: "advancePhotoList", form: "advanceForm", field: "advancePhotoList",
      inputs: ["advancePhotoInput", "advanceCameraInput", "advancePdfInput"],
      get photos() { return state.advancePhotos; },
      limit: 8
    };

function releaseLocalUpload(photo, completed = false) {
      const upload = localUploads.get(photo);
      if (!upload) return;
      upload.cancelled = true;
      clearTimeout(upload.timer);
      if (!completed) {
        upload.request?.abort();
        if (upload.path && upload.userId === state.user?.id) {
          api(upload.path, { method: "DELETE", recoverSession: false }).catch(() => {});
        }
      }
      if (upload?.url) URL.revokeObjectURL(upload.url);
      localUploads.delete(photo);
    }

function newUploadDraft(file, target) {
      const video = isTodoVideoFile(file);
      const pdf = !video && isPdfAttachment({ name: file.name, mimeType: file.type });
      const kind = video ? "video" : pdf ? "pdf" : "image";
      const limits = moduleValues.appConfig.uploads;
      if (target === proofTarget && video) throw new Error("Za dokazilo izberi sliko ali PDF.");
      if (!pdf && !video && !isTodoImageFile(file)) throw new Error(target === proofTarget ? "Izberi sliko ali PDF." : "Izberi sliko, PDF ali video.");
      if (!file.size) throw new Error("Datoteka je prazna.");
      if (file.size > limits[kind + "MaxMb"] * 1048576) {
        throw new Error("Največja dovoljena velikost je " + limits[kind + "MaxMb"] + " MB.");
      }
      const draft = {
        id: createLocalUuid(), name: file.name, comment: "",
        mimeType: video ? todoVideoMimeType(file) : pdf ? "application/pdf" : todoImageMimeType(file),
        uploading: true, uploadKind: kind, uploadPercent: 0,
        createdByName: state.user?.name || ""
      };
      const url = kind === "image" ? URL.createObjectURL(file) : "";
      localUploads.set(draft, { file, url, target, kind, mimeType: draft.mimeType, retries: 0,
        userId: state.user?.id, waiting: true, isDraft: target === taskTarget && isNewTodoCreationDialog() });
      return draft;
    }

function progressText(photo) {
      if (localUploads.get(photo)?.waiting) return "Čaka na nalaganje";
      if (photo.uploadPercent === 100) return "Preneseno · čakam na potrditev …";
      const kind = photo.uploadKind === "image" ? "sliko" : photo.uploadKind === "pdf" ? "PDF" : "video";
      return "Nalagam " + kind + ": " + photo.uploadPercent + " %";
    }

function updateProgress(photo, percent) {
      photo.uploadPercent = percent;
      const row = photoRows.get(photo);
      if (!row) return;
      row.querySelector("progress").value = percent;
      row.querySelector(".todo-form-video-progress-label").textContent = progressText(photo);
    }

async function transferAttachment(draft, upload) {
      const { file } = upload;
      const onProgress = percent => {
        if (localUploads.get(draft) === upload) updateProgress(draft, percent);
      };
      if (draft.uploadKind === "video") {
        const data = await sendAttachmentFile(upload, onProgress);
        return { ...data.photo, temporaryUpload: true };
      }
      if (draft.uploadKind === "pdf") {
        return todoAttachmentFromFile(file, { upload, onProgress, onThumbnail(data) {
          if (localUploads.get(draft) !== upload) return;
          upload.thumbnail = data;
          renderPhotoPreview(draft);
        } });
      }
      if (!navigator.onLine && !upload.path && canFallbackToBrowserImageProcessing(file)) {
        // A newly selected offline photo can still travel with the task.
        const fallback = await todoAttachmentFromFile(file);
        if (todoAttachmentsDataLength(upload.target.photos) + fallback.data.length > 4_800_000) {
          throw new Error("Priloge so skupaj prevelike. Odstrani katero ali poskusi znova.");
        }
        return fallback;
      }
      return (await sendAttachmentFile(upload, onProgress)).photo;
    }

async function uploadAttachment(draft) {
      const upload = localUploads.get(draft);
      if (!upload || upload.userId !== state.user?.id || upload.running) return;
      const { target } = upload;
      if (!$(target.dialog).open || !target.photos.includes(draft)) return;
      upload.waiting = false;
      upload.running = true;
      upload.retryable = false;
      clearTimeout(upload.timer);
      draft.uploading = true;
      delete draft.uploadError;
      renderAttachmentList(target);
      updateProgress(draft, 0);
      try {
        const photo = await transferAttachment(draft, upload);
        if (localUploads.get(draft) !== upload || upload.userId !== state.user?.id || !$(target.dialog).open || !target.photos.includes(draft)) {
          if (photo.uploadId) discardTemporaryTodoAttachment(photo);
          releaseLocalUpload(draft);
          return;
        }
        if (photo.attachmentId && target.photos.some(item => item.attachmentId === photo.attachmentId)) {
          if (photo.uploadId) discardTemporaryTodoAttachment(photo);
          throw new Error("Ta datoteka je že med prilogami. Odstrani dvojnik.");
        }
        if (target === taskTarget && photo.uploadId) {
          stagedFiles.set(draft, { file: upload.file, kind: upload.kind, mimeType: upload.mimeType, userId: upload.userId });
        }
        releaseLocalUpload(draft, true);
        // Keep the row and its live input, not the empty server comment.
        Object.assign(draft, photo, { comment: draft.comment });
        delete draft.uploading;
        delete draft.uploadKind;
        delete draft.uploadPercent;
      } catch (error) {
        if (!localUploads.has(draft)) return;
        draft.uploading = false;
        draft.uploadError = String(error?.message || "Prenos priloge ni uspel.");
        upload.retryable = [0, 408, 429, 502, 503, 504].includes(error.status)
          || (error.status === 409 && upload.path && Number.isSafeInteger(error.offset));
        if (upload.retryable && upload.retries < 4) {
          draft.uploadError += navigator.onLine ? " Prenos bom ponovil." : " Nadaljujem ob vrnitvi povezave.";
          if (navigator.onLine) upload.timer = window.setTimeout(() => {
            if (navigator.onLine && upload.retryable) uploadAttachment(draft);
          }, 3000 * 2 ** upload.retries++);
        }
      } finally {
        upload.running = false;
      }
      renderAttachmentList(target);
    }

function addTodoDriveLink() {
      const input = $("todoFormDriveLink");
      const info = todoWorkspaceFileInfo(input.value);
      if (!info) {
        showNotice("Prilepi povezavo do Google Dokumenta ali Google Preglednice.");
        return;
      }
      if (state.todoDialogDriveFiles.some((file) => file.fileId === info.fileId)) {
        input.value = "";
        return;
      }
      state.todoDialogDriveFiles.push({
        id: createLocalUuid(),
        kind: info.kind,
        fileId: info.fileId,
        url: info.url,
        name: info.kind === "document" ? "Google Dokument" : "Google Preglednica",
        managed: false,
        ownerEmail: ""
      });
      input.value = "";
      $("todoFormDriveLinkPanel").classList.add("hidden");
      renderTodoFormDriveFiles();
    }

function scheduleTodoFormPhotoPreviews() {
      if (moduleValues.todoDialogPhotoPreviewTimer) clearTimeout(moduleValues.todoDialogPhotoPreviewTimer);
      // Let the dialog paint first.  A busy event can contain many images and
      // previously all thumbnail requests started before the editor appeared.
      moduleValues.todoDialogPhotoPreviewTimer = window.setTimeout(() => {
        moduleValues.todoDialogPhotoPreviewTimer = 0;
        if ($("todoDialog").open) renderTodoFormPhotos({ imagePreviews: true });
      }, 180);
    }

function renderPhotoPreview(photo, imagePreviews = true) {
      const row = photoRows.get(photo);
      if (!row) return;
      const upload = localUploads.get(photo);
      const pending = Boolean(photo.uploading || photo.uploadError);
      const source = upload?.url || upload?.thumbnail || (!pending && imagePreviews && !isVideoAttachment(photo)
        && (isPdfAttachment(photo) ? photo.thumbnailData || photo.thumbnailUrl : attachmentThumbnailSource(photo))) || "";
      const preview = row.firstElementChild;
      if (preview.previewSource === source && preview.dataset.photoId === photo.id && preview.disabled === pending) return;
      preview.previewSource = source;
      preview.disabled = pending;
      preview.dataset.photoId = photo.id;
      const symbol = attachmentSymbolMarkup(photo);
      const thumb = source
        ? `<span class="todo-form-attachment-thumb"><img src="${escapeHtml(source)}" alt="" loading="lazy" decoding="async"></span>`
        : symbol;
      preview.innerHTML = thumb + "<span>" + escapeHtml(attachmentDisplayName(photo)) + "</span>";
      const image = preview.querySelector("img");
      if (image) image.onerror = () => {
        const original = !isPdfAttachment(photo) && attachmentSource(photo);
        if (original && image.getAttribute("src") !== original) { image.src = original; return; }
        // Some phones cannot decode HEIC locally. Never confuse that with
        // a failed upload or try to load a full PDF in an image element.
        if (pending || isPdfAttachment(photo)) image.parentElement.outerHTML = symbol;
        else image.parentElement.textContent = "Datoteka ni dosegljiva";
      };
    }

function renderPhotoRow(photo, imagePreviews, target) {
      const proof = target === proofTarget;
      let row = photoRows.get(photo);
      if (!row) {
        // Duplicated tasks deliberately clear the original attachment IDs.
        photo.id ||= createLocalUuid();
        row = document.createElement("div");
        row.className = "todo-form-photo-row";
        row.innerHTML = `<button class="todo-form-attachment-preview" type="button"></button>
          <div class="todo-form-attachment-detail">
            <input class="todo-form-photo-comment" type="text" maxlength="500" placeholder="Opis priloge">
            <div class="todo-form-photo-feedback"></div>
          </div>
          <div class="todo-form-photo-actions"></div>`;
        photoRows.set(photo, row);
        if (proof) row.firstElementChild.classList.add("advance-photo-preview");
      }
      const id = escapeHtml(photo.id);
      const input = row.querySelector("input");
      input.dataset[proof ? "advancePhotoCommentId" : "photoCommentId"] = photo.id;
      input.setAttribute("aria-label", "Opis priloge: " + attachmentDisplayName(photo));
      if (document.activeElement !== input) input.value = photo.comment || "";
      renderPhotoPreview(photo, imagePreviews);
      row.classList.toggle("todo-form-video-uploading", Boolean(photo.uploading));
      const feedback = row.querySelector(".todo-form-photo-feedback");
      const actions = row.querySelector(".todo-form-photo-actions");
      if (photo.uploading) {
        if (feedback.querySelector("progress")) return row;
        feedback.innerHTML = `<div class="todo-form-video-progress">
          <span class="todo-form-video-progress-label">${escapeHtml(progressText(photo))}</span>
          <progress aria-label="Nalaganje priloge" max="100" value="${Number(photo.uploadPercent) || 0}"></progress></div>`;
        actions.replaceChildren();
        return row;
      }
      const remove = `<button class="danger ${proof ? "remove-advance-photo" : "remove-todo-form-photo"}" type="button" data-photo-id="${id}">Odstrani</button>`;
      if (photo.uploadError) {
        if (feedback.querySelector(".todo-form-video-error")) return row;
        feedback.innerHTML = `<div class="todo-form-video-error" role="alert">${escapeHtml(photo.uploadError)}</div>`;
        actions.innerHTML = (localUploads.has(photo)
          ? `<button class="secondary retry-todo-form-photo" type="button" data-photo-id="${id}">Poskusi znova</button>`
          : `<button class="secondary reselect-todo-form-photo" type="button">Izberi znova</button>
             <input type="file" hidden data-reselect-photo-id="${id}" accept="image/*,application/pdf,.pdf${proof ? "" : ",video/*"}">`) + remove;
      } else if (!actions.childElementCount) {
        feedback.textContent = photo.data && !photo.attachmentId
          ? "Slika je pripravljena v napravi. Shrani obrazec, da jo pripneš."
          : photo.createdByName ? "Dodal: " + photo.createdByName : "";
        feedback.classList.add("todo-meta");
        actions.innerHTML = proof ? remove : `<button class="secondary share-todo-form-photo" type="button" data-photo-id="${id}" title="Deli prilogo" aria-label="Deli prilogo">&#128228;</button>${isPdfAttachment(photo) || isVideoAttachment(photo) ? "" : `<button class="secondary edit-todo-form-photo" type="button" data-photo-id="${id}">Uredi</button>`}${remove}`;
      }
      return row;
    }

function renderTodoFormPhotos({ imagePreviews = true } = {}) {
      renderAttachmentList(taskTarget, imagePreviews);
    }

function renderAdvancePhotos() {
      renderAttachmentList(proofTarget);
    }

function renderAttachmentList(target, imagePreviews = true) {
      const list = $(target.list);
      const photos = target.photos;
      for (const [draft, upload] of localUploads) {
        if (upload.target === target && !photos.includes(draft)) releaseLocalUpload(draft);
      }
      // Never replace a live comment input: moving it out of the DOM also
      // dismisses the phone keyboard and can interrupt composed text.
      const rows = photos.map(photo => renderPhotoRow(photo, imagePreviews, target));
      for (const child of [...list.children]) if (!rows.includes(child)) child.remove();
      rows.forEach((row, index) => {
        if (row !== list.children[index]) list.insertBefore(row, list.children[index] || null);
      });
      const ready = !photos.some(photo => photo.uploading || photo.uploadError);
      if (ready && $(target.field).classList.contains("is-invalid")) {
        clearFormValidationError($(target.form), $(target.field));
      }
      const capture = $(target === taskTarget ? "todoCaptureAgain" : "advanceCaptureAgain");
      capture.hidden = photos.length >= target.limit || !photos.some(photo => !isPdfAttachment(photo) && !isVideoAttachment(photo));
      if (target === proofTarget) return;
      const uploaded = photos.filter(photo => photo.temporaryUpload || photo.uploadId);
      if (uploaded.length && ready) {
        const label = uploaded.length === 1 && isPdfAttachment(uploaded[0]) ? "PDF je naložen." : "Priloge so naložene.";
        setTodoVideoUploadStatus(label + " Potrdi še shranjevanje obrazca.", "success");
      } else setTodoVideoUploadStatus("");
      if ($("todoDialog").open) scheduleTodoCreationDraftSave();
    }

async function attachmentDataForProcessing(photo) {
      if (photo?.data) return photo.data;
      const source = attachmentSource(photo);
      if (!source) return "";
      const response = await fetch(source, { credentials: "same-origin" });
      if (!response.ok) throw new Error("Priloge ni bilo mogoče prenesti.");
      const blob = await response.blob();
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("Priloge ni bilo mogoče prebrati."));
        reader.readAsDataURL(blob);
      });
    }

async function fillMissingPdfThumbnailsForDialog(photos) {
      for (const photo of photos) {
        if (!isPdfAttachment(photo) || photo.thumbnailData || photo.thumbnailUrl) continue;
        // Legacy inline PDFs are small. Streamed PDFs can be 50 MB: never
        // download/base64-decode those automatically on opening an event.
        if (photo.attachmentId && !photo.data) continue;
        const thumbnailData = await createPdfThumbnailSafely(await attachmentDataForProcessing(photo));
        if (state.todoDialogPhotos !== photos) return;
        const current = photos.find((item) => item.id === photo.id);
        if (!current || !thumbnailData) continue;
        current.thumbnailData = thumbnailData;
        renderTodoFormPhotos();
      }
    }

function prepareQueuedAttachments(operation) {
      const photos = operation.todo?.photos || [];
      const previous = operation.localFiles || [];
      operation.hasAttachments = photos.some(photo => photo.data || photo.uploadId);
      operation.localFiles = [];
      for (const photo of photos) {
        if (!photo.uploadId || (photo.data && !photo.imageEdit?.source.uploadId)) continue;
        const source = stagedFiles.get(photo);
        const prior = previous.find(row => row.uploadId === photo.uploadId && row.expiresAt > Date.now());
        if (prior) operation.localFiles.push(prior);
        else if (source && source.userId === operation.userId) {
          operation.localFiles.push({ ...source, uploadId: photo.uploadId, expiresAt: Date.now() + pendingLifetime });
        }
      }
    }

async function extendPendingAttachment(photo) {
      const path = "/api/attachments/" + encodeURIComponent(photo.attachmentId) + "/pending?uploadId=" + encodeURIComponent(photo.uploadId);
      const data = await api(path, { method: "POST", body: "{}", recoverSession: false });
      photo.uploadExpiresAt = data.expiresAt;
    }

function showUnavailableAttachment(error, photos) {
      if (error.code !== "ATTACHMENT_UNAVAILABLE" || !error.photoId) return;
      const target = photos === taskTarget.photos ? taskTarget : photos === proofTarget.photos ? proofTarget : null;
      const photo = target?.photos.find(item => item.id === error.photoId);
      if (!photo || photo.uploading || photo.uploadError) return;
      photo.uploadError = "Priloga ni več dosegljiva. Izberi jo znova.";
      renderAttachmentList(target);
    }

function renewDraftAttachments(photos) {
      if (!navigator.onLine) return;
      const now = Date.now();
      for (const photo of photos) {
        if (!photo.uploadId || (photo.data && !photo.imageEdit?.source.uploadId) || photo.uploadError || photo.queuedUpload
            || photo.uploadExpiresAt <= now || photo.uploadExpiresAt > now + pendingLifetime - 3600000
            || now - (renewalAttempts.get(photo) || 0) < 60000) continue;
        renewalAttempts.set(photo, now);
        extendPendingAttachment(photo).then(() => {
          if (photos === taskTarget.photos && isNewTodoCreationDialog()) scheduleTodoCreationDraftSave();
        }).catch(error => {
          if (error.status === 404) showUnavailableAttachment({ code: "ATTACHMENT_UNAVAILABLE", photoId: photo.id }, photos);
        });
      }
    }

async function refreshQueuedAttachments(operation) {
      if (operation.userId !== state.user?.id) return;
      let changed = false;
      for (const photo of operation.todo?.photos || []) {
        if (!photo.uploadId || (photo.data && !photo.imageEdit?.source.uploadId) || (photo.queueLeaseChecked && photo.uploadExpiresAt > Date.now())) continue;
        const source = operation.localFiles?.find(row => row.uploadId === photo.uploadId && row.expiresAt > Date.now() && row.userId === operation.userId);
        try {
          await extendPendingAttachment(photo);
        } catch (error) {
          if (error.status !== 404) throw error;
          // A lost save response may also mean the task already owns this
          // file. Let the server check existing references if no source remains.
          if (!source) continue;
          source.path ||= source.file.size > chunkSize ? "/api/uploads/" + source.kind + "/" + createLocalUuid() : "";
          const result = await sendAttachmentFile({ ...source, isDraft: true }, () => {});
          if (photo.imageEdit?.source.uploadId) {
            const { attachmentId, uploadId, uploadExpiresAt } = result.photo;
            photo.imageEdit.source = { attachmentId, uploadId };
            Object.assign(photo, { attachmentId, uploadId, uploadExpiresAt });
          } else Object.assign(photo, result.photo, { id: photo.id, comment: photo.comment });
          source.uploadId = photo.uploadId;
        }
        photo.queueLeaseChecked = true;
        changed = true;
      }
      return changed;
    }

function markTodoDialogAttachmentsSaved(photos = state.todoDialogPhotos, queued = false) {
      photos.forEach(photo => {
        stagedFiles.delete(photo);
        delete photo.temporaryUpload;
        if (queued && photo.uploadId) {
          photo.queuedUpload = true;
          return;
        }
        delete photo.queuedUpload;
        if (photo.imageEdit?.source) delete photo.imageEdit.source.uploadId;
        delete photo.uploadId;
        delete photo.uploadExpiresAt;
        const feedback = photoRows.get(photo)?.querySelector(".todo-form-photo-feedback");
        if (feedback && photo.data) feedback.textContent = photo.createdByName ? "Dodal: " + photo.createdByName : "";
      });
      if (photos === state.todoDialogPhotos) setTodoVideoUploadStatus("");
    }

async function discardTemporaryTodoAttachment(photo) {
      if (photo?.queuedUpload) return;
      if (!(photo?.uploadId || photo?.temporaryUpload) || !/^[a-f0-9]{64}$/.test(String(photo?.attachmentId || ""))) return;
      // Avoid a duplicate request if this same temporary video is removed and
      // the form is subsequently closed before the first cleanup completes.
      delete photo.temporaryUpload;
      try {
        const query = photo.uploadId ? "?uploadId=" + encodeURIComponent(photo.uploadId) : "";
        await api(`/api/attachments/${encodeURIComponent(photo.attachmentId)}/pending${query}`, { method: "DELETE", body: JSON.stringify({}) });
      } catch {
        // A saved attachment is no longer pending, so there is nothing to discard.
      }
    }

function discardTemporaryTodoAttachments(photos = state.todoDialogPhotos) {
      return Promise.all((photos || []).map((photo) => discardTemporaryTodoAttachment(photo)));
    }

async function handleTodoAttachmentsFromInput(event, target) {
      const selectedFiles = [...(event.target.files || [])];
      event.target.value = "";
      if (target === taskTarget) $("todoFormAttachmentMenu").open = false;
      if (!selectedFiles.length) return;
      const remaining = Math.max(0, target.limit - target.photos.length);
      const drafts = [];
      const warnings = [];
      for (const file of selectedFiles) {
        if (drafts.length === remaining) {
          warnings.push(`Največ je ${target.limit} prilog na vnos.`);
          break;
        }
        try {
          drafts.push(newUploadDraft(file, target));
        } catch (error) {
          warnings.push(file.name + ": " + error.message);
        }
      }
      if (warnings.length) showNotice(warnings.join("\n"));
      // Reserve all slots before the first await. Captions are editable
      // immediately, but the phone only has to upload one file at a time.
      target.photos.push(...drafts);
      renderAttachmentList(target);
      for (const draft of drafts) await uploadAttachment(draft);
    }

function installDriveAttachmentBindings1() {
    document.querySelectorAll("[data-create-drive]").forEach((button) => {
      button.addEventListener("click", () => createTodoGoogleDriveFile(button.dataset.createDrive).catch((error) => showNotice(error.message)));
    });
    $("showTodoDriveLink").addEventListener("click", () => {
      $("todoFormAttachmentMenu").open = false;
      $("todoFormDriveLinkPanel").classList.remove("hidden");
      requestAnimationFrame(() => $("todoFormDriveLink").focus());
    });
    $("addTodoDriveLink").addEventListener("click", addTodoDriveLink);
    $("todoFormDriveLink").addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      addTodoDriveLink();
    });
    $("todoFormDriveFileList").addEventListener("click", (event) => {
      const button = event.target.closest(".remove-todo-drive-file");
      if (!button) return;
      state.todoDialogDriveFiles = state.todoDialogDriveFiles.filter((file) => file.id !== button.dataset.driveFileId);
      renderTodoFormDriveFiles();
    });
}

function installMediaUploadBindings1() {
    for (const target of [taskTarget, proofTarget]) installUploadTarget(target);
    window.addEventListener("online", async () => {
      for (const [draft, upload] of localUploads) {
        if (draft.uploadError && upload.retryable && navigator.onLine) {
          upload.retries = 0;
          await uploadAttachment(draft);
        }
      }
    });
}

function installUploadTarget(target) {
    $(target.dialog).addEventListener("close", () => {
      for (const [draft, upload] of localUploads) {
        if (upload.target === target) releaseLocalUpload(draft);
      }
      $(target.list).replaceChildren();
      if (target === proofTarget) {
        if (!state.advanceSaving) discardTemporaryTodoAttachments(target.photos);
        state.advancePhotos = [];
      }
    });
    $(target === taskTarget ? "todoCaptureAgain" : "advanceCaptureAgain").addEventListener("click", () => {
      $(target === taskTarget ? "todoFormCameraInput" : "advanceCameraInput").click();
    });
    target.inputs.forEach(id => {
      $(id).addEventListener("change", event => handleTodoAttachmentsFromInput(event, target));
    });
    $(target.list).addEventListener("click", (event) => {
      const reselect = event.target.closest(".reselect-todo-form-photo");
      if (reselect) {
        reselect.nextElementSibling.click();
        return;
      }
      const retry = event.target.closest(".retry-todo-form-photo");
      if (retry) {
        const draft = target.photos.find(item => item.id === retry.dataset.photoId);
        if (draft?.uploadError && localUploads.has(draft)) {
          localUploads.get(draft).retries = 0;
          uploadAttachment(draft);
        }
        return;
      }
      const share = event.target.closest(".share-todo-form-photo");
      if (share) {
        const photo = target.photos.find((item) => item.id === share.dataset.photoId);
        if (photo) shareTodoAttachment(photo).catch((error) => showNotice(error.message));
        return;
      }
      const edit = event.target.closest(".edit-todo-form-photo");
      if (edit) {
        const photo = target.photos.find((item) => item.id === edit.dataset.photoId);
        if (photo) openPhotoEditor(photo);
        return;
      }
      const preview = event.target.closest(".todo-form-attachment-preview");
      if (preview) {
        const photo = target.photos.find((item) => item.id === preview.dataset.photoId);
        if (photo) openAttachmentPreview(photo, { todoId: target === taskTarget ? $("todoFormId").value : "", photos: target.photos });
        return;
      }
      const button = event.target.closest(".remove-todo-form-photo, .remove-advance-photo");
      if (!button) return;
      const removed = target.photos.find((photo) => photo.id === button.dataset.photoId);
      if (!removed) return;
      target.photos.splice(target.photos.indexOf(removed), 1);
      discardTemporaryTodoAttachment(removed);
      renderAttachmentList(target);
    });
    $(target.list).addEventListener("change", (event) => {
      const picker = event.target.closest("[data-reselect-photo-id]");
      const file = picker?.files?.[0];
      if (!file) return;
      const index = target.photos.findIndex(item => item.id === picker.dataset.reselectPhotoId);
      const photo = target.photos[index];
      if (!photo?.uploadError) return;
      try {
        const draft = newUploadDraft(file, target);
        draft.comment = photo.comment || "";
        target.photos[index] = draft;
        uploadAttachment(draft);
      } catch (error) {
        picker.value = "";
        showNotice(error.message);
      }
    });
    $(target.list).addEventListener("input", (event) => {
      const input = event.target.closest("[data-photo-comment-id], [data-advance-photo-comment-id]");
      if (!input) return;
      const photo = target.photos.find((item) => item.id === (input.dataset.photoCommentId || input.dataset.advancePhotoCommentId));
      if (photo) photo.comment = input.value.slice(0, 500);
    });
}

  return {
    uploadTodoPdfFile,
    renderAdvancePhotos,
    renderTodoDriveFilesHtml,
    renderTodoFormDriveFiles,
    setTodoVideoUploadStatus,
    scheduleTodoFormPhotoPreviews,
    renderTodoFormPhotos,
    prepareQueuedAttachments,
    refreshQueuedAttachments,
    renewDraftAttachments,
    showUnavailableAttachment,
    markTodoDialogAttachmentsSaved,
    discardTemporaryTodoAttachments,
    installDriveAttachmentBindings1,
    installMediaUploadBindings1
  };
}
