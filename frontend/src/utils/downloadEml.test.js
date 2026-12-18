import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { downloadEml, emlDownloadUrl } from './downloadEml.js';

function fakeDocument() {
  const events = [];
  const body = {
    appendChild(el) { events.push(['append', el]); el.parent = body; },
  };
  return {
    events,
    body,
    createElement(tag) {
      const el = {
        tag,
        href: '',
        download: undefined,
        click() { events.push(['click', el.href, el.download]); },
        remove() { events.push(['remove', el]); },
      };
      return el;
    },
  };
}

describe('emlDownloadUrl', () => {
  it('points at the raw.eml route of the message', () => {
    assert.equal(emlDownloadUrl('0f1e2d3c-aaaa-bbbb-cccc-1234567890ab'),
      '/api/mail/messages/0f1e2d3c-aaaa-bbbb-cccc-1234567890ab/raw.eml');
  });

  it('encodes the id so it cannot break out of the path', () => {
    assert.equal(emlDownloadUrl('a/../b?x'), '/api/mail/messages/a%2F..%2Fb%3Fx/raw.eml');
  });
});

describe('downloadEml', () => {
  it('clicks a same-origin download link and removes it again', () => {
    const doc = fakeDocument();
    assert.equal(downloadEml('msg-1', doc), true);
    const kinds = doc.events.map(e => e[0]);
    assert.deepEqual(kinds, ['append', 'click', 'remove']);
    const click = doc.events.find(e => e[0] === 'click');
    assert.equal(click[1], '/api/mail/messages/msg-1/raw.eml');
    assert.equal(click[2], '');
  });

  it('does nothing without a message id', () => {
    const doc = fakeDocument();
    assert.equal(downloadEml(undefined, doc), false);
    assert.equal(downloadEml('', doc), false);
    assert.deepEqual(doc.events, []);
  });

  it('does nothing without a document (non-browser context)', () => {
    assert.equal(downloadEml('msg-1', null), false);
  });

  it('fetches and shares via Web Share in an iOS standalone PWA', async () => {
    const doc = fakeDocument();
    const shared = [];
    const fetched = [];
    const nav = {
      standalone: true,
      canShare: () => true,
      share: async (payload) => { shared.push(payload); },
    };
    const fetchImpl = async (url) => {
      fetched.push(url);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'attachment; filename="weekly-report.eml"' },
        blob: async () => new Blob(['From: sender@example.invalid\r\n'], { type: 'message/rfc822' }),
      };
    };
    assert.equal(downloadEml('msg-1', doc, { nav, fetchImpl }), true);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(fetched, ['/api/mail/messages/msg-1/raw.eml']);
    assert.equal(shared.length, 1);
    assert.equal(shared[0].files[0].name, 'weekly-report.eml');
    assert.deepEqual(doc.events, [], 'must not navigate an anchor in standalone PWA');
  });
});
