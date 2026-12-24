"use strict";

const CACHE_NAME = "indus-ure-shell-v13";
const SHELL = ["/index.html", "/manifest.webmanifest", "/assets/indus-icon.svg"];

function isShellResource(url) {
  if (url.pathname === "/manifest.webmanifest") {
    return !url.search || /^\?quick=(task|hours|material)$/.test(url.search);
  }
  // Only files used by the app. A query string or a different URL spelling
  // would otherwise create a new permanent copy for each request.
  return !url.search && /^\/(?:assets|vendor\/pdfjs\/(?:build|standard_fonts|wasm))\/[\w.-]+$/.test(url.pathname);
}

function cacheResponse(event, key, response) {
  if (response.status !== 200 || response.redirected) return;
  // Clone before returning the body to the browser. Wait for storage in the
  // background without turning a quota error into a failed network request.
  const copy = response.clone();
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.put(key, copy)).catch(() => {}));
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys
    .filter((key) => key.startsWith("indus-ure-") && key !== CACHE_NAME)
    .map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Fakture imajo svoj omejeni service worker in nikoli ne sodijo v URE shell.
  if (url.pathname === "/fakture" || url.pathname.startsWith("/fakture/")) return;
  // API responses and private attachments are never cached by the service worker.
  if (url.pathname.startsWith("/api/") || url.pathname === "/calendar.ics") return;
  if (request.mode === "navigate") {
    if (url.pathname !== "/" && url.pathname !== "/index.html") return;
    event.respondWith(fetch(request).then((response) => {
      // A quick action has a mode-specific manifest. Never make that HTML
      // the generic offline shell, otherwise a regular launch could inherit
      // the last used quick action after an offline start.
      if (!url.searchParams.has("quick") && /^text\/html\b/i.test(response.headers.get("content-type") || "")) {
        cacheResponse(event, "/index.html", response);
      }
      return response;
    }).catch(() => caches.match("/index.html", { cacheName: CACHE_NAME })));
    return;
  }
  if (!isShellResource(url)) return;
  event.respondWith(caches.match(request, { cacheName: CACHE_NAME }).catch(() => null).then((cached) => cached || fetch(request).then((response) => {
    cacheResponse(event, request, response);
    return response;
  })));
});
