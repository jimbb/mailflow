// #689: a push about one message gets Mark as read / Archive buttons, which run without opening
// the app and fall back to opening it at the message when they can't.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
const ID = '11111111-1111-4111-8111-111111111111';

// Load sw.js against a fake service worker scope. `respond(path, init)` answers fetch.
function loadWorker(respond = () => ({ ok: true, json: async () => ({}) }), windows = [], { withCaches = false } = {}) {
  const listeners = {};
  const shown = [];
  const opened = [];
  const fetches = [];
  const cacheStores = new Map();
  const caches = withCaches ? {
    _stores: cacheStores,
    open: async (name) => {
      if (!cacheStores.has(name)) cacheStores.set(name, new Map());
      const store = cacheStores.get(name);
      const keyOf = (req) => (typeof req === 'string' ? req : req.url);
      return {
        match: async (req) => store.get(keyOf(req)),
        put: async (req, res) => { store.set(keyOf(req), res); },
        delete: async (req) => store.delete(keyOf(req)),
        keys: async () => [...store.keys()].map((url) => ({ url })),
      };
    },
    keys: async () => [...cacheStores.keys()],
    delete: async (name) => cacheStores.delete(name),
  } : undefined;
  const self = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: () => {},
    registration: { showNotification: async (title, options) => { shown.push(JSON.parse(JSON.stringify({ title, options }))); } },
    clients: {
      claim: async () => {},
      matchAll: async () => windows,
      openWindow: async url => { opened.push(url); },
    },
    location: { origin: 'https://mail.example' },
  };
  const fetch = async (input, init = {}) => {
    const path = typeof input === 'string' ? input : input.url;
    fetches.push({ path, ...init, ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
    const res = respond(path, init);
    if (res instanceof Error) throw res;
    return res;
  };
  // No indexedDB: storePendingDeepLink's guard resolves at once. What the fakes record is copied
  // through JSON, so it compares as plain objects of this realm.
  const globals = { self, fetch, URL, JSON, Promise, Array, Set, RegExp, encodeURIComponent };
  if (caches) globals.caches = caches;
  vm.runInNewContext(SOURCE, globals);
  const run = async (type, event = {}) => {
    let done = Promise.resolve();
    listeners[type]({ ...event, waitUntil: p => { done = p; } });
    await done;
  };
  const runFetch = async (request) => {
    let responded = null;
    const waited = [];
    listeners.fetch({
      request,
      respondWith: (p) => { responded = p; },
      waitUntil: (p) => { waited.push(p); },
    });
    if (!responded) return { intercepted: false, response: null, flush: async () => {} };
    const response = await responded;
    return {
      intercepted: true,
      response,
      flush: async () => { await Promise.all(waited); },
    };
  };
  return { run, runFetch, shown, opened, fetches, cacheStores };
}

const push = payload => ({ data: { json: () => payload } });
const click = (action, data) => ({ action, notification: { data, close() {} } });

test('a push about one message offers the two actions and a unique tag; a summary card offers none and coalesces', async () => {
  const sw = loadWorker();
  await sw.run('push', push({ title: 'Ann', body: 'Hi\nPreview', url: `/?m=${ID}`, messageId: ID }));
  await sw.run('push', push({ title: 'Bob', body: '2 new messages', url: `/?m=${ID}` }));
  assert.deepEqual(sw.shown[0].options.actions.map(a => a.action), ['read', 'archive']);
  assert.deepEqual(sw.shown[0].options.data, { url: `/?m=${ID}`, messageId: ID });
  assert.equal(sw.shown[0].options.tag, `mailflow-msg-${ID}`);
  assert.equal(sw.shown[1].options.actions, undefined);
  assert.equal(sw.shown[1].options.tag, 'mailflow-new-mail');
});

test('Mark as read marks the message read without opening the app', async () => {
  const sw = loadWorker();
  await sw.run('notificationclick', click('read', { url: `/?m=${ID}`, messageId: ID }));
  assert.equal(sw.fetches.length, 1);
  assert.deepEqual(
    { path: sw.fetches[0].path, method: sw.fetches[0].method, body: sw.fetches[0].body },
    { path: `/api/mail/messages/${ID}/read`, method: 'PATCH', body: { read: true } },
  );
  assert.equal(sw.fetches[0].credentials, 'include');
  assert.equal(sw.fetches[0].headers['X-Requested-With'], 'MailFlow');
  assert.deepEqual(sw.opened, []);
});

test('Archive archives the message without opening the app', async () => {
  const sw = loadWorker(() => ({ ok: true, json: async () => ({ ok: true, archived: [ID], noArchiveFolder: [] }) }));
  await sw.run('notificationclick', click('archive', { url: `/?m=${ID}`, messageId: ID }));
  assert.deepEqual(
    { path: sw.fetches[0].path, method: sw.fetches[0].method, body: sw.fetches[0].body },
    { path: '/api/mail/messages/bulk-archive', method: 'POST', body: { ids: [ID] } },
  );
  assert.deepEqual(sw.opened, []);
  assert.deepEqual(sw.shown, []);
});

test('Archive on an account with no Archive folder says so instead of doing nothing', async () => {
  const sw = loadWorker(() => ({ ok: true, json: async () => ({ ok: true, archived: [], noArchiveFolder: ['acc'] }) }));
  await sw.run('notificationclick', click('archive', { url: `/?m=${ID}`, messageId: ID }));
  assert.equal(sw.shown.length, 1);
  assert.equal(sw.shown[0].title, 'Not archived');
  assert.deepEqual(sw.shown[0].options.data, { url: `/?m=${ID}` });
  assert.deepEqual(sw.opened, []);
});

for (const [name, response] of [
  ['signed out', { ok: false, status: 401 }],
  ['screen locked', { ok: false, status: 423 }],
  ['offline', new Error('network')],
]) {
  test(`an action that can't run (${name}) opens the app at the message`, async () => {
    const sw = loadWorker(() => response);
    await sw.run('notificationclick', click('read', { url: `/?m=${ID}`, messageId: ID }));
    assert.deepEqual(sw.opened, [`/?m=${ID}`]);
  });
}

test('a plain tap opens the message as before, and sends nothing', async () => {
  const sw = loadWorker();
  await sw.run('notificationclick', click('', { url: `/?m=${ID}`, messageId: ID }));
  assert.deepEqual(sw.fetches, []);
  assert.deepEqual(sw.opened, [`/?m=${ID}`]);
});

test('a push tells every open tab, so one whose socket died still hears of the new mail', async () => {
  const posted = [];
  const tab = name => ({ postMessage: data => posted.push({ name, data }) });
  const broken = { postMessage: () => { throw new Error('detached'); } };
  const sw = loadWorker(undefined, [tab('a'), broken, tab('b')]);
  await sw.run('push', push({ title: 'Ann', body: 'Hi', url: `/?m=${ID}`, messageId: ID, unreadCount: 3 }));
  assert.equal(sw.shown.length, 1, 'the notification is still shown');
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { name: 'a', data: { type: 'mailflow_push' } },
    { name: 'b', data: { type: 'mailflow_push' } },
  ], 'a tab that cannot be reached does not stop the others');
});

const fakeResponse = (body, { status = 200, type = 'basic', contentType = 'text/html; charset=utf-8' } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  type,
  body,
  headers: { get: (k) => (k.toLowerCase() === 'content-type' ? contentType : null) },
  clone() { return fakeResponse(body, { status, type, contentType }); },
});

test('app-shell caching bypasses API, auth, WebSocket, CardDAV, sw.js, non-GET, and cross-origin requests', async () => {
  const sw = loadWorker(() => fakeResponse('ok'), [], { withCaches: true });
  for (const req of [
    { url: 'https://mail.example/api/mail/messages', method: 'GET', mode: 'cors' },
    { url: 'https://mail.example/auth/oidc/login', method: 'GET', mode: 'navigate' },
    { url: 'https://mail.example/oauth/callback', method: 'GET', mode: 'navigate' },
    { url: 'https://mail.example/ws', method: 'GET', mode: 'cors' },
    { url: 'https://mail.example/carddav/', method: 'GET', mode: 'cors' },
    { url: 'https://mail.example/sw.js', method: 'GET', mode: 'same-origin' },
    { url: 'https://mail.example/', method: 'HEAD', mode: 'cors' },
    { url: 'https://mail.example/', method: 'POST', mode: 'navigate' },
    { url: 'https://other.example/assets/index.js', method: 'GET', mode: 'cors' },
  ]) {
    const out = await sw.runFetch(req);
    assert.equal(out.intercepted, false, `${req.method} ${req.url} must not be intercepted`);
  }
});

test('immutable assets are served cache-first after the first fetch, and 404s are never cached', async () => {
  let version = 0;
  const sw = loadWorker((url) => {
    if (url.includes('missing')) return fakeResponse('not found', { status: 404, contentType: 'text/plain' });
    version += 1;
    return fakeResponse(`bundle-v${version}`, { contentType: 'application/javascript' });
  }, [], { withCaches: true });

  const req = { url: 'https://mail.example/assets/index-abc123.js', method: 'GET', mode: 'cors' };
  const first = await sw.runFetch(req);
  await first.flush();
  assert.equal(first.response.body, 'bundle-v1');
  assert.equal(sw.fetches.length, 1);

  const second = await sw.runFetch(req);
  await second.flush();
  assert.equal(second.response.body, 'bundle-v1', 'served from cache without hitting the network');
  assert.equal(sw.fetches.length, 1);

  const missing = await sw.runFetch({ url: 'https://mail.example/assets/missing.js', method: 'GET', mode: 'cors' });
  await missing.flush();
  assert.equal(missing.response.status, 404);
  assert.equal(sw.cacheStores.get('mailflow-assets-v1').has('https://mail.example/assets/missing.js'), false);
});

test('navigation uses stale-while-revalidate on launch and network-first on reload', async () => {
  let build = 1;
  let offline = false;
  const sw = loadWorker(() => {
    if (offline) return new Error('offline');
    return fakeResponse(`<html>build-${build}</html>`);
  }, [], { withCaches: true });

  // First cold visit populates the shell cache.
  const first = await sw.runFetch({ url: 'https://mail.example/?m=123', method: 'GET', mode: 'navigate', cache: 'default' });
  await first.flush();
  assert.equal(first.response.body, '<html>build-1</html>');

  // New deploy lands on the server.
  build = 2;

  // Normal PWA tap returns cached shell immediately and updates cache in the background.
  const second = await sw.runFetch({ url: 'https://mail.example/', method: 'GET', mode: 'navigate', cache: 'default' });
  assert.equal(second.response.body, '<html>build-1</html>');
  await second.flush();

  // Next launch immediately gets the background-refreshed build-2 shell.
  const third = await sw.runFetch({ url: 'https://mail.example/', method: 'GET', mode: 'navigate', cache: 'default' });
  assert.equal(third.response.body, '<html>build-2</html>');
  await third.flush();

  // Explicit reload (e.g. ErrorBoundary stale-build recovery) goes network-first immediately.
  build = 3;
  const reloaded = await sw.runFetch({ url: 'https://mail.example/', method: 'GET', mode: 'navigate', cache: 'reload' });
  await reloaded.flush();
  assert.equal(reloaded.response.body, '<html>build-3</html>');

  // Offline reload falls back to the cached shell.
  offline = true;
  const offlineReload = await sw.runFetch({ url: 'https://mail.example/', method: 'GET', mode: 'navigate', cache: 'reload' });
  await offlineReload.flush();
  assert.equal(offlineReload.response.body, '<html>build-3</html>');
});

test('navigation never caches 502 error pages or non-HTML responses', async () => {
  const sw = loadWorker(() => fakeResponse('502 Bad Gateway', { status: 502, contentType: 'text/html' }), [], { withCaches: true });
  const bad = await sw.runFetch({ url: 'https://mail.example/', method: 'GET', mode: 'navigate', cache: 'default' });
  await bad.flush();
  assert.equal(bad.response.status, 502);
  assert.equal(sw.cacheStores.get('mailflow-shell-v1')?.size ?? 0, 0);
});

test('activate removes outdated mailflow-* caches while preserving active and foreign caches', async () => {
  const sw = loadWorker(undefined, [], { withCaches: true });
  sw.cacheStores.set('mailflow-shell-v0', new Map());
  sw.cacheStores.set('mailflow-shell-v1', new Map());
  sw.cacheStores.set('other-app-cache', new Map());
  await sw.run('activate');
  assert.equal(sw.cacheStores.has('mailflow-shell-v0'), false);
  assert.equal(sw.cacheStores.has('mailflow-shell-v1'), true);
  assert.equal(sw.cacheStores.has('other-app-cache'), true);
});
