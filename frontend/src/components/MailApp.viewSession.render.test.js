// Render test for MailApp session view restore:
// when the page reloads in the same session (or an iOS standalone PWA reloads "/" after
// closing a fallback document view or returning from another app), MailApp restores the
// active search query and open message instead of dropping back to the inbox list.

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

const STUBS = {
  '/components/Sidebar.jsx': 'export default function Sidebar() { return null; }',
  '/components/MessageList.jsx': 'export default function MessageList() { return null; }',
  '/components/ReadingPane.jsx': 'export default function ReadingPane() { return null; }',
  '/components/NotificationToasts.jsx': 'export default function NotificationToasts() { return null; }',
  '/components/CommandPalette.jsx': 'export default function CommandPalette() { return null; }',
  '/components/ComposeModal.jsx': 'export default function ComposeModal() { return null; }',
  '/components/ContactsPage.jsx': 'export default function ContactsPage() { return null; }',
  '/components/WindowLayer.jsx': 'export default function WindowLayer() { return null; }',
  '/components/AdminPanel.jsx': 'export default function AdminPanel() { return null; }',
  '/components/ElectronNotificationBridge.jsx': 'export default function ElectronNotificationBridge() { return null; }',
  '/components/InboxReplyDraftObserver.js': 'export default function InboxReplyDraftObserver() { return null; }',
  '/plugins/PluginSlot.jsx': 'export const usePluginSlot = () => []; export const usePluginCollected = () => []; export function PluginSlot() { return null; } export function PluginRuntime() { return null; }',
  '/hooks/useWebSocket.js': 'export const useWebSocket = () => ({ current: { readyState: 1 } }); export const PUSH_RECEIVED_EVENT = "mailflow:push_received";',
};

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en", changeLanguage: () => {} } });',
        'export const initReactI18next = { type: "3rdParty", init: () => {} };',
        'export default { useTranslation, initReactI18next };',
      ].join('\n') };
    }
    const stub = Object.keys(STUBS).find(path => url.endsWith(path));
    if (stub) return { format: 'module', shortCircuit: true, source: STUBS[stub] };
    if (url.endsWith('.json')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(new URL(url), 'utf8')}` };
    }
    const shimViteEnv = (code) => code.replaceAll('import.meta.env', 'globalThis.__VITE_ENV__');
    if (url.endsWith('.jsx')) {
      const out = transform(readFileSync(new URL(url), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url });
      return { format: 'module', shortCircuit: true, source: shimViteEnv(out.code) };
    }
    if (url.startsWith('file:') && url.endsWith('.js')) {
      const code = readFileSync(new URL(url), 'utf8');
      if (code.includes('import.meta.env')) return { format: 'module', shortCircuit: true, source: shimViteEnv(code) };
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid/', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document,
  localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
  history: dom.window.history,
  CustomEvent: dom.window.CustomEvent, Event: dom.window.Event,
  Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
  getComputedStyle: dom.window.getComputedStyle,
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
globalThis.matchMedia = dom.window.matchMedia;
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}), text: async () => '{}' });

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { api } = await import('../utils/api.js');
const { useStore } = await import('../store/index.js');
const { clearViewSnapshot, readViewSnapshot, saveViewSnapshot } = await import('../utils/viewSession.js');
const MailApp = (await import('./MailApp.jsx')).default;

const originalApi = { ...api, todoist: api.todoist };
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
let root;
let resolvedIds;

const settle = () => React.act(async () => {
  for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
});

beforeEach(() => {
  resolvedIds = [];
  clearViewSnapshot();
  dom.window.history.replaceState(null, '', '/');
  Object.assign(api, {
    getAccounts: async () => [],
    getUnreadCounts: async () => ({ total: 0, byAccount: {}, snapshots: {}, complete: true }),
    getFolders: async () => [],
    resolveMessage: async (id) => {
      resolvedIds.push(id);
      return { id, account_id: 'acct-1', folder: 'INBOX', subject: 'Weekly dispatch', is_read: true };
    },
    todoist: { ...originalApi.todoist, status: async () => ({ connected: false }) },
  });
  useStore.setState({
    user: { id: 'user-1' },
    isLocked: false,
    selectedAccountId: null,
    selectedFolder: 'INBOX',
    searchQuery: '',
    searchResults: [],
    selectedMessageId: null,
    threadMessages: {},
  });
  root = createRoot(document.getElementById('root'));
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  Object.assign(api, originalApi);
  clearViewSnapshot();
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
});

describe('MailApp session view restore', () => {
  test('restores search query and open message after a reload and persists updates', async () => {
    saveViewSnapshot({
      userId: 'user-1',
      selectedAccountId: null,
      selectedFolder: 'INBOX',
      searchQuery: 'dispatch',
      selectedMessageId: 'msg-77',
    });

    await React.act(async () => { root.render(React.createElement(MailApp)); });
    await settle();

    const state = useStore.getState();
    assert.equal(state.searchQuery, 'dispatch');
    assert.equal(state.selectedMessageId, 'msg-77');
    assert.deepEqual(resolvedIds, ['msg-77']);
    assert.equal(state.threadMessages.__dl_msg_77, undefined);
    assert.equal(state.threadMessages['__dl_msg-77']?.[0]?.id, 'msg-77');

    // Backing out to the search list keeps the search query in the snapshot.
    await React.act(async () => { useStore.getState().setSelectedMessage(null); });
    assert.deepEqual(
      readViewSnapshot('user-1', { selectedAccountId: null, selectedFolder: 'INBOX' }),
      { searchQuery: 'dispatch', selectedMessageId: null },
    );

    // Clearing search removes the snapshot completely.
    await React.act(async () => { useStore.getState().setSearchQuery(''); });
    assert.equal(readViewSnapshot('user-1', { selectedAccountId: null, selectedFolder: 'INBOX' }), null);
  });

  test('does not override an explicit ?m= deep link with a previous session snapshot', async () => {
    saveViewSnapshot({
      userId: 'user-1',
      selectedAccountId: null,
      selectedFolder: 'INBOX',
      searchQuery: 'old-search',
      selectedMessageId: 'msg-old',
    });
    dom.window.history.replaceState(null, '', '/?m=msg-deeplink');

    await React.act(async () => { root.render(React.createElement(MailApp)); });
    await settle();

    const state = useStore.getState();
    assert.equal(state.searchQuery, '');
    assert.equal(state.selectedMessageId, 'msg-deeplink');
    assert.deepEqual(resolvedIds, ['msg-deeplink']);
  });
});
