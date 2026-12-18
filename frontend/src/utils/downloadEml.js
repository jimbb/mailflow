// Download a message's raw RFC 822 source as an .eml file (#381). A same-origin anchor click carries
// the session cookie; the route sets the Content-Disposition filename. Shared by the message pane
// (desktop toolbar and mobile More menu) and the message-list context menu.
// In an iOS standalone PWA, navigating an anchor directly replaces the app with a document view
// whose Close button reloads "/", so fetch and share through deliverFile instead.

import { deliverFile, filenameFromDisposition, isStandaloneIosPwa } from './fileDownload.js';

export function emlDownloadUrl(messageId) {
  return `/api/mail/messages/${encodeURIComponent(messageId)}/raw.eml`;
}

// Returns false when there is nothing to download (no id) or no document to click in.
export function downloadEml(messageId, doc = globalThis.document, {
  nav = globalThis.navigator,
  fetchImpl = globalThis.fetch,
  urlApi = globalThis.URL,
} = {}) {
  if (!messageId || !doc?.body) return false;
  const url = emlDownloadUrl(messageId);
  if (isStandaloneIosPwa(nav) && typeof fetchImpl === 'function') {
    void (async () => {
      try {
        const res = await fetchImpl(url, { credentials: 'include' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const filename = filenameFromDisposition(res.headers?.get?.('content-disposition'), 'message.eml');
        await deliverFile(blob, filename, { fallbackType: 'message/rfc822', nav, doc, urlApi });
      } catch (err) {
        console.error('EML download error:', err);
      }
    })();
    return true;
  }
  const a = doc.createElement('a');
  a.href = url;
  a.download = '';
  doc.body.appendChild(a);
  a.click();
  a.remove();
  return true;
}
