// Auto-sizes a multi-row <textarea> to its content between minHeight and maxHeight.
// Accounts for vertical borders when box-sizing is border-box (scrollHeight excludes borders),
// keeps vertical overflow hidden until the cap is reached so scrollbars do not flash during
// growth, and preserves scrollTop while editing past maxHeight.
export function resizeAutoTextarea(el, { minHeight = 0, maxHeight = Infinity } = {}) {
  if (!el || !el.style) return;
  const prevScrollTop = el.scrollTop || 0;
  el.style.height = 'auto';
  el.style.overflowY = 'hidden';
  const scrollHeight = el.scrollHeight;
  if (scrollHeight > 0) {
    const cs = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
    const borderBox = !cs || cs.boxSizing === 'border-box';
    const borderY = borderBox
      ? Math.max(0, (el.offsetHeight || 0) - (el.clientHeight || 0))
      : 0;
    const needed = Math.ceil(scrollHeight + borderY);
    const clamped = Math.min(Math.max(needed, minHeight), maxHeight);
    el.style.height = `${clamped}px`;
    const overflows = needed > maxHeight;
    el.style.overflowY = overflows ? 'auto' : 'hidden';
    if (overflows && prevScrollTop > 0) {
      el.scrollTop = prevScrollTop;
    }
  } else {
    el.style.overflowY = 'auto';
  }
}

// Re-runs resizeAutoTextarea only when the textarea's rendered width changes (e.g. resizing the
// compose window or rotating a mobile viewport), ignoring height-only notifications so the
// observer never feeds back on its own height adjustments.
export function observeTextareaResize(el, bounds) {
  if (!el) return undefined;
  const Observer = el.ownerDocument?.defaultView?.ResizeObserver
    || (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);
  if (!Observer) return undefined;
  let lastWidth = el.clientWidth;
  const observer = new Observer(() => {
    const width = el.clientWidth;
    if (width === lastWidth) return;
    lastWidth = width;
    resizeAutoTextarea(el, bounds);
  });
  observer.observe(el);
  return () => observer.disconnect();
}
