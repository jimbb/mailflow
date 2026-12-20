import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BOOT_USER_KEY,
  BOOT_USER_TTL_MS,
  MAX_CACHED_BODIES,
  MAX_CACHED_LISTS,
  MAX_CACHED_LIST_ROWS,
  MAX_SINGLE_BODY_CHARS,
  clearLocalCache,
  deleteCachedBody,
  evictCachedBodies,
  getCachedListSync,
  getCachedThreadSync,
  listCacheKey,
  listCacheKeyForState,
  loadBootSnapshot,
  patchCachedListSync,
  readCachedBody,
  readCachedBootUser,
  readCachedThread,
  resetLocalCacheForTests,
  saveCachedAccounts,
  saveCachedBody,
  saveCachedBootUser,
  saveCachedFolders,
  saveCachedList,
  saveCachedThread,
  saveCachedUnreadCounts,
  setLocalCacheBackendForTests,
  threadCacheKey,
} from './localCache.js';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

function createMockBackend({ delay = 0 } = {}) {
  const stores = {
    meta: new Map(),
    lists: new Map(),
    threads: new Map(),
    bodies: new Map(),
  };
  const keyField = (store) => (store === 'bodies' ? 'id' : 'key');
  const wait = () => (delay ? new Promise((r) => setTimeout(r, delay)) : Promise.resolve());
  return {
    stores,
    async get(store, key) {
      await wait();
      return stores[store].get(key) ?? null;
    },
    async getAll(store) {
      await wait();
      return [...stores[store].values()];
    },
    async put(store, value) {
      await wait();
      stores[store].set(value[keyField(store)], structuredClone(value));
    },
    async delete(store, key) {
      await wait();
      stores[store].delete(key);
    },
    async deleteMany(store, keys) {
      await wait();
      for (const k of keys) stores[store].delete(k);
    },
    async clearAll() {
      await wait();
      for (const m of Object.values(stores)) m.clear();
    },
  };
}

let storage;
let mockDb;

beforeEach(() => {
  storage = createMemoryStorage();
  resetLocalCacheForTests({ storage });
  mockDb = createMockBackend();
  setLocalCacheBackendForTests(mockDb);
});

afterEach(() => {
  resetLocalCacheForTests({ storage });
});

describe('boot user localStorage cache', () => {
  test('saves only minimal non-sensitive identity fields and reads them back', () => {
    const t0 = 1_700_000_000_000;
    saveCachedBootUser(
      { id: 'u-1', username: 'reader', is_admin: true, hasLockPin: false, secretToken: 'never-store' },
      { storage, now: () => t0 },
    );
    const raw = JSON.parse(storage.getItem(BOOT_USER_KEY));
    assert.equal(raw.secretToken, undefined);
    assert.deepEqual(
      readCachedBootUser({ storage, now: () => t0 + 1000 }),
      { id: 'u-1', username: 'reader', is_admin: true, hasLockPin: false },
    );
  });

  test('never returns a boot user while the screen is locked', () => {
    saveCachedBootUser({ id: 'u-1', username: 'reader' }, { storage, now: () => 1000 });
    storage.setItem('mailflow_locked', '1');
    assert.equal(readCachedBootUser({ storage, now: () => 2000 }), null);
  });

  test('drops expired or corrupt entries on read', () => {
    const t0 = 1_700_000_000_000;
    saveCachedBootUser({ id: 'u-1', username: 'reader' }, { storage, now: () => t0 });
    assert.equal(readCachedBootUser({ storage, now: () => t0 + BOOT_USER_TTL_MS + 1 }), null);
    assert.equal(storage.getItem(BOOT_USER_KEY), null);

    storage.setItem(BOOT_USER_KEY, '{not-json');
    assert.equal(readCachedBootUser({ storage }), null);
  });
});

describe('IndexedDB mailbox cache', () => {
  test('round-trips accounts, folders, unread counts, lists, threads, and preferred bodies', async () => {
    const key = listCacheKey({ accountId: null, folder: 'INBOX', threaded: true, includeSent: true });
    const tKey = threadCacheKey({ threadId: 'thr-1', folder: 'INBOX', unified: true, accountId: null });

    await saveCachedAccounts('u-1', [{ id: 'a1', enabled: true }]);
    await saveCachedUnreadCounts('u-1', { total: 3, byAccount: { a1: 3 }, snapshots: {} });
    await saveCachedFolders('u-1', { a1: [{ path: 'INBOX' }] }, { immediate: true });
    await saveCachedList('u-1', key, {
      messages: [{ id: 'm1', subject: 'Hello' }, { id: 'm2', subject: 'Update' }],
      total: 12,
      hasMore: true,
    });
    await saveCachedThread('u-1', tKey, [{ id: 'm1' }, { id: 'm2' }]);
    await saveCachedBody('u-1', 'm1', { html: '<p>Body 1</p>', text: 'Body 1' });
    await saveCachedBody('u-1', 'm2', { html: '<p>Body 2</p>', text: 'Body 2' });

    const snap = await loadBootSnapshot('u-1', { listKey: key, preferredBodyIds: ['m1'] });
    assert.deepEqual(snap.accounts, [{ id: 'a1', enabled: true }]);
    assert.equal(snap.unreadCounts.total, 3);
    assert.deepEqual(snap.folders, { a1: [{ path: 'INBOX' }] });
    assert.equal(snap.list.messages.length, 2);
    assert.equal(snap.list.total, 12);
    assert.equal(snap.list.hasMore, true);
    assert.equal(snap.warmBodies[0][0], 'm1', 'preferred body is warmed first');
    assert.deepEqual(getCachedThreadSync('u-1', tKey), [{ id: 'm1' }, { id: 'm2' }]);
    assert.equal(getCachedListSync('u-1', key)?.messages.length, 2);
  });

  test('strictly isolates cached records by userId', async () => {
    const key = listCacheKey({ accountId: null, folder: 'INBOX' });
    const tKey = threadCacheKey({ threadId: 'thr-1', folder: 'INBOX', unified: true });

    await saveCachedAccounts('alice', [{ id: 'a1' }]);
    await saveCachedList('alice', key, { messages: [{ id: 'm1' }], total: 1, hasMore: false });
    await saveCachedThread('alice', tKey, [{ id: 'm1' }]);
    await saveCachedBody('alice', 'm1', { html: '<p>Private</p>' });

    const bobSnap = await loadBootSnapshot('bob', { listKey: key, preferredBodyIds: ['m1'] });
    assert.equal(bobSnap.accounts, null);
    assert.equal(bobSnap.list, null);
    assert.deepEqual(bobSnap.warmBodies, []);
    assert.equal(await readCachedBody('bob', 'm1'), null);
    assert.equal(await readCachedThread('bob', tKey), null);
  });

  test('clearLocalCache invalidates in-flight reads and wipes all stores', async () => {
    const slowDb = createMockBackend({ delay: 15 });
    setLocalCacheBackendForTests(slowDb);
    saveCachedBootUser({ id: 'alice', username: 'alice' }, { storage });
    await saveCachedAccounts('alice', [{ id: 'a1' }]);
    await saveCachedBody('alice', 'm1', { html: '<p>Secret</p>' });

    const inFlightSnap = loadBootSnapshot('alice');
    const inFlightBody = readCachedBody('alice', 'm1');
    await clearLocalCache({ storage });

    assert.equal(await inFlightSnap, null, 'stale hydration dropped after clear');
    assert.equal(await inFlightBody, null, 'stale body read dropped after clear');
    assert.equal(storage.getItem(BOOT_USER_KEY), null);
    assert.equal(slowDb.stores.meta.size, 0);
    assert.equal(slowDb.stores.bodies.size, 0);
  });

  test('enforces list LRU count and per-list row cap', async () => {
    const bigRows = Array.from({ length: MAX_CACHED_LIST_ROWS + 25 }, (_, i) => ({ id: `m${i}` }));
    const firstKey = listCacheKey({ folder: 'F0' });
    await saveCachedList('u-1', firstKey, { messages: bigRows, total: 200, hasMore: true });
    assert.equal(getCachedListSync('u-1', firstKey).messages.length, MAX_CACHED_LIST_ROWS);

    for (let i = 1; i <= MAX_CACHED_LISTS + 2; i += 1) {
      await new Promise((r) => setTimeout(r, 1));
      await saveCachedList('u-1', listCacheKey({ folder: `F${i}` }), { messages: [{ id: `x${i}` }], total: 1, hasMore: false });
    }
    assert.equal(mockDb.stores.lists.size, MAX_CACHED_LISTS);
    assert.equal(mockDb.stores.lists.has(firstKey), false, 'oldest list evicted');
  });

  test('patchCachedListSync updates only already-cached lists', async () => {
    const cachedKey = listCacheKey({ folder: 'INBOX' });
    const uncachedKey = listCacheKey({ folder: 'Archive' });
    await saveCachedList('u-1', cachedKey, { messages: [{ id: 'm1', is_read: false }, { id: 'm2', is_read: false }], total: 2, hasMore: false });

    patchCachedListSync('u-1', cachedKey, [{ id: 'm2', is_read: true }]);
    patchCachedListSync('u-1', uncachedKey, [{ id: 'a1' }]);

    assert.deepEqual(getCachedListSync('u-1', cachedKey).messages, [{ id: 'm2', is_read: true }]);
    assert.equal(getCachedListSync('u-1', uncachedKey), null);
  });

  test('enforces body LRU, single-body cap, delete, and predicate eviction', async () => {
    await saveCachedBody('u-1', 'huge', { html: 'x'.repeat(MAX_SINGLE_BODY_CHARS + 1) });
    assert.equal(await readCachedBody('u-1', 'huge'), null, 'oversized single body skipped');

    for (let i = 0; i < MAX_CACHED_BODIES + 3; i += 1) {
      await saveCachedBody('u-1', `b${i}`, { html: `<p>${i}</p>`, hasBlockedRemoteImages: i % 2 === 0 });
    }
    assert.equal(mockDb.stores.bodies.size, MAX_CACHED_BODIES);

    const sampleId = [...mockDb.stores.bodies.keys()][0];
    await deleteCachedBody(sampleId);
    assert.equal(mockDb.stores.bodies.has(sampleId), false);

    await evictCachedBodies((b) => b.hasBlockedRemoteImages);
    for (const row of mockDb.stores.bodies.values()) {
      assert.equal(row.body.hasBlockedRemoteImages, false);
    }
  });

  test('listCacheKeyForState matches Snoozed, categorization, and sort scope', () => {
    const base = {
      selectedAccountId: null,
      selectedFolder: 'INBOX',
      threadedView: true,
      threadInboxSent: true,
      listSort: {},
      listFilter: 'primary|all',
      categorizationEnabled: false,
      accounts: [],
    };
    const k1 = listCacheKeyForState(base);
    const k2 = listCacheKeyForState({ ...base, listFilter: 'primary|unread' });
    const k3 = listCacheKeyForState({ ...base, selectedFolder: 'Snoozed' });
    assert.notEqual(k1, k2);
    assert.notEqual(k1, k3);
  });
});
