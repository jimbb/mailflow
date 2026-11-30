import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { extractReplyDraftText, matchQuickReplyDraftMode } from './quickReplyDraft.js';

let prevDOMParser;
before(() => {
  prevDOMParser = globalThis.DOMParser;
  const dom = new JSDOM('');
  globalThis.DOMParser = dom.window.DOMParser;
});
after(() => {
  globalThis.DOMParser = prevDOMParser;
});

describe('extractReplyDraftText', () => {
  test('removes MailFlow signature and quoted HTML while keeping newlines and URLs', () => {
    const html = [
      '<p style="margin:0">Sounds good, let us meet Friday.</p>',
      '<p style="margin:0">&nbsp;</p>',
      '<p style="margin:0">Notes: https://example.com/agenda</p>',
      '<div data-mailflow-signature="1" style="margin-top:16px;color:#555;font-size:13px"><p>Best,<br>Jimmy</p></div>',
      '<div style="border-left:3px solid var(--border,#ccc);padding-left:12px;margin-top:12px;color:var(--text-secondary,#666)">',
      '<p style="margin:0 0 6px;font-size:12px">On 1/1/2026, Dave &lt;dave@example.com&gt; wrote:</p>',
      '<p>Can we meet next week?</p>',
      '</div>',
    ].join('');

    assert.equal(
      extractReplyDraftText({ html }, { subject: 'Re: Planning' }),
      'Sounds good, let us meet Friday.\n\nNotes: https://example.com/agenda',
    );
  });

  test('strips plain-text signature and MailFlow --- quote block', () => {
    const text = [
      'Line one',
      'Line two',
      '',
      '-- ',
      'Best,',
      'Jimmy',
      '',
      '---',
      'On 1/1/2026, Dave <dave@example.com> wrote:',
      '> Original question',
    ].join('\n');

    assert.equal(
      extractReplyDraftText({ text }, { subject: 'Re: Planning' }),
      'Line one\nLine two',
    );
  });

  test('strips HTML quote wrappers from external clients such as Gmail', () => {
    const html = '<div>Thanks for sending this.</div><div class="gmail_quote"><div class="gmail_attr">On Mon, Jan 1, 2026 Ana &lt;ana@x.test&gt; wrote:</div><blockquote>Previous body</blockquote></div>';
    assert.equal(extractReplyDraftText({ html }, { subject: 'Re: Hi' }), 'Thanks for sending this.');
  });

  test('returns empty string when draft only contains signature and quoted history', () => {
    const html = '<div data-mailflow-signature="1"><p>Sig</p></div><div style="border-left:3px solid #ccc"><p>On 1/1/2026, Dave &lt;dave@x.test&gt; wrote:</p><p>Hi</p></div>';
    assert.equal(extractReplyDraftText({ html }, { subject: 'Re: Hi' }), '');
  });

  test('preserves single line breaks between consecutive paragraphs', () => {
    const html = '<p style="margin:0">Line one</p><p style="margin:0">Line two</p>';
    assert.equal(extractReplyDraftText({ html }, { subject: 'Re: Hi' }), 'Line one\nLine two');
  });
});

describe('matchQuickReplyDraftMode', () => {
  const accounts = [{ id: 'acct-1', email_address: 'me@example.com' }];
  const folders = { 'acct-1': [{ path: 'INBOX' }] };
  const targetMessage = {
    id: 'm2',
    account_id: 'acct-1',
    folder: 'INBOX',
    from_email: 'dave@partner.example',
    from_name: 'Dave',
    to_addresses: [{ email: 'me@example.com' }],
    cc_addresses: [{ email: 'bob@partner.example' }],
    subject: 'Re: Plan',
    message_id: '<m2@x>',
  };

  test('matches current mode or switches between reply and reply-all case-insensitively', () => {
    const replyDraft = {
      account_id: 'acct-1',
      has_attachments: false,
      to_addresses: [{ email: 'DAVE@partner.example' }],
      cc_addresses: [],
      bcc_addresses: [],
    };
    assert.equal(
      matchQuickReplyDraftMode(replyDraft, { attachments: [] }, { targetMessage, accounts, folders, currentReplyAll: false }),
      false,
    );

    const replyAllDraft = {
      ...replyDraft,
      cc_addresses: [{ email: 'BOB@partner.example' }],
    };
    assert.equal(
      matchQuickReplyDraftMode(replyAllDraft, { attachments: [] }, { targetMessage, accounts, folders, currentReplyAll: false }),
      true,
    );
  });

  test('rejects drafts with attachments or modified recipients', () => {
    const base = {
      account_id: 'acct-1',
      has_attachments: false,
      to_addresses: [{ email: 'dave@partner.example' }],
      cc_addresses: [],
      bcc_addresses: [],
    };
    assert.equal(
      matchQuickReplyDraftMode({ ...base, has_attachments: true }, { attachments: [] }, { targetMessage, accounts, folders }),
      null,
    );
    assert.equal(
      matchQuickReplyDraftMode(base, { attachments: [{ part: '2', filename: 'a.pdf' }] }, { targetMessage, accounts, folders }),
      null,
    );
    assert.equal(
      matchQuickReplyDraftMode({ ...base, cc_addresses: [{ email: 'extra@partner.example' }] }, { attachments: [] }, { targetMessage, accounts, folders }),
      null,
    );
    assert.equal(
      matchQuickReplyDraftMode({ ...base, bcc_addresses: [{ email: 'secret@partner.example' }] }, { attachments: [] }, { targetMessage, accounts, folders }),
      null,
    );
  });
});
