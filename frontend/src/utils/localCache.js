// Persistent client-side cache for instant PWA cold boots and folder/message switches.
//
// Two layers work together:
// 1. A tiny, non-sensitive boot identity in localStorage (`mailflow_boot_user`) so App.jsx can
//    skip the cold-start auth spinner and render the app frame synchronously while /api/auth/me
//    validates the session in parallel.
// 2. An IndexedDB database (`mailflow-cache`) holding accounts, folders, unread counts, recently
//    viewed message lists, recent conversation threads, and recently opened message bodies.
//
// Security invariants:
// - Every record is tagged with `userId` and checked on read; cross-user hits are impossible.
// - Locking the screen, signing out, session expiry (401), or switching users synchronously bumps
//   `cacheEpoch` (so in-flight reads can never hydrate stale mail), clears the localStorage boot
//   identity and in-memory mirrors, and wipes every IndexedDB store.
// - All storage access is best-effort and never throws in private browsing, quota exhaustion, or
//   test environments without IndexedDB.

import { listOrderFor } from './listSort.js';

export const BOOT_USER_KEY = 'mailflow_boot_user';
export const BOOT_USER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CACHE_DB_NAME = 'mailflow-cache';
export const CACHE_DB_VERSION = 1;

export const MAX_CACHED_LISTS = 8;
export const MAX_CACHED_LIST_ROWS = 100;
export const MAX_CACHED_THREADS = 30;
export const MAX_CACHED_BODIES = 40;
export const MAX_CACHED_BODY_CHARS = 15 * 1024 * 1024;
export const MAX_SINGLE_BODY_CHARS = 2 * 1024 * 1024;
const WARM_BODY_COUNT = 6;
const SNOOZED_FOLDER_NAME = 'Snoozed';

const STORES = ['meta', 'lists', 'threads', 'bodies'];

let cacheEpoch = 0;
let memUserId = null;
const memLists = new Map();
const memThreads = new Map();
let foldersSaveTimer = null;
let pendingFoldersSave = null;
const listPatchTimers = new Map();
let customBackend = null;
let dbPromise = null;

function safeLocalStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function bodyCharSize(body) {
  return (body?.html?.length || 0) + (body?.text?.length || 0) + (body?.darkCss?.length || 0);
}

// ── Synchronous boot user (localStorage) ────────────────────────────────────

export function readCachedBootUser({ storage, now = Date.now, ttlMs = BOOT_USER_TTL_MS } = {}) {
  const store = safeLocalStorage(storage);
  if (!store) return null;
  try {
    if (store.getItem('mailflow_locked') === '1') return null;
    const raw = store.getItem(BOOT_USER_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || (typeof data.id !== 'string' && typeof data.id !== 'number') || data.id === '') {
      store.removeItem(BOOT_USER_KEY);
      return null;
    }
    const age = now() - Number(data.savedAt);
    if (!Number.isFinite(age) || age > ttlMs || age < -60_000) {
      store.removeItem(BOOT_USER_KEY);
      return null;
    }
    return {
      id: data.id,
      username: typeof data.username === 'string' ? data.username : '',
      is_admin: Boolean(data.is_admin),
      hasLockPin: Boolean(data.hasLockPin),
    };
  } catch {
    return null;
  }
}

export function saveCachedBootUser(user, { storage, now = Date.now } = {}) {
  const store = safeLocalStorage(storage);
  if (!store) return;
  try {
    if (!user || (typeof user.id !== 'string' && typeof user.id !== 'number') || user.id === '' || user.locked || store.getItem('mailflow_locked') === '1') {
      store.removeItem(BOOT_USER_KEY);
      return;
    }
    store.setItem(BOOT_USER_KEY, JSON.stringify({
      id: user.id,
      username: typeof user.username === 'string' ? user.username : '',
      is_admin: Boolean(user.is_admin),
      hasLockPin: Boolean(user.hasLockPin),
      savedAt: now(),
    }));
  } catch { /* ignore quota / private-mode errors */ }
}

export function clearCachedBootUser({ storage } = {}) {
  const store = safeLocalStorage(storage);
  if (!store) return;
  try { store.removeItem(BOOT_USER_KEY); } catch { /* ignore */ }
}

// ── Canonical view keys ─────────────────────────────────────────────────────

export function listCacheKey({
  accountId = null,
  folder = 'INBOX',
  threaded = false,
  includeSent = false,
  sort = null,
  unreadOnly = false,
  category = '',
} = {}) {
  const sortStr = typeof sort === 'string' ? sort : JSON.stringify(sort || { sort: 'date', dir: 'desc', starredFirst: false });
  return JSON.stringify([
    accountId ?? '',
    folder || 'INBOX',
    Boolean(threaded),
    Boolean(includeSent),
    sortStr,
    Boolean(unreadOnly),
    category || '',
  ]);
}

export function parseListFilter(listFilter) {
  if (typeof listFilter !== 'string' || !listFilter) {
    return { activeCategory: 'primary', unreadOnly: false };
  }
  const [cat, mode] = listFilter.split('|');
  return {
    activeCategory: cat || 'primary',
    unreadOnly: mode === 'unread',
  };
}

export function listCacheKeyForState(state, overrides = {}) {
  if (!state) return null;
  const accountId = 'selectedAccountId' in overrides ? overrides.selectedAccountId : (state.selectedAccountId ?? null);
  const folder = ('selectedFolder' in overrides ? overrides.selectedFolder : state.selectedFolder) || 'INBOX';
  const isSnoozed = folder === SNOOZED_FOLDER_NAME;
  const threaded = Boolean(state.threadedView) && !isSnoozed;
  const includeSent = threaded && Boolean(state.threadInboxSent) && (!accountId || folder === 'INBOX');
  const sort = listOrderFor(state.listSort, accountId, folder);
  const parsed = parseListFilter(state.listFilter);
  const unreadOnly = 'unreadOnly' in overrides ? Boolean(overrides.unreadOnly) : parsed.unreadOnly;
  const activeCategory = 'activeCategory' in overrides ? overrides.activeCategory : parsed.activeCategory;
  const selectedAccount = Array.isArray(state.accounts) ? state.accounts.find(a => a.id === accountId) : null;
  const catActive = folder === 'INBOX' && Boolean(state.categorizationEnabled || selectedAccount?.categorization_enabled);
  return listCacheKey({
    accountId,
    folder,
    threaded,
    includeSent,
    sort,
    unreadOnly,
    category: catActive ? activeCategory : '',
  });
}

export function threadCacheKey({ threadId, folder = 'INBOX', unified = false, accountId = null } = {}) {
  if (!threadId) return null;
  return JSON.stringify([threadId, folder || 'INBOX', Boolean(unified), accountId ?? '']);
}

// ── IndexedDB backend ───────────────────────────────────────────────────────

function createIdbBackend() {
  function openDb() {
    if (typeof globalThis.indexedDB === 'undefined') return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      try {
        const req = globalThis.indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
          if (!db.objectStoreNames.contains('lists')) db.createObjectStore('lists', { keyPath: 'key' });
          if (!db.objectStoreNames.contains('threads')) db.createObjectStore('threads', { keyPath: 'key' });
          if (!db.objectStoreNames.contains('bodies')) db.createObjectStore('bodies', { keyPath: 'id' });
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { try { db.close(); } catch { /* ignore */ } dbPromise = null; };
          db.onclose = () => { dbPromise = null; };
          resolve(db);
        };
        req.onerror = () => { dbPromise = null; resolve(null); };
        req.onblocked = () => { dbPromise = null; resolve(null); };
      } catch {
        dbPromise = null;
        resolve(null);
      }
    });
    return dbPromise;
  }

  function runTx(storeNames, mode, fn) {
    return openDb().then((db) => {
      if (!db) return null;
      return new Promise((resolve) => {
        let result;
        try {
          const tx = db.transaction(storeNames, mode);
          const outcome = fn(tx);
          if (outcome && typeof outcome.then === 'function') {
            outcome.then((val) => { result = val; }, () => {});
          } else {
            result = outcome;
          }
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    });
  }

  const reqPromise = (req) => new Promise((resolve) => {
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => resolve(null);
  });

  return {
    get: (store, key) => runTx([store], 'readonly', (tx) => reqPromise(tx.objectStore(store).get(key))),
    getAll: (store) => runTx([store], 'readonly', (tx) => reqPromise(tx.objectStore(store).getAll())).then((r) => (Array.isArray(r) ? r : [])),
    put: (store, value) => runTx([store], 'readwrite', (tx) => { tx.objectStore(store).put(value); }),
    delete: (store, key) => runTx([store], 'readwrite', (tx) => { tx.objectStore(store).delete(key); }),
    deleteMany: (store, keys) => runTx([store], 'readwrite', (tx) => {
      const os = tx.objectStore(store);
      for (const k of keys) os.delete(k);
    }),
    clearAll: () => runTx(STORES, 'readwrite', (tx) => {
      for (const name of STORES) tx.objectStore(name).clear();
    }),
  };
}

const idbBackend = createIdbBackend();
const backend = () => customBackend || idbBackend;

export function hasPersistentCache() {
  return customBackend !== null || typeof globalThis.indexedDB !== 'undefined';
}

function ensureMemUser(userId) {
  if (memUserId !== userId) {
    memUserId = userId;
    memLists.clear();
    memThreads.clear();
  }
}

function setLru(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

// ── Invalidation ────────────────────────────────────────────────────────────

export function clearLocalCache({ storage } = {}) {
  cacheEpoch += 1;
  memUserId = null;
  memLists.clear();
  memThreads.clear();
  if (foldersSaveTimer) { clearTimeout(foldersSaveTimer); foldersSaveTimer = null; }
  pendingFoldersSave = null;
  for (const timer of listPatchTimers.values()) clearTimeout(timer);
  listPatchTimers.clear();
  clearCachedBootUser({ storage });
  if (!hasPersistentCache()) return Promise.resolve();
  return backend().clearAll().catch(() => {});
}

// ── Metadata persistence (accounts, unreadCounts, folders) ──────────────────

export function saveCachedAccounts(userId, accounts) {
  if (userId == null || !Array.isArray(accounts) || !hasPersistentCache()) return Promise.resolve();
  const epoch = cacheEpoch;
  return backend().put('meta', { key: 'accounts', userId, data: accounts, updatedAt: Date.now() })
    .then(() => { if (epoch !== cacheEpoch) return backend().clearAll(); })
    .catch(() => {});
}

export function saveCachedUnreadCounts(userId, unreadCounts) {
  if (userId == null || !unreadCounts || typeof unreadCounts !== 'object' || !hasPersistentCache()) return Promise.resolve();
  const epoch = cacheEpoch;
  return backend().put('meta', { key: 'unreadCounts', userId, data: unreadCounts, updatedAt: Date.now() })
    .then(() => { if (epoch !== cacheEpoch) return backend().clearAll(); })
    .catch(() => {});
}

export function saveCachedFolders(userId, folders, { immediate = false } = {}) {
  if (userId == null || !folders || typeof folders !== 'object' || !hasPersistentCache()) return Promise.resolve();
  if (foldersSaveTimer) { clearTimeout(foldersSaveTimer); foldersSaveTimer = null; }
  const epoch = cacheEpoch;
  const write = () => {
    pendingFoldersSave = null;
    if (epoch !== cacheEpoch) return Promise.resolve();
    return backend().put('meta', { key: 'folders', userId, data: folders, updatedAt: Date.now() })
      .then(() => { if (epoch !== cacheEpoch) return backend().clearAll(); })
      .catch(() => {});
  };
  if (immediate) return write();
  pendingFoldersSave = write;
  foldersSaveTimer = setTimeout(() => {
    foldersSaveTimer = null;
    if (pendingFoldersSave) pendingFoldersSave();
  }, 250);
  return Promise.resolve();
}

// ── Lists persistence (per-view LRU) ────────────────────────────────────────

async function pruneByUpdatedAt(storeName, keyField, maxEntries, epoch) {
  const rows = await backend().getAll(storeName);
  if (epoch !== cacheEpoch || rows.length <= maxEntries) return;
  rows.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  const drop = rows.slice(0, rows.length - maxEntries).map((r) => r[keyField]);
  if (drop.length) await backend().deleteMany(storeName, drop);
}

export function saveCachedList(userId, key, { messages, total, hasMore } = {}) {
  if (userId == null || !key || !Array.isArray(messages) || !hasPersistentCache()) return Promise.resolve();
  ensureMemUser(userId);
  const trimmed = messages.slice(0, MAX_CACHED_LIST_ROWS);
  const entry = {
    key,
    userId,
    messages: trimmed,
    total: Number.isFinite(Number(total)) ? Number(total) : trimmed.length,
    hasMore: Boolean(hasMore),
    updatedAt: Date.now(),
  };
  setLru(memLists, key, entry, MAX_CACHED_LISTS);
  if (listPatchTimers.has(key)) {
    clearTimeout(listPatchTimers.get(key));
    listPatchTimers.delete(key);
  }
  const epoch = cacheEpoch;
  return backend().put('lists', entry)
    .then(() => pruneByUpdatedAt('lists', 'key', MAX_CACHED_LISTS, epoch))
    .then(() => { if (epoch !== cacheEpoch) return backend().clearAll(); })
    .catch(() => {});
}

export function getCachedListSync(userId, key) {
  if (userId == null || !key || memUserId !== userId) return null;
  const entry = memLists.get(key);
  if (!entry || entry.userId !== userId) return null;
  return entry;
}

// Updates an already-cached list snapshot after in-app mutations (read, star, archive, delete)
// so a quick background eviction does not flash pre-mutation rows on reopen.
export function patchCachedListSync(userId, key, messages, { total, hasMore } = {}) {
  if (userId == null || !key || !Array.isArray(messages) || memUserId !== userId) return;
  const existing = memLists.get(key);
  if (!existing || existing.userId !== userId) return;
  const trimmed = messages.slice(0, MAX_CACHED_LIST_ROWS);
  const updated = {
    ...existing,
    messages: trimmed,
    ...(total !== undefined ? { total } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    updatedAt: Date.now(),
  };
  setLru(memLists, key, updated, MAX_CACHED_LISTS);
  if (!hasPersistentCache()) return;
  const epoch = cacheEpoch;
  if (listPatchTimers.has(key)) clearTimeout(listPatchTimers.get(key));
  listPatchTimers.set(key, setTimeout(() => {
    listPatchTimers.delete(key);
    if (epoch !== cacheEpoch || memUserId !== userId) return;
    const latest = memLists.get(key);
    if (!latest || latest.userId !== userId) return;
    backend().put('lists', latest).catch(() => {});
  }, 300));
}

// ── Threads persistence (conversation pane) ─────────────────────────────────

export function saveCachedThread(userId, key, messages) {
  if (userId == null || !key || !Array.isArray(messages) || messages.length === 0 || !hasPersistentCache()) return Promise.resolve();
  ensureMemUser(userId);
  const entry = { key, userId, messages, updatedAt: Date.now() };
  setLru(memThreads, key, entry, MAX_CACHED_THREADS);
  const epoch = cacheEpoch;
  return backend().put('threads', entry)
    .then(() => pruneByUpdatedAt('threads', 'key', MAX_CACHED_THREADS, epoch))
    .then(() => { if (epoch !== cacheEpoch) return backend().clearAll(); })
    .catch(() => {});
}

export function getCachedThreadSync(userId, key) {
  if (userId == null || !key || memUserId !== userId) return null;
  const entry = memThreads.get(key);
  if (!entry || entry.userId !== userId) return null;
  return entry.messages;
}

export async function readCachedThread(userId, key) {
  const hot = getCachedThreadSync(userId, key);
  if (hot) return hot;
  if (userId == null || !key || !hasPersistentCache()) return null;
  const epoch = cacheEpoch;
  const entry = await backend().get('threads', key).catch(() => null);
  if (epoch !== cacheEpoch || !entry || entry.userId !== userId || !Array.isArray(entry.messages)) return null;
  ensureMemUser(userId);
  setLru(memThreads, key, entry, MAX_CACHED_THREADS);
  return entry.messages;
}

// ── Message bodies persistence (extends bodyCache.js) ───────────────────────

async function pruneBodies(epoch) {
  const rows = await backend().getAll('bodies');
  if (epoch !== cacheEpoch || rows.length === 0) return;
  rows.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  let totalChars = rows.reduce((sum, r) => sum + (Number(r.size) || 0), 0);
  const drop = [];
  let remaining = rows.length;
  for (const row of rows) {
    if (remaining <= MAX_CACHED_BODIES && totalChars <= MAX_CACHED_BODY_CHARS) break;
    if (remaining <= 1) break;
    drop.push(row.id);
    totalChars -= Number(row.size) || 0;
    remaining -= 1;
  }
  if (drop.length) await backend().deleteMany('bodies', drop);
}

export function saveCachedBody(userId, id, body) {
  if (userId == null || !id || !(body?.html || body?.text) || !hasPersistentCache()) return Promise.resolve();
  const size = bodyCharSize(body);
  if (size > MAX_SINGLE_BODY_CHARS) return Promise.resolve();
  const epoch = cacheEpoch;
  const entry = { id, userId, body, size, updatedAt: Date.now() };
  return backend().put('bodies', entry)
    .then(() => pruneBodies(epoch))
    .then(() => { if (epoch !== cacheEpoch) return backend().clearAll(); })
    .catch(() => {});
}

export async function readCachedBody(userId, id) {
  if (userId == null || !id || !hasPersistentCache()) return null;
  const epoch = cacheEpoch;
  const entry = await backend().get('bodies', id).catch(() => null);
  if (epoch !== cacheEpoch || !entry || entry.userId !== userId) return null;
  if (!(entry.body?.html || entry.body?.text)) return null;
  // Touch LRU timestamp in the background so frequently revisited messages stay cached.
  backend().put('bodies', { ...entry, updatedAt: Date.now() }).catch(() => {});
  return entry.body;
}

export function deleteCachedBody(id) {
  if (!id || !hasPersistentCache()) return Promise.resolve();
  return backend().delete('bodies', id).catch(() => {});
}

export async function evictCachedBodies(predicate) {
  if (typeof predicate !== 'function' || !hasPersistentCache()) return;
  const epoch = cacheEpoch;
  const rows = await backend().getAll('bodies').catch(() => []);
  if (epoch !== cacheEpoch) return;
  const drop = rows.filter((r) => r?.body && predicate(r.body, r.id)).map((r) => r.id);
  if (drop.length) await backend().deleteMany('bodies', drop).catch(() => {});
}

// ── Cold-boot hydration ─────────────────────────────────────────────────────

export async function loadBootSnapshot(userId, { listKey = null, preferredBodyIds = [] } = {}) {
  if (userId == null || !hasPersistentCache()) return null;
  const epoch = cacheEpoch;
  const [metaRows, listRows, threadRows, bodyRows] = await Promise.all([
    backend().getAll('meta').catch(() => []),
    backend().getAll('lists').catch(() => []),
    backend().getAll('threads').catch(() => []),
    backend().getAll('bodies').catch(() => []),
  ]);
  if (epoch !== cacheEpoch) return null;

  const meta = Object.create(null);
  for (const row of metaRows) {
    if (row && row.userId === userId && row.key) meta[row.key] = row.data;
  }

  ensureMemUser(userId);
  const validLists = listRows
    .filter((r) => r && r.userId === userId && r.key && Array.isArray(r.messages))
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  for (const row of validLists) setLru(memLists, row.key, row, MAX_CACHED_LISTS);

  const validThreads = threadRows
    .filter((r) => r && r.userId === userId && r.key && Array.isArray(r.messages))
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  for (const row of validThreads) setLru(memThreads, row.key, row, MAX_CACHED_THREADS);

  const validBodies = bodyRows
    .filter((r) => r && r.userId === userId && r.id && (r.body?.html || r.body?.text))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const preferredSet = new Set(preferredBodyIds.filter(Boolean));
  const warmBodies = [];
  const seenBodyIds = new Set();
  for (const row of validBodies) {
    if (preferredSet.has(row.id)) {
      warmBodies.push([row.id, row.body]);
      seenBodyIds.add(row.id);
    }
  }
  for (const row of validBodies) {
    if (warmBodies.length >= WARM_BODY_COUNT) break;
    if (!seenBodyIds.has(row.id)) {
      warmBodies.push([row.id, row.body]);
      seenBodyIds.add(row.id);
    }
  }

  const list = listKey ? (memLists.get(listKey) ?? null) : null;
  return {
    accounts: Array.isArray(meta.accounts) ? meta.accounts : null,
    unreadCounts: meta.unreadCounts && typeof meta.unreadCounts === 'object' ? meta.unreadCounts : null,
    folders: meta.folders && typeof meta.folders === 'object' ? meta.folders : null,
    list,
    warmBodies,
  };
}

// ── Test helpers ────────────────────────────────────────────────────────────

export function setLocalCacheBackendForTests(mock) {
  customBackend = mock;
}

export function resetLocalCacheForTests({ storage } = {}) {
  cacheEpoch += 1;
  memUserId = null;
  memLists.clear();
  memThreads.clear();
  if (foldersSaveTimer) { clearTimeout(foldersSaveTimer); foldersSaveTimer = null; }
  pendingFoldersSave = null;
  for (const timer of listPatchTimers.values()) clearTimeout(timer);
  listPatchTimers.clear();
  customBackend = null;
  clearCachedBootUser({ storage });
}
