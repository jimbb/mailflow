// Render test for AttachmentStrip and AttachmentViewer in an iOS standalone PWA:
// tapping a downloadable attachment, "Download all", or the viewer's Download button shares the
// file via Web Share instead of clicking an <a download> that navigates the PWA WebView away.

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/src/store/index.js')) {
      return { format: 'module', shortCircuit: true, source: 'export const useStore = select => select({ addNotification() {} });' };
    }
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en", changeLanguage: () => {} } });',
        'export const initReactI18next = { type: "3rdParty", init: () => {} };',
        'export default { useTranslation, initReactI18next };',
      ].join('\n') };
    }
    if (url.endsWith('.json')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(new URL(url), 'utf8')}` };
    }
    if (url.endsWith('.jsx')) {
      const out = transform(readFileSync(new URL(url), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url });
      return { format: 'module', shortCircuit: true, source: out.code };
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid/', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  CustomEvent: dom.window.CustomEvent,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  Node: dom.window.Node,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const AttachmentStrip = (await import('./AttachmentStrip.jsx')).default;

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalFetch = globalThis.fetch;
const originalAnchorClick = dom.window.HTMLAnchorElement.prototype.click;

let root;
let sharedCalls;
let anchorClicks;
let fetchedUrls;
let shareBehavior;

const settle = () => React.act(async () => {
  for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0));
});

beforeEach(() => {
  sharedCalls = [];
  anchorClicks = [];
  fetchedUrls = [];
  shareBehavior = async (payload) => { sharedCalls.push(payload); };

  const fakeNav = {
    standalone: true,
    canShare: ({ files }) => Array.isArray(files) && files.length === 1,
    share: (payload) => shareBehavior(payload),
  };
  Object.defineProperty(globalThis, 'navigator', { value: fakeNav, configurable: true });
  Object.defineProperty(dom.window, 'navigator', { value: fakeNav, configurable: true });

  dom.window.HTMLAnchorElement.prototype.click = function () {
    anchorClicks.push({ href: this.getAttribute('href'), download: this.getAttribute('download') });
  };

  globalThis.fetch = async (url) => {
    const u = String(url);
    fetchedUrls.push(u);
    if (u.endsWith('/attachments.zip')) {
      return {
        ok: true, status: 200,
        headers: { get: () => 'attachment; filename="bundle-attachments.zip"' },
        blob: async () => new Blob(['PK\x03\x04'], { type: 'application/zip' }),
      };
    }
    if (u.endsWith('/attachments/9')) {
      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
      return {
        ok: true, status: 200,
        headers: { get: () => 'attachment; filename="photo.jpg"' },
        arrayBuffer: async () => jpeg.slice().buffer,
        blob: async () => new Blob([jpeg], { type: 'image/jpeg' }),
      };
    }
    return {
      ok: true, status: 200,
      headers: { get: () => 'attachment; filename="report.csv"' },
      blob: async () => new Blob(['col1,col2\n1,2\n'], { type: 'text/csv' }),
    };
  };

  root = createRoot(document.getElementById('root'));
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  globalThis.fetch = originalFetch;
  dom.window.HTMLAnchorElement.prototype.click = originalAnchorClick;
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
});

describe('AttachmentStrip in iOS standalone PWA', () => {
  test('tapping a CSV attachment shares via navigator.share without clicking a blob anchor', async () => {
    await React.act(async () => {
      root.render(React.createElement(AttachmentStrip, {
        messageId: 'msg-1',
        attachments: [{ filename: 'weekly-labels.csv', type: 'text/csv', part: '2', size: 686 }],
      }));
    });
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('weekly-labels.csv'));
    await React.act(async () => {
      btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await settle();

    assert.deepEqual(fetchedUrls, ['/api/mail/messages/msg-1/attachments/2']);
    assert.equal(sharedCalls.length, 1);
    assert.equal(sharedCalls[0].files[0].name, 'weekly-labels.csv');
    assert.equal(sharedCalls[0].files[0].type, 'text/csv');
    assert.deepEqual(anchorClicks, [], 'must not navigate via anchor click');
  });

  test('offers a synchronous Tap to save retry when a slow fetch expires user activation', async () => {
    let attempt = 0;
    shareBehavior = async (payload) => {
      attempt += 1;
      if (attempt === 1) throw Object.assign(new Error('gesture expired'), { name: 'NotAllowedError' });
      sharedCalls.push(payload);
    };

    await React.act(async () => {
      root.render(React.createElement(AttachmentStrip, {
        messageId: 'msg-2',
        attachments: [{ filename: 'export.csv', type: 'text/csv', part: '2', size: 1200 }],
      }));
    });
    const btn = () => [...document.querySelectorAll('button')].find(b => b.textContent.includes('export.csv'));

    await React.act(async () => {
      btn().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await settle();

    assert.match(btn().textContent, /message\.tapToSave/);
    assert.deepEqual(anchorClicks, [], 'must not fall back to navigating away');
    assert.equal(fetchedUrls.length, 1);

    await React.act(async () => {
      btn().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await settle();

    assert.equal(fetchedUrls.length, 1, 'second tap reuses the already-fetched file synchronously');
    assert.equal(sharedCalls.length, 1);
    assert.equal(sharedCalls[0].files[0].name, 'export.csv');
    assert.doesNotMatch(btn().textContent, /message\.tapToSave/);
    assert.deepEqual(anchorClicks, []);
  });

  test('Download all fetches and shares the ZIP instead of navigating the PWA', async () => {
    await React.act(async () => {
      root.render(React.createElement(AttachmentStrip, {
        messageId: 'msg-3',
        attachments: [
          { filename: 'part-a.csv', type: 'text/csv', part: '2', size: 100 },
          { filename: 'part-b.csv', type: 'text/csv', part: '3', size: 200 },
        ],
      }));
    });
    const link = [...document.querySelectorAll('a')].find(a => a.textContent.includes('message.downloadAll'));
    await React.act(async () => {
      link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await settle();

    assert.deepEqual(fetchedUrls, ['/api/mail/messages/msg-3/attachments.zip']);
    assert.equal(sharedCalls.length, 1);
    assert.equal(sharedCalls[0].files[0].name, 'bundle-attachments.zip');
    assert.deepEqual(anchorClicks, []);
  });

  test('AttachmentViewer Download button shares via Web Share without leaving the PWA', async () => {
    await React.act(async () => {
      root.render(React.createElement(AttachmentStrip, {
        messageId: 'msg-4',
        attachments: [{ filename: 'photo.jpg', type: 'image/jpeg', part: '9', size: 16 }],
      }));
    });
    const chip = [...document.querySelectorAll('button')].find(b => b.textContent.includes('photo.jpg'));
    await React.act(async () => {
      chip.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await settle();

    const dlBtn = document.querySelector('button[aria-label="message.preview.download"]');
    assert.ok(dlBtn, 'viewer Download button is rendered');
    await React.act(async () => {
      dlBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await settle();

    assert.equal(sharedCalls.length, 1);
    assert.equal(sharedCalls[0].files[0].name, 'photo.jpg');
    assert.equal(sharedCalls[0].files[0].type, 'image/jpeg');
    assert.deepEqual(anchorClicks, []);
  });
});
