import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { resizeAutoTextarea, observeTextareaResize } from './textareaResize.js';

function makeFakeTextarea({
  scrollHeight = 0,
  clientWidth = 300,
  scrollTop = 0,
  boxSizing = 'border-box',
  borderY = 2,
  ResizeObserverClass = null,
} = {}) {
  let currentScrollHeight = scrollHeight;
  let currentClientWidth = clientWidth;
  const el = {
    style: {},
    scrollTop,
    get scrollHeight() { return currentScrollHeight; },
    set scrollHeight(v) { currentScrollHeight = v; },
    get clientHeight() { return currentScrollHeight; },
    get offsetHeight() { return currentScrollHeight > 0 ? currentScrollHeight + borderY : 0; },
    get clientWidth() { return currentClientWidth; },
    set clientWidth(v) { currentClientWidth = v; },
    ownerDocument: {
      defaultView: {
        getComputedStyle: () => ({ boxSizing }),
        ...(ResizeObserverClass ? { ResizeObserver: ResizeObserverClass } : {}),
      },
    },
  };
  return el;
}

describe('resizeAutoTextarea', () => {
  test('clamps short content to minHeight, expands with border-box borders, caps at maxHeight with scroll, and shrinks back', () => {
    const el = makeFakeTextarea({ scrollHeight: 20, borderY: 2 });

    // Short single-line text clamps to minHeight without a scrollbar.
    resizeAutoTextarea(el, { minHeight: 30, maxHeight: 144 });
    assert.equal(el.style.height, '30px');
    assert.equal(el.style.overflowY, 'hidden');

    // Multi-line content grows to scrollHeight + vertical border thickness (2px).
    el.scrollHeight = 82;
    resizeAutoTextarea(el, { minHeight: 30, maxHeight: 144 });
    assert.equal(el.style.height, '84px');
    assert.equal(el.style.overflowY, 'hidden');

    // Long content past maxHeight caps at maxHeight and enables vertical scrolling.
    el.scrollHeight = 240;
    el.scrollTop = 75;
    resizeAutoTextarea(el, { minHeight: 30, maxHeight: 144 });
    assert.equal(el.style.height, '144px');
    assert.equal(el.style.overflowY, 'auto');
    assert.equal(el.scrollTop, 75, 'preserves scroll position while editing past maxHeight');

    // Clearing or shortening shrinks cleanly back down to minHeight.
    el.scrollHeight = 24;
    resizeAutoTextarea(el, { minHeight: 30, maxHeight: 144 });
    assert.equal(el.style.height, '30px');
    assert.equal(el.style.overflowY, 'hidden');
  });

  test('does not add border thickness when box-sizing is content-box', () => {
    const el = makeFakeTextarea({ scrollHeight: 60, boxSizing: 'content-box', borderY: 4 });
    resizeAutoTextarea(el, { minHeight: 30, maxHeight: 144 });
    assert.equal(el.style.height, '60px');
    assert.equal(el.style.overflowY, 'hidden');
  });

  test('falls back to auto height and overflow when layout scrollHeight is 0', () => {
    const el = makeFakeTextarea({ scrollHeight: 0 });
    el.style.height = '120px';
    resizeAutoTextarea(el, { minHeight: 30, maxHeight: 144 });
    assert.equal(el.style.height, 'auto');
    assert.equal(el.style.overflowY, 'auto');
  });

  test('ignores null elements safely', () => {
    assert.doesNotThrow(() => resizeAutoTextarea(null, { minHeight: 30, maxHeight: 144 }));
  });
});

describe('observeTextareaResize', () => {
  test('re-measures only when width changes and disconnects cleanly', () => {
    let trigger;
    let disconnected = false;
    class FakeObserver {
      constructor(cb) { trigger = cb; }
      observe() {}
      disconnect() { disconnected = true; }
    }
    const el = makeFakeTextarea({ scrollHeight: 48, clientWidth: 400, borderY: 2, ResizeObserverClass: FakeObserver });
    const cleanup = observeTextareaResize(el, { minHeight: 30, maxHeight: 144 });

    // Height-only notification (width unchanged) does not touch styles.
    el.style.height = '50px';
    el.scrollHeight = 90;
    trigger();
    assert.equal(el.style.height, '50px');

    // Width change (e.g. resizing the modal) re-measures immediately.
    el.clientWidth = 260;
    trigger();
    assert.equal(el.style.height, '92px');

    cleanup();
    assert.equal(disconnected, true);
  });
});
