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
