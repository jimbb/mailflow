import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k, vars) => vars?.message ? `${k}:${vars.message}` : k, i18n: { language: "en", changeLanguage: () => {} } });',
        'export const initReactI18next = { type: "3rdParty", init: () => {} };',
        'export const Trans = ({ children }) => children ?? null;',
        'export const I18nextProvider = ({ children }) => children ?? null;',
        'export default { useTranslation, initReactI18next };',
      ].join('\n') };
    }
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

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
  DOMParser: dom.window.DOMParser,
  CustomEvent: dom.window.CustomEvent,
  Node: dom.window.Node,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  getComputedStyle: dom.window.getComputedStyle,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.requestAnimationFrame ??= cb => setTimeout(() => cb(Date.now()), 0);
globalThis.cancelAnimationFrame ??= id => clearTimeout(id);
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const ConversationPane = (await import('./ConversationPane.jsx')).default;
const InlineQuickReply = (await import('./InlineQuickReply.jsx')).default;
const { useStore } = await import('../store/index.js');
const { bodyCache } = await import('../utils/bodyCache.js');
const { shortcutBus } = await import('../utils/shortcutBus.js');
const { MAX_INSTRUCTION_CHARS } = await import('../utils/aiReply.js');
const { AI_MESSAGE_MAX_CHARS } = await import('../aiActions.js');
const { AUTOSAVE_TICK_MS, AUTOSAVE_MIN_GAP_MS, AUTOSAVE_MAX_MS } = await import('../utils/draftAutosave.js');

const THREAD_A = [
  {
    id: 'm1',
    account_id: 'acct-1',
    folder: 'INBOX',
    thread_id: '<t1@x>',
    message_id: '<m1@x>',
    subject: 'Project update',
    from_email: 'alice@partner.example',
    from_name: 'Alice',
    to_addresses: [{ email: 'sales@example.com', name: 'Sales' }, { email: 'bob@partner.example', name: 'Bob' }],
    cc_addresses: [{ email: 'carol@partner.example', name: 'Carol' }],
    date: '2026-02-01T10:00:00Z',
    is_read: true,
    snippet: 'First message',
  },
  {
    id: 'm2',
    account_id: 'acct-1',
    folder: 'INBOX',
    thread_id: '<t1@x>',
    message_id: '<m2@x>',
    in_reply_to: '<m1@x>',
    subject: 'Re: Project update',
    from_email: 'dave@partner.example',
    from_name: 'Dave',
    to_addresses: [{ email: 'sales@example.com', name: 'Sales' }],
    cc_addresses: [{ email: 'bob@partner.example', name: 'Bob' }],
    date: '2026-02-02T10:00:00Z',
    is_read: true,
    snippet: 'Latest message',
  },
];

const THREAD_B = [
  {
    id: 'm3',
    account_id: 'acct-1',
    folder: 'INBOX',
    thread_id: '<t2@x>',
    message_id: '<m3@x>',
    subject: 'Second thread',
    from_email: 'erin@partner.example',
    from_name: 'Erin',
    to_addresses: [{ email: 'me@example.com', name: 'Me' }],
    date: '2026-02-03T10:00:00Z',
    is_read: true,
    snippet: 'Another thread',
  },
];

const ACCOUNT = {
  id: 'acct-1',
  email_address: 'me@example.com',
  sender_name: 'Alex',
  signature: '<p>Best,<br>Alex</p>',
  signature_enabled: true,
  aliases: [{ id: 'alias-sales', email: 'sales@example.com', name: 'Sales Team', signature: null }],
};

let root;
before(() => { root = createRoot(document.getElementById('root')); });
after(async () => { await React.act(async () => root.unmount()); });
beforeEach(() => {
  bodyCache.clear();
  useStore.setState({
    user: { id: 'u1' },
    accounts: [ACCOUNT],
    folders: { 'acct-1': [{ path: 'INBOX' }, { path: 'Drafts', specialUse: '\\Drafts' }, { path: 'Sent', specialUse: '\\Sent' }] },
    inlineQuickReply: true,
    replyDefault: 'reply',
    plaintextEmail: false,
    darkEmailBodies: false,
    notifications: [],
    composeData: null,
    composing: false,
    messageWindows: [],
    selectedAccountId: 'acct-1',
    conversationMode: 'threaded',
    searchQuery: '',
    replyDraftRevision: 0,
  });
});

const flush = async (ms = 30) => {
  await React.act(async () => { await new Promise(r => setTimeout(r, ms)); });
};
const flushMicro = async () => {
  await React.act(async () => { await new Promise(r => setImmediate(r)); });
};
const click = async (el) => {
  assert.ok(el, 'expected element to click');
  await React.act(async () => {
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
};
const setTextarea = async (el, value) => {
  assert.ok(el, 'expected textarea');
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
  await React.act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
};
const qr = () => document.querySelector('[data-inline-quick-reply]');
const replyBox = () => qr()?.querySelector('textarea[aria-label="quickReply.placeholder"]');
const instructionBox = () => qr()?.querySelector('textarea[aria-label="compose.toolbar.aiReplyInstruction"]');
const btnByLabel = (label, scope = document) => scope.querySelector(`button[aria-label="${label}"]`);
const btnByText = (text, scope = document) => [...scope.querySelectorAll('button')].find(b => b.textContent === text);

function makeFetchMock(handlers = {}) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: u, method, body, headers: opts.headers });

    if (handlers.custom) {
      const customRes = await handlers.custom(u, { method, body, opts });
      if (customRes) return customRes;
    }
    if (u.includes('/ai/status')) {
      return { ok: true, status: 200, json: async () => handlers.aiStatus ?? { enabled: true, features: { summarize: true, compose: true } } };
    }
    if (u.includes('/mail/thread?')) {
      const isB = u.includes(encodeURIComponent('<t2@x>'));
      return { ok: true, status: 200, json: async () => ({ messages: isB ? THREAD_B : THREAD_A }) };
    }
    if (u.includes('/reply-draft')) {
      if (handlers.getReplyDraft) return handlers.getReplyDraft(u);
      return { ok: true, status: 200, json: async () => ({ draft: null }) };
    }
    if (u.includes('/mail/messages/') && u.includes('/body')) {
      const id = /\/messages\/([^/]+)\/body/.exec(u)?.[1];
      return { ok: true, status: 200, json: async () => ({ html: `<p>Body of ${id}</p>`, text: `Body of ${id}`, attachments: [] }) };
    }
    if (u.endsWith('/mail/draft') && method === 'POST') {
      if (handlers.saveDraft) return handlers.saveDraft(body);
      return { ok: true, status: 200, json: async () => ({ uid: 101, folder: 'Drafts', messageId: '<draft-1@x>' }) };
    }
    if (u.includes('/mail/draft/') && method === 'DELETE') {
      if (handlers.deleteDraft) return handlers.deleteDraft(u);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (u.endsWith('/mail/send') && method === 'POST') {
      if (handlers.send) return handlers.send(body, opts);
      return { ok: true, status: 200, json: async () => ({ ok: true, messageId: '<sent@x>' }) };
    }
    if (u.endsWith('/ai/chat') && method === 'POST') {
      if (handlers.aiChat) return handlers.aiChat(body, opts);
      const sse = 'data: {"choices":[{"delta":{"content":"Polished "}}]}\n\ndata: {"choices":[{"delta":{"content":"reply."}}]}\n\ndata: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return { fn, calls };
}

describe('InlineQuickReply', () => {
  test('close button hides quick reply, saves unsaved draft first, and Reply / shortcut / thread change shows it again', async (t) => {
    const savedDrafts = [];
    const { fn } = makeFetchMock({
      saveDraft: (body) => {
        savedDrafts.push(body);
        return { ok: true, status: 200, json: async () => ({ uid: 201, folder: 'Drafts' }) };
      },
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fn;
    t.after(async () => {
      globalThis.fetch = prevFetch;
      await React.act(async () => root.render(React.createElement('div')));
    });

    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'cp-close', threadId: '<t1@x>', folder: 'INBOX', accountId: 'acct-1', selectedMessageId: 'm2' }));
    });
    await flush(50);

    assert.ok(qr(), 'quick reply starts visible');
    const closeBtn = btnByLabel('quickReply.close', qr());
    assert.ok(closeBtn, 'close button has quickReply.close aria-label');
    assert.equal(closeBtn.getAttribute('title'), 'quickReply.close');

    // Typing then closing saves the draft first and hides the box
    await setTextarea(replyBox(), 'Unsaved draft before close');
    await click(closeBtn);
    await flush(30);
    assert.equal(savedDrafts.length, 1, 'unsaved text saved as draft on close');
    assert.equal(savedDrafts[0].body, 'Unsaved draft before close');
    assert.equal(qr(), null, 'quick reply is hidden after close');

    // Clicking Reply on a card shows it again
    const m2Card = document.querySelector('[data-message-id="m2"]');
    await click(btnByLabel('message.reply', m2Card));
    await flush(30);
    assert.ok(qr(), 'card Reply button reopens quick reply');

    // Closing again (empty box -> no extra save) then using shortcut 'reply' reopens it
    await click(btnByLabel('quickReply.close', qr()));
    await flush(20);
    assert.equal(savedDrafts.length, 1, 'empty close does not save a draft');
    assert.equal(qr(), null);

    await React.act(async () => { shortcutBus.emit('reply'); });
    await flush(30);
    assert.ok(qr(), 'r shortcut reopens quick reply');

    // Closing then switching to another thread resets closed state
    await click(btnByLabel('quickReply.close', qr()));
    await flush(20);
    assert.equal(qr(), null);

    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'cp-close', threadId: '<t2@x>', folder: 'INBOX', accountId: 'acct-1', selectedMessageId: 'm3' }));
    });
    await flush(50);
    assert.ok(qr(), 'switching conversations resets closed state');
  });

  test('Save draft button writes a reply draft, replaces the previous copy on second save, and clearing deletes it', async (t) => {
    let nextUid = 300;
    const saved = [];
    const deleted = [];
    const { fn } = makeFetchMock({
      saveDraft: (body) => {
        saved.push(body);
        const uid = ++nextUid;
        return { ok: true, status: 200, json: async () => ({ uid, folder: 'Drafts', messageId: `<d-${uid}@x>` }) };
      },
      deleteDraft: (url) => {
        deleted.push(url);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fn;
    t.after(async () => {
      globalThis.fetch = prevFetch;
      await React.act(async () => root.render(React.createElement('div')));
    });

    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { targetMessage: THREAD_A[1], mode: true, aiEnabled: true }));
    });
    await flush(30);

    const saveBtn = () => btnByText('compose.saveDraft', qr());
    assert.equal(saveBtn().disabled, true, 'Save draft is disabled when empty');

    const revBefore = useStore.getState().replyDraftRevision;
    await setTextarea(replyBox(), 'First version');
    assert.equal(saveBtn().disabled, false);

    await click(saveBtn());
    await flush(30);

    assert.equal(saved.length, 1);
    assert.equal(saved[0].accountId, 'acct-1');
    assert.equal(saved[0].aliasId, 'alias-sales');
    assert.equal(saved[0].subject, 'Re: Project update');
    assert.equal(saved[0].inReplyTo, '<m2@x>');
    assert.equal(saved[0].references, '<m1@x> <m2@x>');
    assert.deepEqual(saved[0].to, ['Dave <dave@partner.example>']);
    assert.deepEqual(saved[0].cc, ['Bob <bob@partner.example>']);
    assert.equal(saved[0].body, 'First version');
    assert.equal(saved[0].bodyIsHtml, false);
    assert.equal(saved[0].existingUid, undefined);
    assert.match(qr().textContent, /compose\.draftSaved/, 'shows Draft saved status');
    assert.equal(useStore.getState().replyDraftRevision, revBefore + 1, 'invalidates reply drafts');

    // Second save passes the previous pointer to replace instead of duplicating
    await setTextarea(replyBox(), 'Second version');
    assert.doesNotMatch(qr().textContent, /compose\.draftSaved/, 'clears saved status while dirty');
    await click(saveBtn());
    await flush(30);

    assert.equal(saved.length, 2);
    assert.equal(saved[1].body, 'Second version');
    assert.equal(saved[1].existingUid, 301);
    assert.equal(saved[1].existingFolder, 'Drafts');
    assert.equal(saved[1].existingAccountId, 'acct-1');
    assert.match(qr().textContent, /compose\.draftSaved/);

    // Emptying the box deletes the saved draft
    const revBeforeDelete = useStore.getState().replyDraftRevision;
    await setTextarea(replyBox(), '');
    await flush(30);
    assert.equal(deleted.length, 1, 'emptying box deletes saved draft');
    assert.match(deleted[0], /\/mail\/draft\/302\?accountId=acct-1&folder=Drafts/);
    assert.equal(useStore.getState().replyDraftRevision, revBeforeDelete + 1);
  });

  test('autosave follows composer timing rules and skips while empty or while AI is streaming', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
    let nextUid = 400;
    const saved = [];
    let releaseAi;
    const { fn } = makeFetchMock({
      saveDraft: (body) => {
        saved.push(body);
        const uid = ++nextUid;
        return { ok: true, status: 200, json: async () => ({ uid, folder: 'Drafts' }) };
      },
      aiChat: () => new Promise(resolve => {
        releaseAi = () => resolve(new Response('data: {"choices":[{"delta":{"content":"AI text"}}]}\n\ndata: [DONE]\n\n', { status: 200 }));
      }),
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fn;
    t.after(async () => {
      t.mock.timers.reset();
      globalThis.fetch = prevFetch;
      await React.act(async () => root.render(React.createElement('div')));
    });

    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { targetMessage: THREAD_A[1], aiEnabled: true }));
    });
    await flushMicro();

    // Empty box never autosaves even after maxMs
    await React.act(async () => { t.mock.timers.tick(AUTOSAVE_MAX_MS + AUTOSAVE_TICK_MS); });
    await flushMicro();
    assert.equal(saved.length, 0, 'empty box is never autosaved');

    // Edit at t=35s (sinceSave >= minGapMs already); wait 5s idle -> autosaves
    await setTextarea(replyBox(), 'Autosave me');
    await React.act(async () => { t.mock.timers.tick(AUTOSAVE_TICK_MS); });
    await flushMicro();
    assert.equal(saved.length, 1, 'autosaves after 5s idle when gap satisfied');
    assert.equal(saved[0].body, 'Autosave me');

    // Edit immediately after save: must respect minGapMs (15s) before saving again
    await setTextarea(replyBox(), 'Autosave me 2');
    await React.act(async () => { t.mock.timers.tick(AUTOSAVE_TICK_MS * 2); }); // 10s < 15s
    await flushMicro();
    assert.equal(saved.length, 1, 'waits at least 15s between saves');

    await React.act(async () => { t.mock.timers.tick(AUTOSAVE_MIN_GAP_MS - AUTOSAVE_TICK_MS * 2); }); // reaches 15s
    await flushMicro();
    assert.equal(saved.length, 2, 'saves once minGapMs elapsed and idle');
    assert.equal(saved[1].existingUid, 401, 'second autosave replaces first uid');

    // Start AI rewrite streaming and verify autosave does not fire while streaming
    await setTextarea(replyBox(), 'Draft before rewrite');
    await click(btnByLabel('compose.toolbar.aiAssist', qr()));
    await click([...qr().querySelectorAll('[role="menuitem"]')].find(b => b.textContent === 'compose.toolbar.aiImprove'));
    await React.act(async () => { t.mock.timers.tick(AUTOSAVE_MAX_MS + AUTOSAVE_TICK_MS); });
    await flushMicro();
    assert.equal(saved.length, 2, 'does not autosave while AI is streaming');

    releaseAi();
    await flushMicro();
  });

  test('loads existing reply draft into an empty box, keeps pointer for send/pop-out, and never overwrites typed text', async (t) => {
    let resolveLookup;
    const savedDraftHtml = [
      '<p style="margin:0">Saved server reply</p>',
      '<div data-mailflow-signature="1" style="margin-top:16px;color:#555;font-size:13px"><p>Best,<br>Alex</p></div>',
      '<div style="border-left:3px solid #ccc"><p>On 2/2/2026, Dave &lt;dave@partner.example&gt; wrote:</p><p>Old msg</p></div>',
    ].join('');
    let lookupMode = 'immediate';
    const sendCalls = [];
    const deleted = [];
    const { fn } = makeFetchMock({
      getReplyDraft: () => {
        const res = {
          ok: true,
          status: 200,
          json: async () => ({
            draft: {
              uid: 555,
              folder: 'Drafts',
              account_id: 'acct-1',
              has_attachments: false,
              attachments_complete: true,
              to_addresses: [{ email: 'DAVE@partner.example', name: 'Dave' }],
              cc_addresses: [],
              bcc_addresses: [],
            },
            body: {
              html: savedDraftHtml,
              text: 'Saved server reply\n\n-- \nBest,\nAlex\n\n---\nOn 2/2/2026, Dave <dave@partner.example> wrote:\n> Old msg',
              attachments: [],
            },
          }),
        };
        if (lookupMode === 'deferred') return new Promise(resolve => { resolveLookup = () => resolve(res); });
        return res;
      },
      send: (body) => {
        sendCalls.push(body);
        return { ok: true, status: 200, json: async () => ({ ok: true, messageId: '<sent-555@x>' }) };
      },
      deleteDraft: (url) => {
        deleted.push(url);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fn;
    t.after(async () => {
      globalThis.fetch = prevFetch;
      await React.act(async () => {
        useStore.getState().closeCompose();
        root.render(React.createElement('div'));
      });
    });

    // 1. Immediate load fills empty box without signature or quoted history
    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'load-1', targetMessage: THREAD_A[1] }));
    });
    await flush(40);
    assert.equal(replyBox().value, 'Saved server reply', 'loaded draft body fills empty box without signature/quote');

    // Sending includes the loaded draft pointer
    await click(btnByText('compose.send', qr()));
    await flush(40);
    assert.equal(sendCalls.length, 1);
    assert.deepEqual(sendCalls[0].draft, { uid: 555, folder: 'Drafts', accountId: 'acct-1' }, 'send includes saved draft pointer');
    assert.equal(deleted.length, 1, 'non-pending send cleans up saved draft');

    // 2. Pop out passes draft pointer to full composer and does NOT delete the draft
    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'load-pop', targetMessage: THREAD_A[1] }));
    });
    await flush(40);
    assert.equal(replyBox().value, 'Saved server reply');
    await click(btnByLabel('quickReply.popOut', qr()));
    await flush(30);
    const popped = useStore.getState().composeData;
    assert.equal(popped?.draftUid, 555);
    assert.equal(popped?.draftFolder, 'Drafts');
    assert.equal(popped?.draftAccountId, 'acct-1');
    assert.equal(deleted.length, 1, 'pop-out never deletes the draft');

    // 3. Deferred lookup arriving after the user typed must NOT overwrite user input
    lookupMode = 'deferred';
    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'load-race', targetMessage: THREAD_A[1] }));
    });
    await setTextarea(replyBox(), 'User typed first');
    assert.ok(resolveLookup, 'lookup request was issued');
    resolveLookup();
    await flush(40);
    assert.equal(replyBox().value, 'User typed first', 'late reply-draft load does not overwrite user text');
  });

  test('skips reply drafts with attachments or extra Cc without overwriting them, and switches mode for matching Reply All drafts', async (t) => {
    const saved = [];
    let draftResponse = null;
    const { fn } = makeFetchMock({
      getReplyDraft: () => ({ ok: true, status: 200, json: async () => draftResponse }),
      saveDraft: (body) => {
        saved.push(body);
        return { ok: true, status: 200, json: async () => ({ uid: 800 + saved.length, folder: 'Drafts' }) };
      },
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fn;
    t.after(async () => {
      globalThis.fetch = prevFetch;
      await React.act(async () => root.render(React.createElement('div')));
    });

    // 1. Draft with an attachment stays untouched; later quick-reply save creates a fresh draft (no existingUid)
    draftResponse = {
      draft: {
        uid: 601,
        folder: 'Drafts',
        account_id: 'acct-1',
        has_attachments: true,
        attachments_complete: true,
        to_addresses: [{ email: 'dave@partner.example' }],
        cc_addresses: [],
        bcc_addresses: [],
      },
      body: {
        html: '<p>Composer draft with file</p>',
        attachments: [{ part: '2', filename: 'spec.pdf', size: 2048 }],
      },
    };
    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'skip-attach', targetMessage: THREAD_A[1] }));
    });
    await flush(40);
    assert.equal(replyBox().value, '', 'draft with attachment is not loaded into quick reply');

    await setTextarea(replyBox(), 'Separate quick reply');
    await click(btnByText('compose.saveDraft', qr()));
    await flush(30);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].existingUid, undefined, 'does not overwrite composer draft with attachments');

    // 2. Draft with an extra Cc edited in full composer stays untouched; later save sends no existingUid
    draftResponse = {
      draft: {
        uid: 602,
        folder: 'Drafts',
        account_id: 'acct-1',
        has_attachments: false,
        attachments_complete: true,
        to_addresses: [{ email: 'dave@partner.example' }],
        cc_addresses: [{ email: 'bob@partner.example' }, { email: 'extra@partner.example' }],
        bcc_addresses: [],
      },
      body: {
        html: '<p>Composer draft with extra Cc</p>',
        attachments: [],
      },
    };
    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'skip-cc', targetMessage: THREAD_A[1] }));
    });
    await flush(40);
    assert.equal(replyBox().value, '', 'draft with extra Cc is not loaded into quick reply');

    await setTextarea(replyBox(), 'Another quick reply');
    await click(btnByText('compose.saveDraft', qr()));
    await flush(30);
    assert.equal(saved.length, 2);
    assert.equal(saved[1].existingUid, undefined, 'does not overwrite composer draft with custom Cc');

    // 3. Matching Reply All draft switches quick reply from Reply to Reply All mode and loads it
    draftResponse = {
      draft: {
        uid: 603,
        folder: 'Drafts',
        account_id: 'acct-1',
        has_attachments: false,
        attachments_complete: true,
        to_addresses: [{ email: 'dave@partner.example' }],
        cc_addresses: [{ email: 'bob@partner.example' }],
        bcc_addresses: [],
      },
      body: {
        html: '<p>Saved reply-all draft</p>',
        attachments: [],
      },
    };
    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'match-replyall', targetMessage: THREAD_A[1], mode: false }));
    });
    await flush(40);
    assert.equal(replyBox().value, 'Saved reply-all draft', 'loads matching Reply All draft');
    const replyAllBtn = btnByText('message.replyAll', qr());
    assert.equal(replyAllBtn?.getAttribute('aria-pressed'), 'true', 'switches quick reply to Reply All mode');
  });

  test('saves dirty draft on unmount and preserves draft when send fails', async (t) => {
    const saved = [];
    const deleted = [];
    let failSend = true;
    const sendBodies = [];
    const { fn } = makeFetchMock({
      saveDraft: (body) => {
        saved.push(body);
        return { ok: true, status: 200, json: async () => ({ uid: 700 + saved.length, folder: 'Drafts' }) };
      },
      deleteDraft: (url) => {
        deleted.push(url);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
      send: (body) => {
        sendBodies.push(body);
        if (failSend) return { ok: false, status: 500, json: async () => ({ error: 'SMTP failed' }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, messageId: '<sent-701@x>' }) };
      },
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fn;
    t.after(async () => {
      globalThis.fetch = prevFetch;
      await React.act(async () => root.render(React.createElement('div')));
    });

    // Dirty draft saves automatically on unmount
    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'unmount-save', targetMessage: THREAD_A[1] }));
    });
    await flush(30);
    await setTextarea(replyBox(), 'Save on unmount');
    await React.act(async () => { root.render(React.createElement('div')); });
    await flush(30);
    assert.equal(saved.length, 1, 'unmount saves dirty text');
    assert.equal(saved[0].body, 'Save on unmount');

    // Failed send must never delete the saved draft; retry still sends the pointer
    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'send-fail', targetMessage: THREAD_A[1] }));
    });
    await flush(30);
    await setTextarea(replyBox(), 'Keep if send fails');
    await click(btnByText('compose.saveDraft', qr()));
    await flush(30);
    assert.equal(saved.length, 2);

    await click(btnByText('compose.send', qr()));
    await flush(30);
    assert.equal(deleted.length, 0, 'failed send never deletes the draft');
    assert.equal(replyBox().value, 'Keep if send fails');

    failSend = false;
    await click(btnByText('compose.send', qr()));
    await flush(30);
    assert.deepEqual(sendBodies.at(-1).draft, { uid: 702, folder: 'Drafts', accountId: 'acct-1' });
    assert.equal(deleted.length, 1, 'draft deleted only after send succeeded');
  });

  test('multi-line AI instruction textarea handles Shift+Enter, IME composition, Enter, Escape and maxLength', async (t) => {
    const aiCalls = [];
    const { fn } = makeFetchMock({
      aiChat: (body) => {
        aiCalls.push(body);
        return new Response('data: {"choices":[{"delta":{"content":"Generated reply"}}]}\n\ndata: [DONE]\n\n', { status: 200 });
      },
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fn;
    t.after(async () => {
      globalThis.fetch = prevFetch;
      await React.act(async () => root.render(React.createElement('div')));
    });

    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { targetMessage: THREAD_A[1], aiEnabled: true, aiReplyEnabled: true }));
    });
    await flush(30);

    await click(btnByLabel('compose.toolbar.aiAssist', qr()));
    await click([...qr().querySelectorAll('[role="menuitem"]')].find(b => b.textContent === 'compose.toolbar.aiReply'));

    const inst = instructionBox();
    assert.ok(inst, 'AI instruction is a textarea');
    assert.equal(inst.tagName, 'TEXTAREA');
    assert.equal(inst.maxLength, MAX_INSTRUCTION_CHARS);

    let mockHeight = 26;
    Object.defineProperty(inst, 'scrollHeight', { configurable: true, get: () => mockHeight });
    mockHeight = 92;
    await setTextarea(inst, 'Line 1\nLine 2\nLine 3\nLine 4');
    assert.equal(inst.style.height, '92px', 'instruction textarea auto-expands with multiline text');
    assert.equal(inst.style.overflowY, 'hidden');

    mockHeight = 240;
    await setTextarea(inst, 'Long line\n'.repeat(14));
    assert.equal(inst.style.height, '144px', 'instruction textarea caps at maxHeight');
    assert.equal(inst.style.overflowY, 'auto', 'instruction textarea scrolls past maxHeight');

    mockHeight = 44;
    await setTextarea(inst, 'Line 1\nLine 2');
    assert.equal(inst.style.height, '44px', 'instruction textarea shrinks cleanly when shortened');
    assert.equal(inst.style.overflowY, 'hidden');

    // Shift+Enter must NOT submit
    await React.act(async () => {
      const ev = new dom.window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
      inst.dispatchEvent(ev);
      assert.equal(ev.defaultPrevented, false, 'Shift+Enter leaves newline insertion alone');
    });
    assert.equal(aiCalls.length, 0);

    // IME composition Enter must NOT submit
    await React.act(async () => {
      const ev = new dom.window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
      inst.dispatchEvent(ev);
      assert.equal(ev.defaultPrevented, false, 'IME Enter is ignored');
    });
    assert.equal(aiCalls.length, 0);

    // Plain Enter generates
    await React.act(async () => {
      inst.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flush(40);
    assert.equal(aiCalls.length, 1);
    assert.equal(aiCalls[0].purpose, 'reply');
    assert.equal(replyBox().value, 'Generated reply');

    // Sending clears and closes the AI instruction bar so the next reply starts clean
    await click(btnByText('compose.send', qr()));
    await flush(40);
    assert.equal(instructionBox(), null, 'sending closes the AI instruction bar');
    await click(btnByLabel('compose.toolbar.aiAssist', qr()));
    await click([...qr().querySelectorAll('[role="menuitem"]')].find(b => b.textContent === 'compose.toolbar.aiReply'));
    assert.equal(instructionBox().value, '', 'reopening after send starts with an empty instruction');

    // Escape closes instruction textarea
    await React.act(async () => {
      instructionBox().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    assert.equal(instructionBox(), null, 'Escape closes instruction textarea');
  });

  test('"/" in an empty reply textarea opens the AI instruction below it; non-empty or AI off inserts normally', async (t) => {
    const { fn } = makeFetchMock();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fn;
    t.after(async () => {
      globalThis.fetch = prevFetch;
      await React.act(async () => root.render(React.createElement('div')));
    });

    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'slash-on', targetMessage: THREAD_A[1], aiEnabled: true, aiReplyEnabled: true }));
    });
    await flush(30);

    // "/" on empty reply box prevents default, keeps reply box empty, opens instruction below it, and focuses it.
    let slashEv;
    await React.act(async () => {
      slashEv = new dom.window.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      replyBox().dispatchEvent(slashEv);
    });
    assert.equal(slashEv.defaultPrevented, true, '"/" is intercepted on an empty reply box');
    assert.equal(replyBox().value, '', '"/" is not inserted into the reply box');
    const inst = instructionBox();
    assert.ok(inst, 'AI instruction textarea opens');
    assert.equal(document.activeElement, inst, 'focus moves to AI instruction textarea');
    assert.equal(
      Boolean(replyBox().compareDocumentPosition(inst) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
      true,
      'AI instruction textarea renders below the reply textarea',
    );

    // Escape closes it and returns focus to the reply textarea.
    await React.act(async () => {
      inst.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    assert.equal(instructionBox(), null);
    assert.equal(document.activeElement, replyBox());

    // Non-empty reply box: "/" is NOT intercepted.
    await setTextarea(replyBox(), 'Already typing');
    let nonEmptyEv;
    await React.act(async () => {
      nonEmptyEv = new dom.window.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      replyBox().dispatchEvent(nonEmptyEv);
    });
    assert.equal(nonEmptyEv.defaultPrevented, false);
    assert.equal(instructionBox(), null);

    // An empty line of a reply already started: "/" opens the instruction, the text stays.
    await setTextarea(replyBox(), 'Hi Sam,\n\nThanks.');
    replyBox().setSelectionRange(8, 8);
    let lineEv;
    await React.act(async () => {
      lineEv = new dom.window.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      replyBox().dispatchEvent(lineEv);
    });
    assert.equal(lineEv.defaultPrevented, true, '"/" is intercepted on an empty line');
    assert.equal(replyBox().value, 'Hi Sam,\n\nThanks.');
    assert.ok(instructionBox(), 'AI instruction textarea opens');
    await React.act(async () => {
      instructionBox().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });

    // AI reply off: "/" on empty box is NOT intercepted.
    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'slash-off', targetMessage: THREAD_A[1], aiEnabled: true, aiReplyEnabled: false }));
    });
    await flush(20);
    let offEv;
    await React.act(async () => {
      offEv = new dom.window.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      replyBox().dispatchEvent(offEv);
    });
    assert.equal(offEv.defaultPrevented, false);
    assert.equal(instructionBox(), null);
  });

  test('Android input "/" clears the reply box, opens and focuses AI instruction, and Backspace on empty instruction closes it', async (t) => {
    const { fn } = makeFetchMock();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fn;
    t.after(async () => {
      globalThis.fetch = prevFetch;
      await React.act(async () => root.render(React.createElement('div')));
    });

    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { key: 'android-slash', targetMessage: THREAD_A[1], aiEnabled: true, aiReplyEnabled: true }));
    });
    await flush(30);

    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
    const typeAndroidSlash = async () => {
      await React.act(async () => {
        setter.call(replyBox(), '/');
        replyBox().dispatchEvent(new dom.window.InputEvent('input', {
          bubbles: true,
          inputType: 'insertText',
          data: '/',
        }));
      });
    };

    await typeAndroidSlash();
    assert.equal(replyBox().value, '', 'Android lone "/" is cleared from the reply box DOM');
    assert.ok(instructionBox(), 'AI instruction textarea opens');
    assert.equal(document.activeElement, instructionBox(), 'focus moves to AI instruction textarea');

    // Backspace on non-empty instruction does not close it.
    await setTextarea(instructionBox(), 'x');
    await React.act(async () => {
      instructionBox().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    });
    assert.ok(instructionBox(), 'Backspace with text leaves instruction box open');

    // Repeat, modified or composing Backspace on empty instruction does not close it.
    await setTextarea(instructionBox(), '');
    for (const opts of [{ repeat: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }]) {
      await React.act(async () => {
        instructionBox().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true, ...opts }));
      });
      assert.ok(instructionBox(), `Backspace with ${JSON.stringify(opts)} leaves instruction box open`);
    }

    // Plain Backspace on empty instruction closes it and refocuses the reply box.
    let bsEv;
    await React.act(async () => {
      bsEv = new dom.window.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
      instructionBox().dispatchEvent(bsEv);
    });
    assert.equal(bsEv.defaultPrevented, true);
    assert.equal(instructionBox(), null, 'Backspace on empty instruction closes it');
    assert.equal(document.activeElement, replyBox(), 'focus returns to the reply textarea');

    // A second Android "/" still clears and reopens cleanly.
    await typeAndroidSlash();
    assert.equal(replyBox().value, '', 'second Android "/" is also cleared');
    assert.ok(instructionBox());
    assert.equal(document.activeElement, instructionBox());

    // Even when the instruction box is already open (so setAiOpen(true) is a no-op),
    // the reply box is cleared before focus moves away and blurs it.
    let valueAtBlur = null;
    const onBlur = (ev) => { valueAtBlur = ev.target.value; };
    replyBox().addEventListener('blur', onBlur);
    try {
      replyBox().focus();
      await typeAndroidSlash();
    } finally {
      replyBox().removeEventListener('blur', onBlur);
    }
    assert.equal(valueAtBlur, '', 'reply box value is cleared before focus leaves it');
    assert.equal(replyBox().value, '');
    assert.equal(document.activeElement, instructionBox());

    // A reply already started: "/" on a new empty line opens the instruction and keeps the
    // text; "/" right after text is typed as usual.
    const typeAndroid = async (value) => {
      await React.act(async () => {
        setter.call(replyBox(), value);
        replyBox().dispatchEvent(new dom.window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: '/' }));
      });
    };
    await React.act(async () => {
      instructionBox().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await setTextarea(replyBox(), 'Hi Sam,\n');
    await typeAndroid('Hi Sam,\n/');
    assert.equal(replyBox().value, 'Hi Sam,\n', '"/" on an empty line is not inserted');
    assert.equal(replyBox().selectionStart, 8, 'caret stays on the empty line');
    assert.equal(document.activeElement, instructionBox());
    await React.act(async () => {
      instructionBox().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await setTextarea(replyBox(), 'Hi Sam,');
    await typeAndroid('Hi Sam,/');
    assert.equal(replyBox().value, 'Hi Sam,/', '"/" after text is typed');
    assert.equal(instructionBox(), null);
  });

  test('AI dropdown menu supports Improve/Shorten/Fix grammar with streaming, Undo, size guard, empty disable, outside click and Escape', async (t) => {
    const aiCalls = [];
    const { fn } = makeFetchMock({
      aiChat: (body) => {
        aiCalls.push(body);
        const sse = 'data: {"choices":[{"delta":{"content":"Improved "}}]}\n\ndata: {"choices":[{"delta":{"content":"message."}}]}\n\ndata: [DONE]\n\n';
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      },
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fn;
    t.after(async () => {
      globalThis.fetch = prevFetch;
      await React.act(async () => root.render(React.createElement('div')));
    });

    await React.act(async () => {
      root.render(React.createElement(InlineQuickReply, { targetMessage: THREAD_A[1], aiEnabled: true, aiReplyEnabled: true }));
    });
    await flush(30);

    // Menu opens with role=menu / role=menuitem; rewrite actions disabled while box is empty
    const aiBtn = btnByLabel('compose.toolbar.aiAssist', qr());
    await click(aiBtn);
    const menu = () => qr().querySelector('[role="menu"]');
    assert.ok(menu(), 'AI menu renders with role="menu"');
    const items = () => [...menu().querySelectorAll('[role="menuitem"]')];
    assert.deepEqual(items().map(i => i.textContent), [
      'compose.toolbar.aiReply',
      'compose.toolbar.aiImprove',
      'compose.toolbar.aiShorten',
      'compose.toolbar.aiFixGrammar',
    ]);
    assert.equal(items()[0].disabled, false, 'Reply with AI enabled when empty');
    assert.equal(items()[1].disabled, true, 'Improve disabled when empty');
    assert.equal(items()[2].disabled, true, 'Shorten disabled when empty');
    assert.equal(items()[3].disabled, true, 'Fix grammar disabled when empty');

    // Escape closes menu
    await React.act(async () => {
      document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.equal(menu(), null, 'Escape closes AI menu');

    // Outside click closes menu
    await click(aiBtn);
    assert.ok(menu());
    await React.act(async () => {
      document.body.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }));
    });
    assert.equal(menu(), null, 'outside click closes AI menu');

    // With text present, Improve enables, keyboard navigation works, calls purpose='compose' with rewriting sender note, streams into box, and Undo restores
    await setTextarea(replyBox(), 'rough draft text');
    await click(aiBtn);
    assert.equal(items()[1].disabled, false);
    assert.equal(document.activeElement, items()[0], 'opening menu focuses first item');
    await React.act(async () => {
      menu().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    assert.equal(document.activeElement, items()[1], 'ArrowDown moves focus to Improve');
    await click(items()[1]);
    await flush(40);

    assert.equal(aiCalls.length, 1);
    assert.equal(aiCalls[0].purpose, 'compose');
    assert.match(aiCalls[0].messages[0].content, /Improve the following email/);
    assert.match(aiCalls[0].messages[0].content, /Keep any text in square brackets/);
    assert.equal(aiCalls[0].messages[1].content, 'rough draft text');
    assert.equal(replyBox().value, 'Improved message.');

    await click(btnByText('common.undo', qr()));
    assert.equal(replyBox().value, 'rough draft text', 'Undo restores previous text');

    // Text exceeding AI_MESSAGE_MAX_CHARS is refused without calling API
    await setTextarea(replyBox(), 'a'.repeat(AI_MESSAGE_MAX_CHARS + 1));
    await click(aiBtn);
    await click(items()[2]); // Shorten
    await flush(20);
    assert.equal(aiCalls.length, 1, 'oversized text is not sent to AI');
    assert.match(qr().querySelector('[role="alert"]')?.textContent || '', /compose\.toolbar\.aiTooLong/);
  });
});
