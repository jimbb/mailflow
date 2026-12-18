import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearViewSnapshot,
  readViewSnapshot,
  saveViewSnapshot,
  VIEW_SESSION_KEY,
  VIEW_SESSION_TTL_MS,
} from './viewSession.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    size: () => map.size,
  };
}

describe('viewSession', () => {
  it('saves and restores search query and selected message in sessionStorage on desktop', () => {
    const session = memoryStorage();
    const local = memoryStorage();
    const nav = { standalone: false };
    let clock = 1_000_000;

    saveViewSnapshot({
      userId: 'user-1',
      selectedAccountId: null,
      selectedFolder: 'INBOX',
      searchQuery: 'invoice',
      selectedMessageId: 'msg-42',
    }, { nav, session, local, now: () => clock });

    assert.ok(session.getItem(VIEW_SESSION_KEY));
    assert.equal(local.getItem(VIEW_SESSION_KEY), null);

    clock += 5_000;
    const restored = readViewSnapshot('user-1', {
      selectedAccountId: null,
      selectedFolder: 'INBOX',
      nav, session, local, now: () => clock,
    });
    assert.deepEqual(restored, { searchQuery: 'invoice', selectedMessageId: 'msg-42' });
  });

  it('uses localStorage in an iOS standalone PWA so the snapshot survives eviction', () => {
    const session = memoryStorage();
    const local = memoryStorage();
    const nav = { standalone: true };

    saveViewSnapshot({
      userId: 'user-1',
      selectedAccountId: 'acct-1',
      selectedFolder: 'INBOX',
      searchQuery: 'shipping',
      selectedMessageId: 'msg-99',
    }, { nav, session, local, now: () => 10_000 });

    assert.equal(session.getItem(VIEW_SESSION_KEY), null);
    assert.ok(local.getItem(VIEW_SESSION_KEY));

    const restored = readViewSnapshot('user-1', {
      selectedAccountId: 'acct-1',
      selectedFolder: 'INBOX',
      nav, session, local, now: () => 20_000,
    });
    assert.deepEqual(restored, { searchQuery: 'shipping', selectedMessageId: 'msg-99' });
  });

  it('clears the snapshot when both search and message are empty', () => {
    const session = memoryStorage();
    const local = memoryStorage();
    const nav = { standalone: true };

    saveViewSnapshot({
      userId: 'user-1', searchQuery: 'receipt', selectedMessageId: 'msg-1',
    }, { nav, session, local, now: () => 1000 });
    assert.ok(local.getItem(VIEW_SESSION_KEY));

    saveViewSnapshot({
      userId: 'user-1', searchQuery: '   ', selectedMessageId: null,
    }, { nav, session, local, now: () => 2000 });
    assert.equal(local.getItem(VIEW_SESSION_KEY), null);
  });

  it('rejects and clears snapshots for another user or past the TTL', () => {
    const session = memoryStorage();
    const local = memoryStorage();
    const nav = { standalone: true };

    saveViewSnapshot({
      userId: 'alice', searchQuery: 'salary', selectedMessageId: 'msg-1',
    }, { nav, session, local, now: () => 1000 });

    assert.equal(readViewSnapshot('bob', { nav, session, local, now: () => 2000 }), null);
    assert.equal(local.getItem(VIEW_SESSION_KEY), null, 'different user wipes stored snapshot');

    saveViewSnapshot({
      userId: 'alice', searchQuery: 'salary', selectedMessageId: 'msg-1',
    }, { nav, session, local, now: () => 1000 });

    assert.equal(
      readViewSnapshot('alice', { nav, session, local, now: () => 1000 + VIEW_SESSION_TTL_MS + 1 }),
      null,
    );
    assert.equal(local.getItem(VIEW_SESSION_KEY), null, 'expired snapshot is cleared');
  });

  it('ignores snapshots whose account or folder scope no longer matches', () => {
    const session = memoryStorage();
    const local = memoryStorage();
    const nav = { standalone: false };

    saveViewSnapshot({
      userId: 'user-1', selectedAccountId: 'acct-a', selectedFolder: 'Sent', searchQuery: 'report',
    }, { nav, session, local, now: () => 1000 });

    assert.equal(readViewSnapshot('user-1', {
      selectedAccountId: null, selectedFolder: 'INBOX', nav, session, local, now: () => 2000,
    }), null);
  });

  it('clearViewSnapshot clears both sessionStorage and localStorage', () => {
    const session = memoryStorage();
    const local = memoryStorage();
    session.setItem(VIEW_SESSION_KEY, '{}');
    local.setItem(VIEW_SESSION_KEY, '{}');
    clearViewSnapshot({ session, local });
    assert.equal(session.getItem(VIEW_SESSION_KEY), null);
    assert.equal(local.getItem(VIEW_SESSION_KEY), null);
  });
});
