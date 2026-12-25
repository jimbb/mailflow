// Use the native share sheet in an iOS PWA so closing the download keeps the open message.
// saveUrl handles browser downloads and the Android app's download bridge (#857).
import { deliverFile, filenameFromDisposition, isStandaloneIosPwa } from './fileDownload.js';
import { saveUrl } from './saveFile.js';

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
  saveUrl(url, { fallbackName: 'message.eml', doc });
  return true;
}
