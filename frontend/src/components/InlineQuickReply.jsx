import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.js';
import { api } from '../utils/api.js';
import { bodyCache } from '../utils/bodyCache.js';
import { unproxyImages } from '../utils/imageProxy.js';
import { resolveSignatureEnabled } from '../utils/composeSignature.js';
import { autoListsOf, openAutoRecipients } from '../utils/autoRecipients.js';
import { modCompactLabel } from '../utils/defaultShortcuts.js';
import { openSentMessage } from '../utils/openSentMessage.js';
import { buildReplyPrompt, loadReplyConversation, MAX_DRAFT_CHARS, MAX_INSTRUCTION_CHARS } from '../utils/aiReply.js';
import { replyDraftScope } from '../utils/openReplyDraft.js';
import {
  shouldAutosave,
  isAutosaveDue,
  AUTOSAVE_TICK_MS,
  AUTOSAVE_IDLE_MS,
  AUTOSAVE_MIN_GAP_MS,
  AUTOSAVE_MAX_MS,
} from '../utils/draftAutosave.js';
import { aiSenderNote, signatureText } from '../utils/aiSenderNote.js';
import { buildAiRewritePrompt } from '../utils/aiRewrite.js';
import { isEmptyLineAt, shouldOpenQuickReplyAiOnSlashKey } from '../utils/aiSlashPrompt.js';
import { resizeAutoTextarea, observeTextareaResize } from '../utils/textareaResize.js';
import { extractReplyDraftText, matchQuickReplyDraftMode } from '../utils/quickReplyDraft.js';
import { AI_MESSAGE_MAX_CHARS } from '../aiActions.js';
import { AiReplyIcon, ChevronIcon } from './MessageActions.jsx';
import {
  undoWindowMs,
  trackHeldSend,
  reopenCompose,
  sendErrorText,
} from '../utils/heldSend.js';
import {
  buildQuotedReply,
  buildReplyDraftData,
  buildReplyMetadata,
  formatAddressStrings,
  isComposeSendShortcut,
  plainToComposeBody,
} from '../utils/composeFromMessage.js';

function shortAddressLabel(list = []) {
  return list
    .map(item => (typeof item === 'string' ? item : item?.name || item?.email || ''))
    .filter(Boolean)
    .join(', ');
}

const REPLY_TEXTAREA_BOUNDS = { minHeight: 52, maxHeight: 180 };
const INSTRUCTION_MAX_HEIGHT = 144;

function scheduleUnrefTimer(fn, ms, trackerRef) {
  const handle = setTimeout(() => {
    trackerRef.current?.delete(handle);
    fn();
  }, ms);
  handle?.unref?.();
  trackerRef.current?.add(handle);
  return handle;
}

function createDraftSession(targetMessage, conversationKey) {
  const now = Date.now();
  return {
    targetId: targetMessage?.id || null,
    conversationKey,
    targetMessage: targetMessage || null,
    ownerId: useStore.getState().user?.id ?? null,
    meta: null,
    to: [],
    cc: [],
    bcc: [],
    signatureEnabled: true,
    plaintextEmail: false,
    replyAll: false,
    text: '',
    dirty: false,
    userTyped: false,
    lastSavedText: '',
    lastSavedReplyAll: null,
    pointer: { uid: null, folder: null, accountId: null },
    saveInFlight: null,
    deleteInFlight: null,
    lastEditAt: now,
    lastSaveAt: now,
  };
}

export default function InlineQuickReply({
  targetMessage,
  mode = null,
  focusToken = 0,
  isMobile = false,
  conversationKey: conversationKeyProp = '',
  aiEnabled = false,
  aiReplyEnabled = aiEnabled,
  onClose,
}) {
  const { t, i18n } = useTranslation();
  const accounts = useStore(s => s.accounts);
  const folders = useStore(s => s.folders);
  const replyDefault = useStore(s => s.replyDefault);
  const plaintextEmail = useStore(s => s.plaintextEmail);
  const openCompose = useStore(s => s.openCompose);
  const addNotification = useStore(s => s.addNotification);
  const setThreadMessages = useStore(s => s.setThreadMessages);

  const [replyAll, setReplyAll] = useState(() => (mode != null ? Boolean(mode) : replyDefault === 'replyAll'));
  const [draftText, setDraftText] = useState('');
  const [sending, setSending] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [poppingOut, setPoppingOut] = useState(false);
  const [error, setError] = useState('');
  const [aiOpen, setAiOpen] = useState(false);
  const [aiMenuOpen, setAiMenuOpen] = useState(false);
  const [aiInstruction, setAiInstruction] = useState('');
  const [draftStatus, setDraftStatus] = useState('');
  // { status: 'reading' | 'generating' | 'done', before, partial }: before is the text the AI
  // replaced, which Stop and Undo put back.
  const [ai, setAi] = useState(null);

  const sendingRef = useRef(false);
  const aiAbortRef = useRef(null);
  const aiConversationRef = useRef(null);
  const textareaRef = useRef(null);
  const aiInstructionRef = useRef(null);
  const aiMenuRef = useRef(null);
  const aiButtonRef = useRef(null);
  const idempotencyKeyRef = useRef(null);
  const refreshTimersRef = useRef(new Set());
  const mountedRef = useRef(true);

  const targetId = targetMessage?.id || null;
  const conversationKey = conversationKeyProp
    || `${targetMessage?.account_id || ''}\n${targetMessage?.thread_id || targetMessage?.id || ''}`;
  const activeKeyRef = useRef(conversationKey);
  activeKeyRef.current = conversationKey;

  const sessionRef = useRef(null);
  if (!sessionRef.current) {
    sessionRef.current = createDraftSession(targetMessage, conversationKey);
  }

  const meta = targetMessage ? buildReplyMetadata(targetMessage, { accounts, folders, replyAll }) : null;
  const finalTo = meta ? formatAddressStrings(meta.to) : [];
  const rawCc = meta ? formatAddressStrings(meta.cc) : [];
  const auto = meta ? openAutoRecipients({ to: finalTo, cc: rawCc, bcc: [] }, autoListsOf(meta.myAccount)) : { cc: [], bcc: [], auto: {} };
  const finalCc = auto.cc;
  const finalBcc = auto.bcc;
  const myAccount = meta?.myAccount || null;
  const replyAlias = meta?.aliasId ? myAccount?.aliases?.find(al => al.id === meta.aliasId) : null;
  const accountSig = replyAlias
    ? (replyAlias.signature !== null && replyAlias.signature !== undefined ? replyAlias.signature : myAccount?.signature)
    : myAccount?.signature;
  const signatureEnabled = resolveSignatureEnabled(myAccount);
  const hasSignature = signatureEnabled && Boolean(String(accountSig || '').replace(/<[^>]*>/g, '').trim());
  const fromEmail = replyAlias?.email || myAccount?.email_address || '';

  const latestRenderMetaRef = useRef(null);
  latestRenderMetaRef.current = {
    targetMessage,
    meta,
    to: finalTo,
    cc: finalCc,
    bcc: finalBcc,
    signatureEnabled,
    plaintextEmail,
    replyAll,
  };

  // Sync live metadata onto the current session only while target and conversation still match,
  // so switching targets never overwrites the outgoing session before its effect cleanup saves it.
  if (sessionRef.current.targetId === targetId && sessionRef.current.conversationKey === conversationKey) {
    Object.assign(sessionRef.current, latestRenderMetaRef.current);
  }

  const loadMessageBody = id => Promise.resolve(bodyCache.get(id) || api.getMessageBody(id));
  const aiBusy = ai?.status === 'reading' || ai?.status === 'generating';

  const saveDraftForSession = async (session, { silent = false, force = false } = {}) => {
    if (!session?.targetMessage || !session.meta?.accountId) return false;
    if (useStore.getState().user?.id !== session.ownerId) return false;
    if (session.deleteInFlight) {
      await session.deleteInFlight.catch(() => {});
    }
    if (session.saveInFlight) {
      await session.saveInFlight.catch(() => {});
      if (!force && !session.dirty) return true;
    }
    const textToSave = session.text;
    const replyAllToSave = session.replyAll;
    if (!textToSave.trim()) return false;
    if (!force && !session.dirty) return true;

    const isCurrent = () => mountedRef.current && sessionRef.current === session;
    const run = (async () => {
      if (isCurrent()) {
        setSavingDraft(true);
        if (!silent) setError('');
      }
      try {
        const replyBody = await loadMessageBody(session.targetMessage.id).catch(() => null);
        const { quotedBody, quotedBodyHtml } = buildQuotedReply(session.targetMessage, replyBody);
        const unproxiedQuotedHtml = !session.plaintextEmail && quotedBodyHtml != null
          ? unproxyImages(quotedBodyHtml)
          : null;
        const pointer = session.pointer;
        const hasPointer = pointer.uid != null && pointer.folder != null;
        const result = await api.saveDraft({
          accountId: session.meta.accountId,
          includeIdentity: true,
          ...(session.meta.aliasId ? { aliasId: session.meta.aliasId } : {}),
          to: session.to,
          cc: session.cc,
          bcc: session.bcc,
          subject: session.meta.subject,
          body: textToSave,
          bodyIsHtml: false,
          ...(session.meta.inReplyTo ? { inReplyTo: session.meta.inReplyTo } : {}),
          ...(session.meta.references ? { references: session.meta.references } : {}),
          ...(quotedBody ? { quotedBody } : {}),
          ...(unproxiedQuotedHtml != null ? { quotedBodyHtml: unproxiedQuotedHtml } : {}),
          ...(!session.signatureEnabled ? { editedSignature: '' } : {}),
          ...(hasPointer ? {
            existingUid: pointer.uid,
            existingFolder: pointer.folder,
            existingAccountId: pointer.accountId ?? session.meta.accountId,
          } : {}),
        });
        if (useStore.getState().user?.id !== session.ownerId) return false;
        if (result?.uid != null) {
          session.pointer = {
            uid: result.uid,
            folder: result.folder ?? pointer.folder,
            accountId: session.meta.accountId,
          };
        }
        session.lastSaveAt = Date.now();
        session.lastSavedText = textToSave;
        session.lastSavedReplyAll = replyAllToSave;
        if (session.text === textToSave && session.replyAll === replyAllToSave) {
          session.dirty = false;
          if (isCurrent()) setDraftStatus(t('compose.draftSaved'));
        }
        useStore.getState().invalidateReplyDrafts();
        return true;
      } catch (err) {
        if (isCurrent() && !silent) setError(err?.message || 'Request failed');
        return false;
      } finally {
        if (session.saveInFlight === run) session.saveInFlight = null;
        if (isCurrent()) setSavingDraft(false);
      }
    })();

    session.saveInFlight = run;
    return run;
  };

  const deleteSavedDraft = async (session) => {
    if (!session) return;
    if (session.saveInFlight) {
      await session.saveInFlight.catch(() => {});
    }
    if (session.text.trim()) return;
    const pointer = session.pointer;
    if (pointer.uid == null || pointer.folder == null || !pointer.accountId) return;
    session.pointer = { uid: null, folder: null, accountId: null };
    session.dirty = false;
    session.lastSavedText = '';
    session.lastSavedReplyAll = null;
    if (mountedRef.current && sessionRef.current === session) setDraftStatus('');
    const run = (async () => {
      try {
        await api.deleteDraft(pointer.accountId, pointer.uid, pointer.folder);
        useStore.getState().invalidateReplyDrafts();
      } catch {
        if (session.pointer.uid == null) session.pointer = pointer;
      } finally {
        if (session.deleteInFlight === run) session.deleteInFlight = null;
      }
    })();
    session.deleteInFlight = run;
    return run;
  };

  const saveDraftFnRef = useRef(null);
  saveDraftFnRef.current = saveDraftForSession;
  const draftSavedLabelRef = useRef('');
  draftSavedLabelRef.current = t('compose.draftSaved');
  const aiBusyRef = useRef(false);
  aiBusyRef.current = aiBusy;

  useEffect(() => {
    idempotencyKeyRef.current = null;
  }, [targetId]);

  useEffect(() => {
    if (sessionRef.current.targetId !== targetId || sessionRef.current.conversationKey !== conversationKey) {
      sessionRef.current = createDraftSession(latestRenderMetaRef.current?.targetMessage, conversationKey);
      Object.assign(sessionRef.current, latestRenderMetaRef.current);
      setDraftText('');
      setDraftStatus('');
      setSavingDraft(false);
      setError('');
      setAi(null);
      setAiOpen(false);
      setAiMenuOpen(false);
      setAiInstruction('');
    }
    const session = sessionRef.current;
    let active = true;
    if (targetId && !session.userTyped && !session.text) {
      const subject = latestRenderMetaRef.current?.targetMessage?.subject || '';
      api.getReplyDraft(targetId, { ...replyDraftScope(useStore.getState()), open: true })
        .then(result => {
          if (!active || !mountedRef.current || sessionRef.current !== session
            || session.userTyped || session.text || !result?.draft) return;
          const { accounts: currentAccounts, folders: currentFolders } = useStore.getState();
          const matchedReplyAll = matchQuickReplyDraftMode(result.draft, result.body, {
            targetMessage: session.targetMessage,
            accounts: currentAccounts,
            folders: currentFolders,
            currentReplyAll: session.replyAll,
          });
          if (matchedReplyAll === null) return;
          const text = extractReplyDraftText(result.body, { subject });
          if (!text) return;
          if (matchedReplyAll !== session.replyAll) {
            session.replyAll = matchedReplyAll;
            setReplyAll(matchedReplyAll);
          }
          session.pointer = {
            uid: result.draft.uid ?? null,
            folder: result.draft.folder ?? null,
            accountId: result.draft.account_id ?? session.meta?.accountId ?? null,
          };
          session.text = text;
          session.dirty = false;
          session.lastSavedText = text;
          session.lastSavedReplyAll = matchedReplyAll;
          const now = Date.now();
          session.lastEditAt = now;
          session.lastSaveAt = now;
          setDraftText(text);
          setDraftStatus(draftSavedLabelRef.current);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      aiAbortRef.current?.abort();
      if (!sendingRef.current && !aiBusyRef.current && session.dirty && session.text.trim()) {
        void saveDraftFnRef.current?.(session, { silent: true });
      }
    };
  }, [targetId, conversationKey]);

  const autosaveStateRef = useRef(null);
  autosaveStateRef.current = {
    aiBusy,
    sending,
    savingDraft,
    save: () => saveDraftForSession(sessionRef.current, { silent: true }),
  };

  useEffect(() => {
    const runIfAllowed = (checkTiming) => {
      if (!useStore.getState().autosaveDrafts) return;
      const state = autosaveStateRef.current;
      const session = sessionRef.current;
      if (!state || !session || state.aiBusy) return;
      if (!shouldAutosave({
        dirty: session.dirty && Boolean(session.text.trim()),
        hasAccount: Boolean(session.meta?.accountId),
        sending: state.sending || sendingRef.current,
        savingDraft: state.savingDraft,
        inFlight: Boolean(session.saveInFlight),
        dialogOpen: false,
      })) return;
      if (checkTiming && !isAutosaveDue({
        now: Date.now(),
        lastEditAt: session.lastEditAt,
        lastSaveAt: session.lastSaveAt,
        idleMs: AUTOSAVE_IDLE_MS,
        minGapMs: AUTOSAVE_MIN_GAP_MS,
        maxMs: AUTOSAVE_MAX_MS,
      })) return;
      void state.save();
    };

    const id = setInterval(() => runIfAllowed(true), AUTOSAVE_TICK_MS);
    id?.unref?.();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') runIfAllowed(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const timers = refreshTimersRef.current;
    return () => {
      mountedRef.current = false;
      aiAbortRef.current?.abort();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (!focusToken) return;
    if (mode != null) setReplyAll(Boolean(mode));
    setError('');
    textareaRef.current?.focus();
  }, [focusToken, mode]);

  const instructionMinHeight = isMobile ? 38 : 30;

  // The AI writes into the box as it streams, so it is sized from the text, not from keystrokes.
  useLayoutEffect(() => {
    resizeAutoTextarea(textareaRef.current, REPLY_TEXTAREA_BOUNDS);
  }, [draftText]);
  useEffect(() => observeTextareaResize(textareaRef.current, REPLY_TEXTAREA_BOUNDS), []);

  useLayoutEffect(() => {
    if (aiOpen) {
      resizeAutoTextarea(aiInstructionRef.current, { minHeight: instructionMinHeight, maxHeight: INSTRUCTION_MAX_HEIGHT });
    }
  }, [aiInstruction, aiOpen, instructionMinHeight]);
  useEffect(() => (
    aiOpen
      ? observeTextareaResize(aiInstructionRef.current, { minHeight: instructionMinHeight, maxHeight: INSTRUCTION_MAX_HEIGHT })
      : undefined
  ), [aiOpen, instructionMinHeight]);

  useEffect(() => {
    if (!aiMenuOpen) return undefined;
    const firstItem = aiMenuRef.current?.querySelector('[role="menuitem"]:not([disabled])');
    firstItem?.focus();
    const onOutside = event => {
      if (!aiMenuRef.current?.contains(event.target) && !aiButtonRef.current?.contains(event.target)) {
        setAiMenuOpen(false);
      }
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setAiMenuOpen(false);
        aiButtonRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('pointerdown', onOutside);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('pointerdown', onOutside);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [aiMenuOpen]);

  if (!targetMessage) return null;

  const toSummary = shortAddressLabel(meta.to) || finalTo.join(', ');
  const ccSummary = replyAll && meta.cc.length === finalCc.length
    ? shortAddressLabel(meta.cc)
    : finalCc.join(', ');

  const hasText = Boolean(draftText.trim());
  const canSend = !sending && !aiBusy && hasText && finalTo.length > 0 && Boolean(meta.accountId);
  const canSaveDraft = !sending && !savingDraft && !aiBusy && hasText && Boolean(meta.accountId);
  const ccBccTitle = [...finalCc, ...finalBcc].join(', ');

  const commitDraftText = (nextText, { markUserTyped = true } = {}) => {
    const session = sessionRef.current;
    if (markUserTyped) session.userTyped = true;
    session.text = nextText;
    session.lastEditAt = Date.now();
    setDraftText(nextText);
    if (!nextText.trim()) {
      session.dirty = false;
      setDraftStatus('');
      void deleteSavedDraft(session);
      return;
    }
    const unchangedFromSave = session.pointer.uid != null
      && nextText === session.lastSavedText
      && session.replyAll === session.lastSavedReplyAll;
    session.dirty = !unchangedFromSave;
    setDraftStatus(unchangedFromSave ? t('compose.draftSaved') : '');
  };

  const changeReplyAll = (nextReplyAll) => {
    idempotencyKeyRef.current = null;
    setReplyAll(nextReplyAll);
    const session = sessionRef.current;
    session.replyAll = nextReplyAll;
    if (session.text.trim()) {
      const unchangedFromSave = session.pointer.uid != null
        && session.text === session.lastSavedText
        && nextReplyAll === session.lastSavedReplyAll;
      session.dirty = !unchangedFromSave;
      session.lastEditAt = Date.now();
      setDraftStatus(unchangedFromSave ? t('compose.draftSaved') : '');
    }
  };

  // Drafts the reply from the conversation, the instruction and what is already in the box,
  // streaming into the box for the user to read, edit and send. Same prompt as Reply with AI.
  const handleAiDraft = async () => {
    if (aiBusy || sendingRef.current) return;
    const before = draftText;
    if (before.trim().length > MAX_DRAFT_CHARS) {
      const fmt = new Intl.NumberFormat(i18n.language);
      setError(t('compose.toolbar.aiError', { message: t('compose.toolbar.aiTooLong', { count: fmt.format(before.trim().length), max: fmt.format(MAX_DRAFT_CHARS) }) }));
      return;
    }
    aiAbortRef.current?.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;
    const target = targetMessage;
    setError('');
    setAi({ status: 'reading', before, partial: null });
    try {
      let conversation = aiConversationRef.current?.id === target.id ? aiConversationRef.current.value : null;
      if (!conversation) {
        const body = await loadMessageBody(target.id).catch(() => null);
        conversation = await loadReplyConversation({
          threadId: meta.threadId,
          inReplyTo: meta.inReplyTo,
          accountId: meta.accountId,
          quotedBody: buildQuotedReply(target, body).quotedBody,
          originalFrom: meta.originalFrom,
          subject: meta.subject,
          accounts,
        }, { getThread: api.getThread, getMessageBody: loadMessageBody, resolveMessage: api.resolveMessage });
        // Kept only when something was found, so a failed load is tried again next time.
        if (conversation.messages.length) aiConversationRef.current = { id: target.id, value: conversation };
      }
      if (controller.signal.aborted) return;
      const { messages, partial } = buildReplyPrompt({
        conversation: conversation.messages,
        leftOut: conversation.leftOut,
        instruction: aiInstruction,
        draft: before,
        subject: meta.subject,
        senderName: replyAlias?.name || myAccount?.sender_name || myAccount?.name,
        hasSignature,
      });
      setAi({ status: 'generating', before, partial });
      const text = await api.ai.chat(messages, {
        purpose: 'reply',
        signal: controller.signal,
        onDelta: (sofar) => { if (!controller.signal.aborted) setDraftText(sofar); },
      });
      if (controller.signal.aborted) return;
      idempotencyKeyRef.current = null;
      const finalText = text.trim() || before;
      commitDraftText(finalText, { markUserTyped: true });
      setAi(text.trim() ? { status: 'done', before, partial } : null);
      textareaRef.current?.focus();
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      setDraftText(before);
      setAi(null);
      const reason = err?.code === 'ai_user_disabled' ? t('compose.toolbar.aiNotAllowed')
        : err?.code === 'ai_feature_disabled'
          ? t(err.feature === 'summarize' ? 'message.aiFeatureOff' : 'compose.toolbar.aiFeatureOff')
          : err?.message;
      setError(t('compose.toolbar.aiError', { message: reason }));
    } finally {
      if (aiAbortRef.current === controller) aiAbortRef.current = null;
    }
  };

  // Improve, Shorten and Fix grammar rework the current quick-reply text, using the same
  // prompts, sender note and size limit as the full composer.
  const handleAiRewrite = async (action) => {
    if (aiBusy || sendingRef.current) return;
    const before = draftText;
    if (!before.trim()) return;
    const { system, user } = buildAiRewritePrompt(action, before);
    if (user.length > AI_MESSAGE_MAX_CHARS) {
      const fmt = new Intl.NumberFormat(i18n.language);
      setError(t('compose.toolbar.aiError', {
        message: t('compose.toolbar.aiTooLong', {
          count: fmt.format(user.length),
          max: fmt.format(AI_MESSAGE_MAX_CHARS),
        }),
      }));
      return;
    }
    const senderNote = aiSenderNote({
      name: replyAlias ? replyAlias.name : myAccount?.sender_name,
      signature: !signatureEnabled ? '' : signatureText(accountSig),
      rewriting: true,
    });
    const messages = [
      { role: 'system', content: `${system}\n\n${senderNote}` },
      { role: 'user', content: user },
    ];

    aiAbortRef.current?.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;
    setError('');
    setAi({ status: 'generating', before, partial: null });
    try {
      const text = await api.ai.chat(messages, {
        purpose: 'compose',
        signal: controller.signal,
        onDelta: (sofar) => { if (!controller.signal.aborted) setDraftText(sofar); },
      });
      if (controller.signal.aborted) return;
      idempotencyKeyRef.current = null;
      const finalText = text.trim() || before;
      commitDraftText(finalText, { markUserTyped: true });
      setAi(text.trim() ? { status: 'done', before, partial: null } : null);
      textareaRef.current?.focus();
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      setDraftText(before);
      setAi(null);
      const reason = err?.code === 'ai_user_disabled' ? t('compose.toolbar.aiNotAllowed')
        : err?.code === 'ai_feature_disabled' ? t('compose.toolbar.aiFeatureOff')
          : err?.message;
      setError(t('compose.toolbar.aiError', { message: reason }));
    } finally {
      if (aiAbortRef.current === controller) aiAbortRef.current = null;
    }
  };

  const restoreBeforeAi = () => {
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
    if (ai) commitDraftText(ai.before, { markUserTyped: true });
    setAi(null);
    idempotencyKeyRef.current = null;
  };

  const openAiInstruction = () => {
    flushSync(() => setAiOpen(true));
    aiInstructionRef.current?.focus();
  };

  const handleAiMenuSelect = (key) => {
    setAiMenuOpen(false);
    if (key === 'reply') {
      openAiInstruction();
      return;
    }
    void handleAiRewrite(key);
  };

  const handleAiMenuKeyDown = (e) => {
    const items = [...(aiMenuRef.current?.querySelectorAll('[role="menuitem"]:not([disabled])') || [])];
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(index + 1) % items.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setAiMenuOpen(false);
      aiButtonRef.current?.focus();
    } else if (e.key === 'Tab') {
      setAiMenuOpen(false);
    }
  };

  const triggerThreadRefresh = (threadId, accountId, ownerId, sentMessageId) => {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('mailflow:thread_refresh', { detail: { accountId, sentMessageId } }));
    }
    if (!threadId) return;
    const refreshThread = async () => {
      if (useStore.getState().user?.id !== ownerId) return;
      try {
        const data = await api.getThread(threadId);
        if (useStore.getState().user?.id !== ownerId) return;
        if (data?.messages?.length) setThreadMessages(threadId, data.messages);
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('mailflow:thread_refresh', { detail: { accountId } }));
        }
      } catch {
        /* best-effort refresh */
      }
    };
    scheduleUnrefTimer(refreshThread, 3000, refreshTimersRef);
    scheduleUnrefTimer(refreshThread, 10000, refreshTimersRef);
  };

  const handleSaveDraftClick = () => {
    if (!canSaveDraft) return;
    void saveDraftForSession(sessionRef.current, { silent: false, force: true });
  };

  const handleClose = async () => {
    if (sendingRef.current || poppingOut) return;
    if (aiBusy) {
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
      const before = ai?.before ?? '';
      setAi(null);
      setDraftText(before);
    }
    const session = sessionRef.current;
    if (session.dirty && session.text.trim() && session.meta?.accountId) {
      const saved = await saveDraftForSession(session, { silent: false, force: true });
      if (!saved) return;
    } else if (session.saveInFlight) {
      await session.saveInFlight.catch(() => {});
    }
    onClose?.();
  };

  const handlePopOut = async () => {
    if (sendingRef.current || poppingOut || aiBusy) return;
    const capturedKey = activeKeyRef.current;
    const capturedSession = sessionRef.current;
    const capturedDraft = draftText;
    const capturedReplyAll = replyAll;
    setPoppingOut(true);
    setError('');
    try {
      if (capturedSession?.saveInFlight) {
        await capturedSession.saveInFlight.catch(() => {});
      }
      const savedDraft = capturedSession?.pointer || { uid: null, folder: null, accountId: null };
      const hasDraft = savedDraft.uid != null && savedDraft.folder != null && Boolean(savedDraft.accountId);
      const draft = await buildReplyDraftData(targetMessage, {
        accounts: useStore.getState().accounts,
        folders: useStore.getState().folders,
        getMessageBody: loadMessageBody,
        replyAll: capturedReplyAll,
        body: plainToComposeBody(capturedDraft, plaintextEmail),
      });
      openCompose({
        ...draft,
        ...(hasDraft ? {
          draftUid: savedDraft.uid,
          draftFolder: savedDraft.folder,
          draftAccountId: savedDraft.accountId,
        } : {}),
      });
      if (capturedSession) {
        capturedSession.pointer = { uid: null, folder: null, accountId: null };
        capturedSession.dirty = false;
        capturedSession.text = '';
        capturedSession.lastSavedText = '';
        capturedSession.lastSavedReplyAll = null;
      }
      if (mountedRef.current && activeKeyRef.current === capturedKey) {
        setDraftText('');
        setDraftStatus('');
        setError('');
        setAiOpen(false);
        setAiInstruction('');
      }
    } finally {
      if (mountedRef.current) setPoppingOut(false);
    }
  };

  const handleSend = async () => {
    if (!canSend || sendingRef.current) return;
    const ownerId = useStore.getState().user?.id;
    const capturedKey = activeKeyRef.current;
    const capturedSession = sessionRef.current;
    const capturedTarget = targetMessage;
    const capturedText = draftText;
    const capturedReplyAll = replyAll;
    const capturedMeta = meta;
    const capturedTo = finalTo;
    const capturedCc = finalCc;
    const capturedBcc = finalBcc;
    const capturedAuto = auto.auto;
    const capturedSignatureEnabled = signatureEnabled;

    sendingRef.current = true;
    setSending(true);
    setError('');

    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }

    try {
      if (capturedSession?.saveInFlight) {
        await capturedSession.saveInFlight.catch(() => {});
      }
      const savedDraft = capturedSession?.pointer || { uid: null, folder: null, accountId: null };
      const hasDraft = savedDraft.uid != null && savedDraft.folder != null && Boolean(savedDraft.accountId);

      const replyBody = await loadMessageBody(capturedTarget.id).catch(() => null);
      const { quotedBody, quotedBodyHtml } = buildQuotedReply(capturedTarget, replyBody);
      const unproxiedQuotedHtml = !plaintextEmail && quotedBodyHtml != null ? unproxyImages(quotedBodyHtml) : null;

      const payload = {
        accountId: capturedMeta.accountId,
        ...(capturedMeta.aliasId ? { aliasId: capturedMeta.aliasId } : {}),
        to: capturedTo,
        cc: capturedCc,
        bcc: capturedBcc,
        subject: capturedMeta.subject,
        body: capturedText,
        bodyIsHtml: false,
        ...(quotedBody ? { quotedBody } : {}),
        ...(unproxiedQuotedHtml != null ? { quotedBodyHtml: unproxiedQuotedHtml } : {}),
        ...(!capturedSignatureEnabled ? { editedSignature: '' } : {}),
        inReplyTo: capturedMeta.inReplyTo,
        references: capturedMeta.references || undefined,
      };

      const { undoSendSeconds } = useStore.getState();
      const sendResult = await api.post(
        '/mail/send',
        {
          ...payload,
          undoSeconds: undoSendSeconds,
          ...(hasDraft ? { draft: { uid: savedDraft.uid, folder: savedDraft.folder, accountId: savedDraft.accountId } } : {}),
        },
        { 'X-Idempotency-Key': idempotencyKeyRef.current },
      );

      idempotencyKeyRef.current = null;
      sendingRef.current = false;
      if (capturedSession) {
        capturedSession.pointer = { uid: null, folder: null, accountId: null };
        capturedSession.dirty = false;
        capturedSession.text = '';
        capturedSession.lastSavedText = '';
        capturedSession.lastSavedReplyAll = null;
      }
      if (mountedRef.current) {
        setSending(false);
        if (activeKeyRef.current === capturedKey) {
          setDraftText('');
          setDraftStatus('');
          setError('');
          setAi(null);
          setAiOpen(false);
          setAiInstruction('');
        }
      }

      if (useStore.getState().user?.id !== ownerId) return;
      if (hasDraft) useStore.getState().invalidateReplyDrafts();

      const shownSubject = capturedMeta.subject || t('common.noSubject');
      const reportSent = (result) => {
        if (hasDraft) useStore.getState().invalidateReplyDrafts();
        const sentFolder = result?.sentFolder
          || useStore.getState().accounts.find(a => a.id === capturedMeta.accountId)?.folder_mappings?.sent
          || 'Sent';
        const sentCopyFailed = result?.sentCopySaved === false;
        addNotification({
          title: sentCopyFailed ? t('compose.sent.noCopy') : t('compose.sent.title'),
          body: shownSubject,
          ...(sentCopyFailed ? {} : {
            onAction: () => openSentMessage(useStore, {
              accountId: capturedMeta.accountId,
              folder: sentFolder,
              messageId: result?.messageId,
            }),
            actionLabel: t('compose.sent.action'),
          }),
        });
        if (result?.rejected?.length) {
          addNotification({
            type: 'error',
            title: shownSubject,
            body: t('compose.sent.someRejected', { addresses: result.rejected.join(', ') }),
            allowWrap: true,
            persistent: true,
          });
        }
        triggerThreadRefresh(capturedMeta.threadId, capturedMeta.accountId, ownerId, result?.messageId);
      };

      if (sendResult?.pending) {
        const restoreData = {
          to: capturedTo,
          cc: capturedCc,
          bcc: capturedBcc,
          autoRecipients: { ...capturedAuto, accountId: capturedMeta.accountId },
          subject: capturedMeta.subject,
          body: plainToComposeBody(capturedText, plaintextEmail),
          quotedBody,
          quotedBodyHtml: unproxiedQuotedHtml,
          ...(capturedSignatureEnabled ? {} : { signature: '' }),
          inReplyTo: capturedMeta.inReplyTo,
          references: capturedMeta.references,
          accountId: capturedMeta.accountId,
          aliasId: capturedMeta.aliasId,
          draftUid: hasDraft ? savedDraft.uid : null,
          draftFolder: hasDraft ? savedDraft.folder : null,
          draftAccountId: hasDraft ? savedDraft.accountId : null,
          isReply: true,
          isReplyAll: capturedReplyAll,
          originalFrom: capturedMeta.originalFrom,
          allRecipients: capturedMeta.allRecipients,
          threadId: capturedMeta.threadId,
          restored: true,
        };
        const pendingId = sendResult.pendingId;
        const undoMs = undoWindowMs(sendResult.remainingMs, undoSendSeconds);
        const { addNotification: notify, removeNotification } = useStore.getState();
        const undo = trackHeldSend(
          { pendingId, undoMs, subject: shownSubject },
          {
            restore: (sendError) => reopenCompose(useStore, { ...restoreData, ...(sendError ? { sendError } : {}) }),
            onSent: reportSent,
          },
          {
            getStatus: api.getSendStatus,
            cancel: api.cancelSend,
            notify,
            dismissUndo: () => {
              for (const n of useStore.getState().notifications) {
                if (n.heldSendId === pendingId) removeNotification(n.id);
              }
            },
            onOwnerChange: (stop) => useStore.subscribe(state => { if (state.user?.id !== ownerId) stop(); }),
            t,
          },
        );
        notify({
          title: t('compose.undoSend.sending', { subject: shownSubject }),
          heldSendId: pendingId,
          undoMs,
          onUndo: undo,
        });
        return;
      }

      // Delivered straight away, by a server without undo send: the browser deletes the draft.
      if (hasDraft) {
        api.deleteDraft(savedDraft.accountId, savedDraft.uid, savedDraft.folder).catch(() => {});
      }
      reportSent(sendResult);
    } catch (err) {
      sendingRef.current = false;
      if (mountedRef.current) {
        setSending(false);
        setError(sendErrorText(err, t) || err?.message || 'Request failed');
      }
    }
  };

  const handleKeyDown = (e) => {
    if (isComposeSendShortcut(e)) {
      e.preventDefault();
      e.stopPropagation();
      void handleSend();
    } else if (shouldOpenQuickReplyAiOnSlashKey({
      enabled: aiEnabled && aiReplyEnabled && !aiBusy && !sending,
      text: draftText,
      selectionStart: e.currentTarget.selectionStart,
      selectionEnd: e.currentTarget.selectionEnd,
      event: e,
    })) {
      e.preventDefault();
      openAiInstruction();
    } else if (e.key === 'Escape') {
      if (error) {
        e.stopPropagation();
        setError('');
      } else {
        e.currentTarget.blur();
      }
    }
  };

  const modeBtnStyle = (active) => ({
    border: '1px solid ' + (active ? 'var(--accent)' : 'var(--border)'),
    background: active ? 'color-mix(in srgb, var(--accent) 14%, transparent)' : 'transparent',
    color: active ? 'var(--accent)' : 'var(--text-secondary)',
    borderRadius: 5,
    padding: isMobile ? '4px 8px' : '2px 8px',
    fontSize: 11,
    fontWeight: active ? 600 : 500,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  });

  const iconBtnStyle = (disabled) => ({
    background: 'transparent',
    border: '1px solid var(--border)',
    borderRadius: 5,
    padding: isMobile ? '6px 8px' : '3px 6px',
    color: 'var(--text-secondary)',
    cursor: disabled ? 'default' : 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  });

  const aiMenuItems = [
    ...(aiReplyEnabled ? [{ key: 'reply', label: t('compose.toolbar.aiReply'), disabled: false }] : []),
    { key: 'improve', label: t('compose.toolbar.aiImprove'), disabled: !hasText },
    { key: 'shorten', label: t('compose.toolbar.aiShorten'), disabled: !hasText },
    { key: 'grammar', label: t('compose.toolbar.aiFixGrammar'), disabled: !hasText },
  ];

  const hasAllRecipients = meta.allRecipients.length > 0;
  const footerMeta = [
    savingDraft ? t('compose.savingDraft') : draftStatus,
    hasSignature ? t('quickReply.signatureIncluded') : '',
  ].filter(Boolean).join(' · ');

  return (
    <div
      role="region"
      aria-label={t('quickReply.regionLabel')}
      data-inline-quick-reply=""
      style={{
        flexShrink: 0,
        borderTop: '1px solid var(--border-subtle)',
        background: 'var(--bg-secondary)',
        padding: isMobile ? '8px 10px' : '10px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          <button
            type="button"
            aria-pressed={!replyAll}
            onClick={() => changeReplyAll(false)}
            style={modeBtnStyle(!replyAll)}
          >
            {t('message.reply')}
          </button>
          {(hasAllRecipients || replyAll) && (
            <button
              type="button"
              aria-pressed={replyAll}
              onClick={() => changeReplyAll(true)}
              style={modeBtnStyle(replyAll)}
            >
              {t('message.replyAll')}
            </button>
          )}
        </div>

        <div
          title={finalTo.join(', ')}
          style={{
            flex: '1 1 140px',
            minWidth: 0,
            fontSize: 12,
            color: 'var(--text-secondary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          <span style={{ color: 'var(--text-tertiary)', marginRight: 4 }}>{`${t('compose.to')}:`}</span>
          <span>{toSummary}</span>
          {(finalCc.length > 0 || finalBcc.length > 0) && (
            <span title={ccBccTitle} style={{ color: 'var(--text-tertiary)', marginLeft: 8 }}>
              {finalCc.length > 0 ? `${t('compose.cc')}: ${ccSummary}` : ''}
              {finalBcc.length > 0 ? `${finalCc.length > 0 ? ' · ' : ''}${t('compose.bcc')}: ${finalBcc.join(', ')}` : ''}
            </span>
          )}
        </div>

        {accounts.length > 1 && fromEmail && (
          <div
            title={`${t('compose.from')}: ${fromEmail}`}
            style={{
              fontSize: 11,
              color: 'var(--text-tertiary)',
              maxWidth: 160,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {fromEmail}
          </div>
        )}

        {aiEnabled && (
          <div style={{ position: 'relative', flexShrink: 0 }}>
            <button
              ref={aiButtonRef}
              type="button"
              onClick={() => setAiMenuOpen(open => !open)}
              disabled={sending || aiBusy}
              aria-haspopup="menu"
              aria-expanded={aiMenuOpen}
              title={t('compose.toolbar.aiAssist')}
              aria-label={t('compose.toolbar.aiAssist')}
              style={{
                ...modeBtnStyle(aiMenuOpen || aiOpen),
                padding: isMobile ? '6px 8px' : '3px 6px',
                display: 'flex',
                alignItems: 'center',
                gap: 2,
                flexShrink: 0,
                cursor: sending || aiBusy ? 'default' : 'pointer',
              }}
            >
              <AiReplyIcon />
              <ChevronIcon size={10} />
            </button>
            {aiMenuOpen && (
              <div
                ref={aiMenuRef}
                role="menu"
                aria-label={t('compose.toolbar.aiAssist')}
                onKeyDown={handleAiMenuKeyDown}
                style={{
                  position: 'absolute',
                  right: 0,
                  bottom: 'calc(100% + 4px)',
                  zIndex: 50,
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  boxShadow: '0 4px 16px rgba(0,0,0,0.18)',
                  padding: '4px 0',
                  minWidth: 148,
                }}
              >
                {aiMenuItems.map(({ key, label, disabled }) => (
                  <button
                    key={key}
                    type="button"
                    role="menuitem"
                    disabled={disabled}
                    onClick={() => handleAiMenuSelect(key)}
                    style={{
                      display: 'block',
                      width: '100%',
                      textAlign: 'left',
                      background: 'none',
                      border: 'none',
                      padding: '7px 14px',
                      fontSize: 13,
                      color: disabled ? 'var(--text-tertiary)' : 'var(--text-primary)',
                      opacity: disabled ? 0.55 : 1,
                      cursor: disabled ? 'default' : 'pointer',
                    }}
                    onMouseEnter={e => { if (!disabled) e.currentTarget.style.background = 'var(--bg-hover)'; }}
                    onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          onClick={handlePopOut}
          disabled={sending || poppingOut || aiBusy}
          title={t('quickReply.popOut')}
          aria-label={t('quickReply.popOut')}
          style={iconBtnStyle(sending || poppingOut || aiBusy)}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <polyline points="15 3 21 3 21 9" />
            <polyline points="9 21 3 21 3 15" />
            <line x1="21" y1="3" x2="14" y2="10" />
            <line x1="3" y1="21" x2="10" y2="14" />
          </svg>
        </button>

        {onClose && (
          <button
            type="button"
            onClick={handleClose}
            disabled={sending || poppingOut}
            title={t('quickReply.close')}
            aria-label={t('quickReply.close')}
            style={iconBtnStyle(sending || poppingOut)}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        )}
      </div>

      {error && (
        <div role="alert" style={{
          fontSize: 12,
          color: 'var(--red, #e03131)',
          background: 'color-mix(in srgb, var(--red, #e03131) 10%, transparent)',
          border: '1px solid color-mix(in srgb, var(--red, #e03131) 30%, transparent)',
          borderRadius: 5,
          padding: '5px 8px',
        }}>
          {error}
        </div>
      )}

      <textarea
        ref={textareaRef}
        rows={2}
        value={draftText}
        disabled={sending}
        readOnly={aiBusy}
        placeholder={t(aiEnabled && aiReplyEnabled ? 'compose.bodyPhAi' : 'quickReply.placeholder')}
        aria-label={t('quickReply.placeholder')}
        onChange={(e) => {
          // Virtual keyboards on Android report keydown as "Unidentified", so catch a "/" typed
          // on an empty line here before committing it to draftText.
          const at = e.target.selectionStart - 1;
          if (
            e.nativeEvent?.inputType === 'insertText'
            && at >= 0
            && e.target.value === draftText.slice(0, at) + '/' + draftText.slice(at)
            && isEmptyLineAt(draftText, at)
            && aiEnabled && aiReplyEnabled && !aiBusy && !sending
          ) {
            e.target.value = draftText;
            e.target.setSelectionRange(at, at);
            openAiInstruction();
            return;
          }
          idempotencyKeyRef.current = null;
          commitDraftText(e.target.value, { markUserTyped: true });
          if (ai?.status === 'done') setAi(null);
        }}
        onKeyDown={handleKeyDown}
        style={{
          width: '100%',
          display: 'block',
          boxSizing: 'border-box',
          minHeight: REPLY_TEXTAREA_BOUNDS.minHeight,
          maxHeight: REPLY_TEXTAREA_BOUNDS.maxHeight,
          resize: 'none',
          overflowY: 'auto',
          background: 'var(--bg-primary)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border)',
          borderRadius: 6,
          padding: '8px 10px',
          font: 'inherit',
          fontSize: 13,
          lineHeight: 1.45,
          outline: 'none',
        }}
      />

      {aiEnabled && aiReplyEnabled && aiOpen && (
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6 }}>
          <textarea
            ref={aiInstructionRef}
            rows={1}
            autoFocus
            value={aiInstruction}
            maxLength={MAX_INSTRUCTION_CHARS}
            disabled={aiBusy || sending}
            placeholder={t('compose.toolbar.aiReplyPlaceholder')}
            aria-label={t('compose.toolbar.aiReplyInstruction')}
            onChange={(e) => setAiInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter'
                && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
                && !e.nativeEvent?.isComposing && !e.isComposing
              ) {
                e.preventDefault();
                void handleAiDraft();
              } else if (e.key === 'Escape') {
                e.stopPropagation();
                setAiOpen(false);
                textareaRef.current?.focus();
              } else if (
                e.key === 'Backspace' && !aiInstruction && !e.repeat
                && !e.ctrlKey && !e.metaKey && !e.altKey
                && !e.nativeEvent?.isComposing && !e.isComposing
              ) {
                e.preventDefault();
                e.stopPropagation();
                setAiOpen(false);
                textareaRef.current?.focus();
              }
            }}
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: instructionMinHeight,
              maxHeight: INSTRUCTION_MAX_HEIGHT,
              display: 'block',
              resize: 'none',
              overflowY: 'auto',
              boxSizing: 'border-box',
              background: 'var(--bg-primary)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border)',
              borderRadius: 6,
              padding: '6px 10px',
              font: 'inherit',
              fontSize: isMobile ? 16 : 12,
              lineHeight: isMobile ? 1.4 : 1.45,
              outline: 'none',
            }}
          />
          <button
            type="button"
            onClick={handleAiDraft}
            disabled={aiBusy || sending}
            style={{ ...modeBtnStyle(true), flexShrink: 0, padding: isMobile ? '6px 12px' : '4px 10px', cursor: aiBusy || sending ? 'default' : 'pointer' }}
          >
            {t('compose.toolbar.aiReplyGenerate')}
          </button>
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        {ai ? (
          <div aria-live="polite" style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 11, color: 'var(--text-tertiary)' }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {ai.status === 'reading' ? t('compose.toolbar.aiReplyReading')
                : ai.status === 'generating' ? t('compose.toolbar.aiGenerating')
                  : ai.partial ? (ai.partial.tooLong ? t('compose.toolbar.aiReplyPartial') : t('compose.toolbar.aiReplyLeftOut', { count: ai.partial.read }))
                    : ''}
            </span>
            <button
              type="button"
              onClick={restoreBeforeAi}
              style={{ background: 'transparent', border: 'none', padding: 0, color: 'var(--accent)', fontSize: 11, cursor: 'pointer', flexShrink: 0 }}
            >
              {aiBusy ? t('common.cancel') : t('common.undo')}
            </button>
          </div>
        ) : (
          <div aria-live="polite" style={{ fontSize: 11, color: 'var(--text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {footerMeta}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            onClick={handleSaveDraftClick}
            disabled={!canSaveDraft}
            style={{
              background: 'transparent',
              color: canSaveDraft ? 'var(--text-secondary)' : 'var(--text-tertiary)',
              border: '1px solid var(--border)',
              borderRadius: 6,
              padding: isMobile ? '6px 10px' : '4px 10px',
              fontSize: 12,
              fontWeight: 500,
              opacity: canSaveDraft ? 1 : 0.6,
              cursor: canSaveDraft ? 'pointer' : 'default',
              flexShrink: 0,
            }}
          >
            {savingDraft ? t('compose.savingDraft') : t('compose.saveDraft')}
          </button>
          <button
            type="button"
            onClick={handleSend}
            disabled={!canSend}
            title={`${t('compose.send')} (${modCompactLabel('ctrl')}↵)`}
            style={{
              background: canSend ? 'var(--accent)' : 'var(--bg-tertiary)',
              color: canSend ? 'var(--accent-text, #fff)' : 'var(--text-tertiary)',
              border: '1px solid ' + (canSend ? 'var(--accent)' : 'var(--border)'),
              borderRadius: 6,
              padding: isMobile ? '6px 14px' : '4px 12px',
              fontSize: 12,
              fontWeight: 600,
              cursor: canSend ? 'pointer' : 'default',
              flexShrink: 0,
            }}
          >
            {sending ? t('compose.sending') : t('compose.send')}
          </button>
        </div>
      </div>
    </div>
  );
}
