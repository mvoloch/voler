// Minimal service worker: Android requires one to offer installation and the Share menu.
// It caches nothing; the list always comes from the server.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
