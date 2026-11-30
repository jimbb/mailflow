import { splitDraftSignature } from './draftSignature.js';
import {
  INERT_SELECTOR,
  QUOTE_INTRO_RE,
  looksAttributed,
  nodeText,
  cutTrailingQuoteWrappers,
  stripQuotedHistory,
} from './aiMessageText.js';
import { stripTags } from './stripTags.js';
import { draftAttachmentFields } from './openSavedDraft.js';
import { autoListsOf, openAutoRecipients } from './autoRecipients.js';
import { buildReplyMetadata, formatAddressStrings } from './composeFromMessage.js';

function firstNonEmptyLine(text) {
  for (const line of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function isMailflowQuoteDiv(node) {
  if (!node || node.tagName !== 'DIV') return false;
  const style = node.getAttribute?.('style') || '';
  if (!/border-left\s*:/i.test(style)) return false;
  const first = firstNonEmptyLine(nodeText(node, false));
  return Boolean(first && QUOTE_INTRO_RE.test(first) && looksAttributed(first));
}

function removeTrailingMailflowQuoteDivs(root) {
  if (!root) return;
  const children = [...root.childNodes];
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (child.nodeType === 3) {
      if (!child.nodeValue.replace(/\u00a0/g, ' ').trim()) continue;
      break;
    }
    if (child.nodeType !== 1) continue;
    if (isMailflowQuoteDiv(child)) {
      child.remove();
      continue;
    }
    if ([...child.children].some(isMailflowQuoteDiv)) {
      removeTrailingMailflowQuoteDivs(child);
    }
    if (nodeText(child, false).replace(/\u00a0/g, ' ').trim()) break;
  }
}

function normalizeExtractedHtmlText(raw) {
  return raw
    .replace(/\r\n?/g, '\n')
    // nodeText emits a newline on both entry and exit of every block element, doubling adjacent
    // block boundaries (<p>a</p><p>b</p> -> "\na\n\nb\n") while blank <p>&nbsp;</p> carries \u00a0.
    .replace(/\n\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n');
}

function stripPlainQuotedAndSignature(raw, { subject = '' } = {}) {
  const normalized = String(raw || '').replace(/\r\n?/g, '\n');
  let text = stripQuotedHistory(normalized, { subject });
  // MailFlow's buildQuotedReply puts a "---" separator line right above "On ... wrote:".
  if (text !== normalized) {
    text = text.replace(/\n[ \t]*---[ \t]*\s*$/, '');
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i] === '-- ' || lines[i] === '--') {
      text = lines.slice(0, i).join('\n');
      break;
    }
  }
  return text.replace(/^\n+|\s+$/g, '');
}

/**
 * Extracts the editable plain-text body from a saved reply draft, removing the
 * signature block and trailing quoted reply history while preserving line breaks
 * and links that the user typed.
 */
export function extractReplyDraftText(body, { subject = '' } = {}) {
  if (!body) return '';
  if (typeof body.html === 'string' && body.html.trim()) {
    const { body: withoutSignature } = splitDraftSignature(body.html);
    if (typeof DOMParser === 'function') {
      try {
        const doc = new DOMParser().parseFromString(withoutSignature, 'text/html');
        doc.querySelectorAll(INERT_SELECTOR).forEach(el => el.remove());
        const root = doc.body || doc.documentElement;
        removeTrailingMailflowQuoteDivs(root);
        cutTrailingQuoteWrappers(root);
        return stripPlainQuotedAndSignature(normalizeExtractedHtmlText(nodeText(root, false)), { subject });
      } catch {
        return stripPlainQuotedAndSignature(stripTags(withoutSignature), { subject });
      }
    }
    return stripPlainQuotedAndSignature(stripTags(withoutSignature), { subject });
  }
  if (typeof body.text === 'string' && body.text.trim()) {
    return stripPlainQuotedAndSignature(body.text, { subject });
  }
  return '';
}

function extractEmail(item) {
  if (!item) return '';
  if (typeof item === 'string') {
    const bracketed = item.match(/<([^<>@\s]+@[^<>@\s]+)>/);
    return (bracketed ? bracketed[1] : item).trim().toLowerCase();
  }
  const raw = item.email || item.address || '';
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function addressEmailSet(raw) {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = [list]; }
  }
  if (!Array.isArray(list)) return new Set();
  const out = new Set();
  for (const item of list) {
    const email = extractEmail(item);
    if (email) out.add(email);
  }
  return out;
}

function sameEmailSet(a, b) {
  if (a.size !== b.size) return false;
  for (const email of a) if (!b.has(email)) return false;
  return true;
}

function hasDraftAttachments(draft, body) {
  if (!draft) return true;
  if (draft.has_attachments) return true;
  if (Array.isArray(draft.attachments) && draft.attachments.length > 0) return true;
  if (Array.isArray(body?.attachments) && body.attachments.length > 0) return true;
  const fields = draftAttachmentFields(draft, body, { complete: draft.attachments_complete !== false });
  return Boolean(
    fields.externalAttachments.length
    || fields.forwardedAttachments.length
    || fields.unresolvedExternalAttachments,
  );
}

/**
 * Returns the replyAll boolean (`false` or `true`) if the quick reply can faithfully represent
 * this server reply draft without losing attachments or recipient edits; otherwise returns `null`.
 */
export function matchQuickReplyDraftMode(draft, body, {
  targetMessage,
  accounts = [],
  folders = {},
  currentReplyAll = false,
} = {}) {
  if (!draft || !targetMessage || hasDraftAttachments(draft, body)) return null;
  if (draft.account_id && targetMessage.account_id && draft.account_id !== targetMessage.account_id) return null;
  const draftTo = addressEmailSet(draft.to_addresses);
  const draftCc = addressEmailSet(draft.cc_addresses);
  const draftBcc = addressEmailSet(draft.bcc_addresses);
  for (const candidate of [Boolean(currentReplyAll), !currentReplyAll]) {
    const meta = buildReplyMetadata(targetMessage, { accounts, folders, replyAll: candidate });
    const to = formatAddressStrings(meta.to);
    const rawCc = formatAddressStrings(meta.cc);
    const auto = openAutoRecipients({ to, cc: rawCc, bcc: [] }, autoListsOf(meta.myAccount));
    if (sameEmailSet(draftTo, addressEmailSet(to))
      && sameEmailSet(draftCc, addressEmailSet(auto.cc))
      && sameEmailSet(draftBcc, addressEmailSet(auto.bcc))) {
      return candidate;
    }
  }
  return null;
}
