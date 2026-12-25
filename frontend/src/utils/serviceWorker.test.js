// #689: a push about one message gets Mark as read / Archive buttons, which run without opening
// the app and fall back to opening it at the message when they can't.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
const ID = '11111111-1111-4111-8111-111111111111';

// Load sw.js against a fake service worker scope. `respond(path, init)` answers fetch.
// `replaceByTag: false` behaves like iOS (WebKit): every showNotification adds a card under its own
// id, the tag never replaces one, and silent only drops the sound, so each show is a banner.
function loadWorker(respond = () => ({ ok: true, json: async () => ({}) }), windows = [], { replaceByTag = true, withCaches = false } = {}) {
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
  // The cards on screen: one per tag, as a browser keeps them.
  const cards = [];
  const badges = [];
  const self = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: () => {},
    registration: {
      showNotification: async (title, options) => {
        const copy = JSON.parse(JSON.stringify({ title, options }));
        shown.push(copy);
        const at = replaceByTag ? cards.findIndex(c => c.tag === options.tag) : -1;
        if (at >= 0) cards.splice(at, 1);
        const card = { title, tag: options.tag, data: copy.options.data, body: options.body, close() { cards.splice(cards.indexOf(card), 1); } };
        cards.push(card);
      },
      getNotifications: async ({ tag } = {}) => cards.filter(c => !tag || c.tag === tag),
    },
    navigator: {
      setAppBadge: async n => { badges.push(n); },
      clearAppBadge: async () => { badges.push(0); },
    },
    clients: { claim: async () => {}, matchAll: async () => windows, openWindow: async url => { opened.push(url); } },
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
  return { run, runFetch, shown, opened, fetches, cacheStores, cards, badges };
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

// #865: a new-mail card comes down once its messages were read, archived, moved or deleted. One with
// only some dealt with is left as it is: a recheck never shows a card.
const A = '22222222-2222-4222-8222-222222222222';
const B = '33333333-3333-4333-8333-333333333333';
const C = '44444444-4444-4444-8444-444444444444';
const reconcile = { data: { type: 'mailflow_reconcile_notifications' }, origin: 'https://mail.example' };
// The server's answer: which of the asked messages are still new.
function stillNew(left, unreadCount = left.length) {
  return (path, init) => {
    if (path !== '/api/mail/messages/still-new') return { ok: true, json: async () => ({}) };
    const asked = JSON.parse(init.body).messages.map(m => m.id);
    return { ok: true, json: async () => ({ unreadCount, messages: asked.filter(id => left.includes(id)).map(id => ({ id, fromName: `From ${id.slice(0, 1)}`, subject: `Subject ${id.slice(0, 1)}` })) }) };
  };
}

test('a push replacing a summary keeps the messages the old summary stood for', async () => {
  const sw = loadWorker();
  await sw.run('push', push({ title: 'Ann', body: 'Hi', messages: [{ id: A, folder: 'INBOX' }] }));
  await sw.run('push', push({ title: 'Bob', body: '2 new messages', messages: [{ id: B, folder: 'INBOX' }, { id: C, folder: 'Receipts' }] }));
  assert.equal(sw.cards.length, 1, 'still one card');
  assert.deepEqual(sw.cards[0].data.messages, [
    { id: A, folder: 'INBOX' }, { id: B, folder: 'INBOX' }, { id: C, folder: 'Receipts' },
  ]);
  assert.equal(sw.cards[0].body, '2 new messages', 'what it says is unchanged');
});

test('when every message was dealt with the card comes down and the badge clears', async () => {
  const sw = loadWorker(stillNew([], 0));
  await sw.run('push', push({ title: 'Bob', body: '2 new messages', messages: [{ id: A, folder: 'INBOX' }, { id: B, folder: 'INBOX' }] }));
  await sw.run('message', reconcile);
  assert.deepEqual(sw.fetches.map(f => [f.path, f.method, f.body]), [
    ['/api/mail/messages/still-new', 'POST', { messages: [{ id: A, folder: 'INBOX' }, { id: B, folder: 'INBOX' }] }],
  ]);
  assert.equal(sw.cards.length, 0);
  assert.equal(sw.badges.at(-1), 0);
});

test('when some are left the card stays as it was and only the badge moves', async () => {
  for (const replaceByTag of [true, false]) {
    const sw = loadWorker(stillNew([B, C], 7), [], { replaceByTag });
    await sw.run('push', push({ title: 'Ann', body: '3 new messages', messages: [{ id: A, folder: 'INBOX' }, { id: B, folder: 'INBOX' }, { id: C, folder: 'INBOX' }] }));
    await sw.run('message', reconcile);
    assert.equal(sw.shown.length, 1, 'not shown again');
    assert.equal(sw.cards.length, 1);
    assert.equal(sw.cards[0].body, '3 new messages');
    assert.equal(sw.badges.at(-1), 7);
  }
});

test('nothing changes when all are still new, or the server cannot say', async () => {
  for (const respond of [stillNew([A]), () => ({ ok: false, status: 423 }), () => new Error('offline')]) {
    const sw = loadWorker(respond);
    await sw.run('push', push({ title: 'Ann', body: 'Hi', messageId: A, messages: [{ id: A, folder: 'INBOX' }] }));
    await sw.run('message', reconcile);
    assert.equal(sw.shown.length, 1, 'not shown again');
    assert.equal(sw.cards.length, 1, 'still up');
  }
});

test('a card from before messages were listed is left alone, and a foreign message ignored', async () => {
  const sw = loadWorker(stillNew([]));
  await sw.run('push', push({ title: 'Ann', body: 'Hi', messageId: A }));
  await sw.run('message', reconcile);
  await sw.run('message', { ...reconcile, origin: 'https://evil.example' });
  assert.equal(sw.fetches.length, 0);
  assert.equal(sw.cards.length, 1);
});

// On iOS a card cannot be rewritten in place: showing it again adds a banner beside the old card, and
// the next recheck finds both and shows each again. A recheck only ever takes cards down.
test('iOS: a recheck with some messages left shows nothing, however often it runs', async () => {
  const sw = loadWorker(stillNew([B, C], 2), [], { replaceByTag: false });
  await sw.run('push', push({ title: 'Ann', body: '3 new messages', messages: [{ id: A, folder: 'INBOX' }, { id: B, folder: 'INBOX' }, { id: C, folder: 'INBOX' }] }));
  for (let i = 0; i < 4; i++) await sw.run('message', reconcile);
  assert.equal(sw.shown.length, 1, 'only the push itself was shown');
  assert.equal(sw.cards.length, 1);
  assert.equal(sw.badges.at(-1), 2, 'the badge still follows the count');
});

for (const replaceByTag of [true, false]) {
test(`stacked cards come down independently (replaceByTag=${replaceByTag})`, async () => {
  let left = [B];
  const sw = loadWorker((path, init) => stillNew(left, left.length)(path, init), [], { replaceByTag });
  await sw.run('push', push({ title: 'Ann', body: 'Hi', messageId: A, messages: [{ id: A, folder: 'INBOX' }] }));
  await sw.run('push', push({ title: 'Bob', body: 'Hello', messageId: B, messages: [{ id: B, folder: 'INBOX' }] }));
  assert.equal(sw.cards.length, 2);
  await sw.run('message', reconcile);
  assert.equal(sw.cards.length, 1, "Ann's card is down; Bob's carries B and stays");
  assert.equal(sw.shown.length, 2, 'nothing shown by the recheck');
  left = [];
  await sw.run('message', reconcile);
  assert.equal(sw.cards.length, 0);
  assert.equal(sw.shown.length, 2);
});
}
