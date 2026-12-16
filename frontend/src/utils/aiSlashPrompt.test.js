import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  isEmptyParagraphSelection,
  isSlashKeyEvent,
  shouldOpenAiOnSlashKey,
  shouldOpenAiOnSlashText,
  shouldOpenQuickReplyAiOnSlashKey,
  createAiSlashHandlers,
} from './aiSlashPrompt.js';

function makeState({ empty = true, depth = 1, parentType = 'paragraph', contentSize = 0 } = {}) {
  return {
    selection: {
      empty,
      $from: {
        depth,
        parent: {
          type: { name: parentType },
          content: { size: contentSize },
        },
      },
    },
  };
}

function makeKeyEvent(overrides = {}) {
  let prevented = false;
  return {
    key: '/',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 191,
    getModifierState: () => false,
    preventDefault() { prevented = true; },
    get defaultPrevented() { return prevented; },
    ...overrides,
  };
}

describe('isEmptyParagraphSelection', () => {
  test('is true for a collapsed caret in an empty top-level paragraph', () => {
    assert.equal(isEmptyParagraphSelection(makeState()), true);
  });

  test('is false when the paragraph has content or a range is selected', () => {
    assert.equal(isEmptyParagraphSelection(makeState({ contentSize: 5 })), false);
    assert.equal(isEmptyParagraphSelection(makeState({ contentSize: 1 })), false);
    assert.equal(isEmptyParagraphSelection(makeState({ empty: false })), false);
  });

  test('is false inside non-paragraph or nested blocks (heading, code block, list, table)', () => {
    assert.equal(isEmptyParagraphSelection(makeState({ parentType: 'heading' })), false);
    assert.equal(isEmptyParagraphSelection(makeState({ parentType: 'codeBlock' })), false);
    assert.equal(isEmptyParagraphSelection(makeState({ depth: 2 })), false);
    assert.equal(isEmptyParagraphSelection(makeState({ depth: 3 })), false);
  });
});

describe('isSlashKeyEvent', () => {
  test('accepts plain /, Shift+/ (European layouts) and AltGr+/ (ABNT2)', () => {
    assert.equal(isSlashKeyEvent(makeKeyEvent()), true);
    assert.equal(isSlashKeyEvent(makeKeyEvent({ shiftKey: true })), true);
    assert.equal(isSlashKeyEvent(makeKeyEvent({
      ctrlKey: true,
      altKey: true,
      getModifierState: mod => mod === 'AltGraph',
    })), true);
  });

  test('ignores other keys, command shortcuts and IME composition', () => {
    assert.equal(isSlashKeyEvent(makeKeyEvent({ key: 'a' })), false);
    assert.equal(isSlashKeyEvent(makeKeyEvent({ ctrlKey: true })), false);
    assert.equal(isSlashKeyEvent(makeKeyEvent({ metaKey: true })), false);
    assert.equal(isSlashKeyEvent(makeKeyEvent({ altKey: true })), false);
    assert.equal(isSlashKeyEvent(makeKeyEvent({ isComposing: true })), false);
    assert.equal(isSlashKeyEvent(makeKeyEvent({ keyCode: 229 })), false);
  });
});

describe('shouldOpenAiOnSlashKey / shouldOpenAiOnSlashText', () => {
  test('opens only when AI is enabled and the caret is in an empty paragraph', () => {
    const empty = makeState();
    const nonEmpty = makeState({ contentSize: 4 });
    const slash = makeKeyEvent();

    assert.equal(shouldOpenAiOnSlashKey({ enabled: true, state: empty, event: slash }), true);
    assert.equal(shouldOpenAiOnSlashKey({ enabled: true, state: nonEmpty, event: slash }), false);
    assert.equal(shouldOpenAiOnSlashKey({ enabled: false, state: empty, event: slash }), false);

    assert.equal(shouldOpenAiOnSlashText({ enabled: true, state: empty, from: 1, to: 1, text: '/' }), true);
    assert.equal(shouldOpenAiOnSlashText({ enabled: true, state: nonEmpty, from: 1, to: 1, text: '/' }), false);
    assert.equal(shouldOpenAiOnSlashText({ enabled: false, state: empty, from: 1, to: 1, text: '/' }), false);
    assert.equal(shouldOpenAiOnSlashText({ enabled: true, state: empty, from: 1, to: 2, text: '/' }), false);
    assert.equal(shouldOpenAiOnSlashText({ enabled: true, state: empty, from: 1, to: 1, text: '/foo' }), false);
    assert.equal(shouldOpenAiOnSlashText({ enabled: true, state: empty, from: 1, to: 1, text: '/', composing: true }), false);
  });
});

describe('shouldOpenQuickReplyAiOnSlashKey', () => {
  test('opens only when enabled and the quick-reply textarea is empty', () => {
    const slash = makeKeyEvent();
    assert.equal(shouldOpenQuickReplyAiOnSlashKey({ enabled: true, text: '', event: slash }), true);
    assert.equal(shouldOpenQuickReplyAiOnSlashKey({ enabled: true, text: 'hi', event: slash }), false);
    assert.equal(shouldOpenQuickReplyAiOnSlashKey({ enabled: true, text: ' ', event: slash }), false);
    assert.equal(shouldOpenQuickReplyAiOnSlashKey({ enabled: false, text: '', event: slash }), false);
    assert.equal(shouldOpenQuickReplyAiOnSlashKey({ enabled: true, text: '', event: makeKeyEvent({ key: 'a' }) }), false);
  });

  test('opens on any empty line of a reply already started, as the composer does', () => {
    const slash = makeKeyEvent();
    const text = 'Hi Sam,\n\nThanks.\n';
    const open = (selectionStart, selectionEnd) => shouldOpenQuickReplyAiOnSlashKey({ enabled: true, text, selectionStart, selectionEnd, event: slash });
    assert.equal(open(8), true, 'blank line between paragraphs');
    assert.equal(open(text.length), true, 'new line at the end');
    assert.equal(open(7), false, 'end of a line with text');
    assert.equal(open(9), false, 'start of a line with text');
    assert.equal(open(0, 7), false, 'a selection');
    assert.equal(shouldOpenQuickReplyAiOnSlashKey({ enabled: true, text: 'Hi Sam,\n', event: slash }), true, 'caret defaults to the end');
  });
});

describe('createAiSlashHandlers', () => {
  test('handleKeyDown prevents "/" insertion and triggers once when enabled on an empty paragraph', () => {
    let enabled = true;
    let triggered = 0;
    const handlers = createAiSlashHandlers({
      isEnabled: () => enabled,
      onTrigger: () => { triggered++; },
    });

    const emptyView = { state: makeState(), composing: false };
    const ev1 = makeKeyEvent();
    assert.equal(handlers.handleKeyDown(emptyView, ev1), true);
    assert.equal(ev1.defaultPrevented, true);
    assert.equal(triggered, 1);

    const nonEmptyView = { state: makeState({ contentSize: 3 }), composing: false };
    const ev2 = makeKeyEvent();
    assert.equal(handlers.handleKeyDown(nonEmptyView, ev2), false);
    assert.equal(ev2.defaultPrevented, false);
    assert.equal(triggered, 1);

    enabled = false;
    const ev3 = makeKeyEvent();
    assert.equal(handlers.handleKeyDown(emptyView, ev3), false);
    assert.equal(ev3.defaultPrevented, false);
    assert.equal(triggered, 1);
  });

  test('handleTextInput intercepts "/" on an empty paragraph and lets other input through', () => {
    let triggered = 0;
    const handlers = createAiSlashHandlers({
      isEnabled: () => true,
      onTrigger: () => { triggered++; },
    });

    const emptyView = { state: makeState(), composing: false };
    assert.equal(handlers.handleTextInput(emptyView, 1, 1, '/'), true);
    assert.equal(triggered, 1);

    assert.equal(handlers.handleTextInput(emptyView, 1, 1, 'x'), false);
    assert.equal(handlers.handleTextInput({ state: makeState({ contentSize: 2 }), composing: false }, 3, 3, '/'), false);
    assert.equal(handlers.handleTextInput({ state: makeState(), composing: true }, 1, 1, '/'), false);
    assert.equal(triggered, 1);
  });
});
