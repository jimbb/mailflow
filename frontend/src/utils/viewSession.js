// Persists the active search query and open message id across same-session reloads, so a forced
// reload (for example iOS standalone PWA reloading "/" after closing a fallback file view or after
// background tab eviction) returns the user to the email they were reading and its search results
// instead of dumping them back on the default inbox list.
//
// Desktop and regular browser tabs use sessionStorage (strictly per-tab so a second tab never
// inherits the first tab's open email). An iOS home-screen PWA has only one window and can be
// evicted while the user switches to another app, so it uses localStorage with a short TTL.
// Both stores are cleared on sign-out, user switch, and screen lock.

import { isStandaloneIosPwa } from './fileDownload.js';

export const VIEW_SESSION_KEY = 'mailflow_view_session';
export const VIEW_SESSION_TTL_MS = 30 * 60 * 1000;

function safeStorage(kind) {
  try {
    return kind === 'local' ? globalThis.localStorage : globalThis.sessionStorage;
  } catch {
    return null;
  }
}

export function viewSessionStorage({
  nav = globalThis.navigator,
  session = safeStorage('session'),
  local = safeStorage('local'),
} = {}) {
  return isStandaloneIosPwa(nav) ? (local || session) : (session || local);
}

export function clearViewSnapshot({
  session = safeStorage('session'),
  local = safeStorage('local'),
} = {}) {
  try { session?.removeItem(VIEW_SESSION_KEY); } catch { /* ignore storage errors */ }
  try { local?.removeItem(VIEW_SESSION_KEY); } catch { /* ignore storage errors */ }
}

export function saveViewSnapshot({
  userId,
  selectedAccountId = null,
  selectedFolder = 'INBOX',
  searchQuery = '',
  selectedMessageId = null,
} = {}, {
  nav = globalThis.navigator,
  session = safeStorage('session'),
  local = safeStorage('local'),
  now = Date.now,
} = {}) {
  const storage = viewSessionStorage({ nav, session, local });
  if (!storage) return;
  const q = typeof searchQuery === 'string' ? searchQuery : '';
  const msgId = typeof selectedMessageId === 'string' && selectedMessageId ? selectedMessageId : null;
  if (!userId || (!q.trim() && !msgId)) {
    clearViewSnapshot({ session, local });
    return;
  }
  const payload = {
    userId,
    selectedAccountId: selectedAccountId ?? null,
    selectedFolder: selectedFolder || 'INBOX',
    searchQuery: q,
    selectedMessageId: msgId,
    savedAt: now(),
  };
  try {
    storage.setItem(VIEW_SESSION_KEY, JSON.stringify(payload));
  } catch { /* ignore quota / private-mode errors */ }
}

export function readViewSnapshot(userId, {
  selectedAccountId = null,
  selectedFolder = 'INBOX',
  nav = globalThis.navigator,
  session = safeStorage('session'),
  local = safeStorage('local'),
  now = Date.now,
  ttlMs = VIEW_SESSION_TTL_MS,
} = {}) {
  if (!userId) return null;
  const storage = viewSessionStorage({ nav, session, local });
  if (!storage) return null;
  let raw;
  try {
    raw = storage.getItem(VIEW_SESSION_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    clearViewSnapshot({ session, local });
    return null;
  }
  if (!data || typeof data !== 'object' || data.userId !== userId) {
    clearViewSnapshot({ session, local });
    return null;
  }
  const age = now() - Number(data.savedAt);
  if (!Number.isFinite(age) || age > ttlMs || age < -60_000) {
    clearViewSnapshot({ session, local });
    return null;
  }
  const savedAccount = data.selectedAccountId ?? null;
  const currentAccount = selectedAccountId ?? null;
  const savedFolder = data.selectedFolder || 'INBOX';
  const currentFolder = selectedFolder || 'INBOX';
  if (savedAccount !== currentAccount || savedFolder !== currentFolder) {
    return null;
  }
  const searchQuery = typeof data.searchQuery === 'string' ? data.searchQuery : '';
  const selectedMessageId = typeof data.selectedMessageId === 'string' && data.selectedMessageId
    ? data.selectedMessageId : null;
  if (!searchQuery.trim() && !selectedMessageId) {
    clearViewSnapshot({ session, local });
    return null;
  }
  return { searchQuery, selectedMessageId };
}
