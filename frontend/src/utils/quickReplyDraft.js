import { splitDraftSignature } from './draftSignature.js';
import { stripQuotedHistory } from './aiMessageText.js';
import { stripTags } from './stripTags.js';

const INERT_SELECTOR = 'script, style, head, title, noscript, template';
const QUOTE_WRAPPER_SELECTOR = 'blockquote[type=cite], [class*="gmail_quote"], [class*="gmail_attr"], [class*="yahoo_quoted"]';
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'caption', 'center', 'dd', 'div', 'dl', 'dt', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
  'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'tbody', 'td', 'tfoot', 'th',
  'thead', 'tr', 'ul',
]);
const QUOTE_ATTRIBUTION_RE = /^\s{0,8}.{1,220}(?:wrote|schrieb|schreef|a écrit|ha scritto|escribió|escreveu|kirjoitti|napisał(?:a)?|написал(?:а)?|写道|작성)\s*[:：]\s*$/i;
const looksAttributed = line => /\d/.test(line) || /<[^<>]+@[^<>]+>/.test(line);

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
  const first = firstNonEmptyLine(extractNodeText(node));
  return Boolean(first && QUOTE_ATTRIBUTION_RE.test(first) && looksAttributed(first));
}

function isQuoteWrapper(node) {
  return Boolean(node?.matches?.(QUOTE_WRAPPER_SELECTOR) || isMailflowQuoteDiv(node));
}

function removeTrailingQuoteWrappers(root) {
  if (!root) return;
  const children = [...root.childNodes];
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (child.nodeType === 3) {
      if (!child.nodeValue.replace(/\u00a0/g, ' ').trim()) continue;
      break;
    }
    if (child.nodeType !== 1) continue;
    if (isQuoteWrapper(child)) {
      child.remove();
      continue;
    }
    // Descend into a single trailing container wrapper if it holds trailing quote wrappers.
    if (child.querySelector?.(QUOTE_WRAPPER_SELECTOR) || [...child.children].some(isMailflowQuoteDiv)) {
      removeTrailingQuoteWrappers(child);
    }
    if (extractNodeText(child).replace(/\u00a0/g, ' ').trim()) break;
  }
}

function extractNodeText(root) {
  const lines = [];
  let current = '';

  const flushLine = () => {
    lines.push(current);
    current = '';
  };

  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        current += child.nodeValue.replace(/\u00a0/g, ' ');
      } else if (child.nodeType === 1) {
        const tag = child.tagName.toLowerCase();
        if (tag === 'br') {
          flushLine();
          continue;
        }
        const isBlock = BLOCK_TAGS.has(tag);
        if (isBlock) {
          if (current !== '') flushLine();
          const beforeLen = lines.length;
          walk(child);
          // Preserve intentionally blank paragraphs such as <p>&nbsp;</p> emitted by textToHtml.
          if (current !== '') {
            flushLine();
          } else if (lines.length === beforeLen && (tag === 'p' || tag === 'div')) {
            lines.push('');
          }
        } else {
          walk(child);
        }
      }
    }
  };

  walk(root);
  if (current !== '') flushLine();
  return lines.map(line => line.replace(/[ \t]+$/g, '')).join('\n');
}

function stripTrailingPlainSignature(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i] === '-- ' || lines[i] === '--') {
      return lines.slice(0, i).join('\n');
    }
  }
  return text;
}

function stripPlainQuotedAndSignature(raw, { subject = '' } = {}) {
  const normalized = String(raw || '').replace(/\r\n?/g, '\n');
  let text = stripQuotedHistory(normalized, { subject });
  // MailFlow's buildQuotedReply puts a "---" separator line right above "On ... wrote:".
  if (text !== normalized) {
    text = text.replace(/\n[ \t]*---[ \t]*\s*$/, '');
  }
  text = stripTrailingPlainSignature(text);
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
        removeTrailingQuoteWrappers(root);
        return stripPlainQuotedAndSignature(extractNodeText(root), { subject });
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
