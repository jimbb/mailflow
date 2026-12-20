// MailFlow Service Worker — handles Web Push, notification clicks, and app-shell caching.
// API, WebSocket, OAuth/OIDC, CardDAV, and non-GET requests bypass this worker completely; only
// the SPA shell and immutable static assets are cached so standalone PWAs launch without waiting
// on a cold network round-trip.

const SHELL_CACHE = 'mailflow-shell-v1';
const ASSET_CACHE = 'mailflow-assets-v1';
const ACTIVE_CACHES = new Set([SHELL_CACHE, ASSET_CACHE]);
const MAX_ASSET_ENTRIES = 160;
const BYPASS_PREFIXES = ['/api', '/ws', '/oauth', '/auth', '/carddav', '/.well-known'];
const STATIC_ASSET_PATHS = new Set(['/manifest.json', '/favicon.svg', '/badge.svg', '/badge-96.png']);
const STATIC_FILE_EXT = /\.(?:js|css|png|jpg|jpeg|gif|ico|svg|woff2?|json|map|bcmap|wasm)$/i;

function isBypassedPath(pathname) {
  if (pathname === '/sw.js') return true;
  for (const prefix of BYPASS_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return true;
  }
  return false;
}

function classifyRequest(request) {
  if (!request || request.method !== 'GET') return null;
  let url;
  try {
    url = new URL(request.url, self.location.origin);
  } catch (_) {
    return null;
  }
  if (url.origin !== self.location.origin) return null;
  if (isBypassedPath(url.pathname)) return null;
  if (
    url.pathname.startsWith('/assets/')
    || url.pathname.startsWith('/fonts/')
    || url.pathname.startsWith('/pdfjs/')
    || STATIC_ASSET_PATHS.has(url.pathname)
    || /^\/icon-\d+\.png$/.test(url.pathname)
  ) {
    return 'asset';
  }
  if (request.mode === 'navigate' && !STATIC_FILE_EXT.test(url.pathname)) {
    return 'navigate';
  }
  return null;
}

function isCacheableResponse(res) {
  return Boolean(res && res.ok && (res.type === 'basic' || res.type === 'default' || !res.type));
}

function isCacheableHtml(res) {
  if (!isCacheableResponse(res)) return false;
  const ct = res.headers && typeof res.headers.get === 'function' ? (res.headers.get('content-type') || '') : '';
  return /text\/html/i.test(ct);
}

function pruneAssetCache(cache) {
  if (!cache || typeof cache.keys !== 'function') return Promise.resolve();
  return cache.keys().then((keys) => {
    if (keys.length <= MAX_ASSET_ENTRIES) return undefined;
    const excess = keys.slice(0, keys.length - MAX_ASSET_ENTRIES);
    return Promise.all(excess.map((k) => cache.delete(k).catch(() => {})));
  }).catch(() => {});
}

function handleAssetRequest(request, onBackground) {
  return caches.open(ASSET_CACHE).then((cache) =>
    cache.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((res) => {
        if (isCacheableResponse(res) && typeof res.clone === 'function') {
          const write = cache.put(request, res.clone()).then(() => pruneAssetCache(cache)).catch(() => {});
          if (onBackground) onBackground(write);
        }
        return res;
      });
    })
  ).catch(() => fetch(request));
}

function handleNavigateRequest(request, onBackground) {
  const shellKey = new URL('/', self.location.origin).href;
  const preferNetwork = request.cache === 'reload' || request.cache === 'no-cache';

  return caches.open(SHELL_CACHE).then((cache) => {
    const fetchAndStore = () => fetch(shellKey, { cache: 'no-store' }).then((res) => {
      if (isCacheableHtml(res) && typeof res.clone === 'function') {
        const write = cache.put(shellKey, res.clone()).catch(() => {});
        return write.then(() => res);
      }
      return res;
    });

    if (preferNetwork) {
      return fetchAndStore().then(
        (res) => (isCacheableHtml(res) ? res : cache.match(shellKey).then((cached) => cached || res)),
        () => cache.match(shellKey).then((cached) => {
          if (cached) return cached;
          throw new Error('Offline and no cached shell available');
        })
      );
    }

    return cache.match(shellKey).then((cached) => {
      const revalidate = fetchAndStore();
      if (cached) {
        if (onBackground) onBackground(revalidate.catch(() => {}));
        return cached;
      }
      return revalidate;
    });
  }, () => fetch(request));
}

self.addEventListener('install', () => {
  // Activate immediately so updated push and shell-caching logic takes over without waiting.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Drop outdated MailFlow caches and take control of existing clients.
  const cleanup = typeof caches !== 'undefined' && typeof caches.keys === 'function'
    ? caches.keys().then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith('mailflow-') && !ACTIVE_CACHES.has(name))
            .map((name) => caches.delete(name).catch(() => {}))
        )
      ).catch(() => {})
    : Promise.resolve();
  event.waitUntil(cleanup.then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  if (typeof caches === 'undefined') return;
  const kind = classifyRequest(event.request);
  if (!kind) return;
  let bgWork = Promise.resolve();
  const track = (promise) => { bgWork = promise; };
  const response = kind === 'asset'
    ? handleAssetRequest(event.request, track)
    : handleNavigateRequest(event.request, track);
  event.respondWith(response);
  if (typeof event.waitUntil === 'function') {
    event.waitUntil(response.then(() => bgWork, () => bgWork).catch(() => {}));
  }
});

const MESSAGE_ACTIONS = [
  { action: 'read', title: 'Mark as read' },
  { action: 'archive', title: 'Archive' },
];

self.addEventListener('push', (event) => {
  if (!event.data) return;

  let data;
  try {
    data = event.data.json();
  } catch (_) {
    return;
  }

  const {
    title       = 'MailFlow',
    body        = 'New message',
    icon        = '/icon-512.png',
    badge       = '/badge-96.png',
    url         = '/',
    messageId,            // only for a push about one message: enables the action buttons
    unreadCount,          // intentionally no default — undefined means "don't touch badge"
  } = data;

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        const promises = [];

        // Update the home screen badge (iOS 17.4+, Android Chrome PWA).
        // Only runs when unreadCount is explicitly provided — a missing value
        // means the backend couldn't determine the count and should not clear it.
        // Uses self.navigator — bare `navigator` is not reliably exposed in iOS
        // Safari service worker scope.
        try {
          if (self.navigator && 'setAppBadge' in self.navigator && unreadCount != null) {
            const p = unreadCount > 0
              ? self.navigator.setAppBadge(unreadCount)
              : self.navigator.clearAppBadge();
            if (p && typeof p.then === 'function') promises.push(p.catch(() => {}));
          }
        } catch (_) {}

        // iOS/WebKit requires showNotification() to be called for every push event.
        // Skipping it — even when a client is focused — causes WebKit to log a
        // user-visible-notification violation and will eventually revoke push permission.
        // The in-app WebSocket toast still fires independently via the open client.
        promises.push(
          self.registration.showNotification(title, {
            body,
            icon,
            badge,
            data:  { url, messageId },
            // Mark as read / Archive act on the one message the card is about (#689).
            // Browsers that don't support actions (Safari) drop them and show the card as before.
            ...(messageId ? { actions: MESSAGE_ACTIONS } : {}),
            // Give each single-message push its own tag so separate emails stack in the
            // notification center instead of overwriting one another; multi-message summaries
            // coalesce under a single tag.
            tag:      messageId ? `mailflow-msg-${messageId}` : 'mailflow-new-mail',
            renotify: true,
          })
        );

        // Tell every open MailFlow tab a push came. The push did not use the tab's socket, so a
        // tab whose socket died without closing (a VPN or proxy dropping an idle stream) learns
        // of the new mail here, and checks its socket (useWebSocket's PUSH_RECEIVED_EVENT).
        for (const client of clients) {
          try { client.postMessage({ type: 'mailflow_push' }); } catch (_) {}
        }

        return Promise.all(promises);
      })
  );
});

// Persist a deep-link target in IndexedDB so the page can consume it on focus or
// launch. This is the reliable channel on iOS: postMessage can be missed on a
// focus-with-reload, and iOS ignores the openWindow() URL on a cold launch — but a
// persisted target survives both. Fully guarded so a storage error never rejects
// the waitUntil. (Only reachable when the app is backgrounded — iOS does not fire
// notificationclick at all for a fully-terminated PWA.)
function storePendingDeepLink(url) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    try {
      const open = indexedDB.open('mailflow-nav', 1);
      open.onupgradeneeded = () => { try { open.result.createObjectStore('kv'); } catch (_) {} };
      open.onerror = done;
      open.onblocked = done;
      open.onsuccess = () => {
        try {
          const db = open.result;
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(url, 'pending_deeplink');
          tx.oncomplete = () => { db.close(); done(); };
          tx.onerror = () => { db.close(); done(); };
          tx.onabort = () => { db.close(); done(); };
        } catch (_) { done(); }
      };
    } catch (_) { done(); }
  });
}

// Open the app, at the deep link when there is one: focus a live client, or open a window.
function openApp(targetUrl) {
  const deepLink = !!targetUrl && targetUrl !== '/';
  return (deepLink ? storePendingDeepLink(targetUrl) : Promise.resolve())
    .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .then((clients) => {
      const existing = clients.find(
        (c) => new URL(c.url).origin === self.location.origin
      );
      if (existing) {
        // Nudge the live client to consume the persisted deep-link immediately
        // (no reload). Harmless if nothing is listening.
        if (deepLink) existing.postMessage({ type: 'mailflow_deeplink' });
        return existing.focus();
      }
      // Cold/killed: openWindow's URL is honored on Chromium and ignored on iOS,
      // but the persisted target above covers iOS on the next app launch.
      return self.clients.openWindow(targetUrl);
    });
}

function apiRequest(method, path, body) {
  return fetch(path, {
    method,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MailFlow' },
    body: JSON.stringify(body),
  });
}

// Run a notification button without opening the app. Resolves 'done', 'no-archive-folder', or
// 'open' when it could not run here: signed out (401), screen lock (423), offline, or a refusal.
// The app then opens at the message, as a plain tap would.
function runMessageAction(action, messageId) {
  const id = encodeURIComponent(messageId);
  const request = action === 'read'
    ? apiRequest('PATCH', `/api/mail/messages/${id}/read`, { read: true })
    : apiRequest('POST', '/api/mail/messages/bulk-archive', { ids: [messageId] });
  return request
    .then((res) => {
      if (!res.ok) return 'open';
      if (action === 'read') return 'done';
      return res.json().then((result) => {
        if (Array.isArray(result?.archived) && result.archived.includes(messageId)) return 'done';
        if (Array.isArray(result?.noArchiveFolder) && result.noArchiveFolder.length) return 'no-archive-folder';
        return 'open';
      });
    })
    .catch(() => 'open');
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';
  const messageId = event.notification.data?.messageId;

  if (messageId && (event.action === 'read' || event.action === 'archive')) {
    event.waitUntil(runMessageAction(event.action, messageId).then((outcome) => {
      if (outcome === 'done') return undefined;
      if (outcome === 'no-archive-folder') {
        return self.registration.showNotification('Not archived', {
          body: 'This account has no Archive folder. Tap to open the message.',
          icon: '/icon-512.png',
          badge: '/badge-96.png',
          data: { url: targetUrl },
          tag: 'mailflow-action-failed',
        });
      }
      return openApp(targetUrl);
    }));
    return;
  }

  event.waitUntil(openApp(targetUrl));
});
