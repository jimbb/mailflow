// Safe file downloads across desktop browsers, mobile browsers, and iOS home-screen PWAs.
//
// In an iOS standalone PWA (navigator.standalone === true), clicking an <a href="blob:..." download>
// or a Content-Disposition: attachment link navigates the top-level WebView to the file instead of
// using Safari's download shelf. Closing that document view (X) then reloads start_url ("/"),
// tearing down the SPA and dropping the open email and search state. Sharing the file through
// navigator.share({ files }) presents the native iOS sheet (Save to Files, AirDrop, Open in...,
// messaging apps) on top of the app without ever leaving the page.

export function isStandaloneIosPwa(nav = globalThis.navigator) {
  return Boolean(nav?.standalone);
}

// Parse the filename from a Content-Disposition header (RFC 5987 filename* preferred over filename).
export function filenameFromDisposition(header, fallback = 'attachment') {
  if (typeof header !== 'string' || !header) return fallback;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (star) {
    try {
      const decoded = decodeURIComponent(star[1].trim().replace(/^"(.*)"$/, '$1'));
      const clean = decoded.replace(/[/\\]/g, '').trim();
      if (clean) return clean;
    } catch { /* fall through to plain filename */ }
  }
  const quoted = /filename\s*=\s*"([^"\r\n]+)"/i.exec(header);
  if (quoted) {
    const clean = quoted[1].replace(/[/\\]/g, '').trim();
    if (clean) return clean;
  }
  const bare = /filename\s*=\s*([^;\r\n]+)/i.exec(header);
  if (bare) {
    const clean = bare[1].trim().replace(/[/\\]/g, '');
    if (clean) return clean;
  }
  return fallback;
}

export function toFile(blob, filename, fallbackType = 'application/octet-stream') {
  if (!blob || typeof File !== 'function') return null;
  const name = filename || 'attachment';
  const type = blob.type || fallbackType || 'application/octet-stream';
  if (blob instanceof File && blob.name === name && blob.type === type) return blob;
  return new File([blob], name, { type });
}

export function canShareFile(file, nav = globalThis.navigator) {
  if (!file || typeof nav?.share !== 'function' || typeof nav?.canShare !== 'function') return false;
  try {
    return Boolean(nav.canShare({ files: [file] }));
  } catch {
    return false;
  }
}

export function triggerBlobDownload(blob, filename, {
  doc = globalThis.document,
  urlApi = globalThis.URL,
  revokeDelayMs = 10_000,
} = {}) {
  if (!blob || !doc?.body || typeof urlApi?.createObjectURL !== 'function') return false;
  const url = urlApi.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename || '';
  doc.body.appendChild(a);
  a.click();
  a.remove();
  if (typeof urlApi.revokeObjectURL === 'function') {
    if (revokeDelayMs > 0) setTimeout(() => urlApi.revokeObjectURL(url), revokeDelayMs);
    else urlApi.revokeObjectURL(url);
  }
  return true;
}

// Deliver a fetched Blob to the user.
//
// On non-iOS-standalone browsers, triggers a standard <a download> immediately (synchronously
// before returning its resolved promise). On iOS standalone PWAs, prefers navigator.share({ files })
// so the WebView stays on the open email; if a slow fetch outlasted WebKit's transient user gesture
// and deferOnGestureExpired is true, returns { outcome: 'needs-gesture', file } so the caller can
// invoke sharePreparedFile(file) synchronously on the next tap instead of navigating away.
export async function deliverFile(blob, filename, {
  fallbackType = 'application/octet-stream',
  nav = globalThis.navigator,
  doc = globalThis.document,
  urlApi = globalThis.URL,
  revokeDelayMs = 10_000,
  deferOnGestureExpired = false,
} = {}) {
  if (isStandaloneIosPwa(nav)) {
    const file = toFile(blob, filename, fallbackType);
    if (canShareFile(file, nav)) {
      try {
        await nav.share({ files: [file] });
        return { outcome: 'shared' };
      } catch (err) {
        if (err?.name === 'AbortError') return { outcome: 'cancelled' };
        if (err?.name === 'NotAllowedError' && deferOnGestureExpired) {
          return { outcome: 'needs-gesture', file };
        }
        // Any other failure falls through to the standard blob download below.
      }
    }
  }
  const ok = triggerBlobDownload(blob, filename, { doc, urlApi, revokeDelayMs });
  return { outcome: ok ? 'downloaded' : 'failed' };
}

// Share a File that was already fetched (called synchronously inside a tap handler after
// deliverFile returned 'needs-gesture'). Falls back to blob download if sharing is refused.
export async function sharePreparedFile(file, {
  nav = globalThis.navigator,
  doc = globalThis.document,
  urlApi = globalThis.URL,
  revokeDelayMs = 10_000,
} = {}) {
  if (!file) return { outcome: 'failed' };
  if (canShareFile(file, nav)) {
    try {
      await nav.share({ files: [file] });
      return { outcome: 'shared' };
    } catch (err) {
      if (err?.name === 'AbortError') return { outcome: 'cancelled' };
    }
  }
  const ok = triggerBlobDownload(file, file.name, { doc, urlApi, revokeDelayMs });
  return { outcome: ok ? 'downloaded' : 'failed' };
}
