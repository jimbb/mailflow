// "/" shortcut for opening the composer's AI prompt, Gmail "Help me write" style.
// Triggers only when compose AI is enabled and the caret sits in an empty top-level paragraph
// (or an empty line of the quick-reply textarea), so "/" anywhere else still types normally.

export function isEmptyParagraphSelection(state) {
  const selection = state?.selection;
  if (!selection?.empty) return false;
  const { $from } = selection;
  if (!$from?.parent) return false;
  return $from.depth === 1
    && $from.parent.type?.name === 'paragraph'
    && $from.parent.content.size === 0;
}

export function isSlashKeyEvent(event) {
  if (!event || event.key !== '/') return false;
  if (event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  // Layouts such as German (Shift+7) and Brazilian ABNT2 (AltGr+Q) produce "/" with Shift or
  // AltGraph; only true command modifiers (Ctrl/Cmd/Alt without AltGraph) are excluded.
  const altGraph = typeof event.getModifierState === 'function' && event.getModifierState('AltGraph');
  if ((event.ctrlKey || event.metaKey || event.altKey) && !altGraph) return false;
  return true;
}

export function shouldOpenAiOnSlashKey({ enabled, state, event }) {
  return Boolean(enabled) && isSlashKeyEvent(event) && isEmptyParagraphSelection(state);
}

export function shouldOpenAiOnSlashText({ enabled, state, from, to, text, composing = false }) {
  return Boolean(enabled) && !composing && text === '/' && from === to && isEmptyParagraphSelection(state);
}

// The caret, with nothing selected, sits on an empty line of a plain-text value.
export function isEmptyLineAt(text, start, end = start) {
  return start === end
    && (start === 0 || text[start - 1] === '\n')
    && (start === text.length || text[start] === '\n');
}

export function shouldOpenQuickReplyAiOnSlashKey({ enabled, text, selectionStart = text.length, selectionEnd = selectionStart, event }) {
  return Boolean(enabled) && isSlashKeyEvent(event) && isEmptyLineAt(text, selectionStart, selectionEnd);
}

// ProseMirror editorProps handlers for the rich composer. Both handleKeyDown (desktop and
// international keyboards) and handleTextInput (mobile virtual keyboards where keydown reports
// "Unidentified") are wired so "/" is never inserted when the AI prompt opens.
export function createAiSlashHandlers({ isEnabled, onTrigger }) {
  return {
    handleKeyDown(view, event) {
      if (!shouldOpenAiOnSlashKey({ enabled: isEnabled(), state: view.state, event })) {
        return false;
      }
      event.preventDefault();
      onTrigger();
      return true;
    },
    handleTextInput(view, from, to, text) {
      if (!shouldOpenAiOnSlashText({
        enabled: isEnabled(),
        state: view.state,
        from,
        to,
        text,
        composing: Boolean(view.composing),
      })) {
        return false;
      }
      onTrigger();
      return true;
    },
  };
}
