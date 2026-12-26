// FollowFK service worker: makes the site installable and shows push notifications.
// It never caches Supabase/API data: the app always shows live data.
const CACHE = "followfk-shell-v64";
const SHELL = ["./", "./index.html", "./css/app.css", "./js/app.js", "./js/data.js", "./js/wa.js", "./js/match.js", "./js/billing.js", "./js/go.js", "./js/util.js", "./js/icons.js", "./js/recorder.js", "./js/ai-core.js", "./js/config.js", "./vendor/supabase.js", "./fonts/inter-latin-wght.woff2", "./icon.svg", "./manifest.json"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

// Network first for the app shell (so updates show at once), cache only as offline fallback.
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes("/downloads/")) return; // big app files: straight from the network, never cached
  e.respondWith(
    fetch(req, { cache: "no-cache" }) // always ask the server: an old design file with a new app file breaks the page
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}); }
        return res;
      })
      .catch(() => caches.match(req).then((r) => r || (req.mode === "navigate" ? caches.match("./index.html") : Response.error())))
  );
});

// Push from the FollowFK cloud reminder engine.
// Payload: { title, body, url, tag }
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data && e.data.text() }; }
  const title = d.title || "FollowFK reminder";
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || "",
    icon: "icon.svg",
    badge: "icon.svg",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    requireInteraction: true,
    data: { url: d.url || "./#/followups", wa: d.wa || "" },
    actions: d.wa ? [{ action: "wa", title: "WhatsApp" }, { action: "open", title: "Open CRM" }] : [],
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  // Tapping the notification (or the WhatsApp button) opens the client's chat directly.
  const target = (e.action === "open") ? data.url : (data.wa || data.url || "./");
  e.waitUntil((async () => {
    if (target.startsWith("whatsapp:") || target.startsWith("https://wa.me")) {
      return self.clients.openWindow(target);
    }
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) { if ("focus" in c) { c.navigate(target).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(target);
  })());
});
