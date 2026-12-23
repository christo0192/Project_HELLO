/**
 * Ask Hiku (M047 S5, design section 8): the chat page at `/ask-hiku` and `/ask-hiku/:conversationId`.
 *
 * Reached only through `HikuGate` (App.tsx): GET /api/me must say `hiku: true` for an interviewer or
 * admin, else the route is the not-found page and nothing here is loaded or requested.
 *
 * Layout (F1-F3): the chat list | the conversation | the progress panel (1280 px and wider). The progress
 * panel belongs to agent set-up only: it is drawn (and, on a narrower screen, its "Setup progress" button
 * and slide-over exist) only in a chat that is setting up an agent, so every other chat gives its width to
 * the conversation. Under 768 px one column: in a chat the list (and, for a set-up chat, the progress
 * panel) are slide-overs; on the home view the list sits under the starters (the phone's way into an
 * older chat). Between, the progress panel is a slide-over.
 *
 * Chats are named from their first message by the server; the chat's menu and each list row's menu rename
 * or delete it (delete hides the chat: its messages stay as the record of what Hiku did).
 *
 * Network (design 3.5, 8.3): opening a chat reads the chat, its progress and the chat list, plus the
 * health read (switch, sign-in and limit state, kept a minute). An idle chat asks nothing; the long-poll
 * runs only while a turn is queued or running (lib/hiku/queries.ts `useHikuEvents`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
// The report print view lives in this chunk (App.tsx loads it from here).
export { AskHikuReportPrintPage } from './AskHikuReportPrintPage';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { Button, ErrorPanel, InlineNotice, OverflowMenu, Skeleton, SlideOver, buttonClass } from '../components/design';
import type { NoticeTone } from '../components/design';
import { ChatList } from '../components/hiku/ChatList';
import { DeleteChatDialog, RenameChatDialog } from '../components/hiku/ChatDialogs';
import { Composer, type ComposerKind } from '../components/hiku/Composer';
import { HIKU_CHARACTER_TRANSITION, HikuHome } from '../components/hiku/HikuHome';
// M047 slice M mount points: attention list, memory, "My Hiku agents" (components/hiku/mine).
import { useHikuMine } from '../components/hiku/mine/useHikuMine';
import { HikuMineContext } from '../components/hiku/mine/MineCards';
import { MessageList, UserBubble } from '../components/hiku/MessageList';
import { ProgressPanel } from '../components/hiku/ProgressPanel';
import { WorkingRow, WorkingStatus, type WorkingRowProps } from '../components/hiku/WorkingRow';
import { ApiError } from '../lib/api-client';
import { actionFor, addOptimistic, emptyDetail, failOptimistic, turnActive } from '../lib/hiku/cache';
import { parseCard, parseConfirmCard, type ConfirmCardData } from '../lib/hiku/cards';
import { cleanLine } from '../lib/hiku/text';
import { UPLOAD_MAX_PER_CHAT, precheckUpload, uploadErrorText, uploadableFile } from '../lib/hiku/upload';
import { cancelUpload, refuseUpload, startUpload, useHikuUpload } from '../lib/hiku/uploads';
import type { HikuCachedDetail } from '../lib/hiku/cache';
import { HIKU_AGENT_MISSING, HIKU_COPY, HIKU_PICTURE_TEXT, HIKU_PICTURES_ONLY_BODY, HIKU_UPLOAD_TEXT, STICKY_REFUSALS } from '../lib/hiku/copy';
// M047 pasted pictures: the composer's drafts, their upload and the card a message carries.
import { refusesPictures, usePictureDrafts, type DraftPicture } from '../lib/hiku/picture-drafts';
import { PictureUploadError, reuploadPictures, uploadDraftPictures } from '../lib/hiku/picture-send';
import { parsePicturesCard, picturesCardOf, PICTURES_MESSAGE_MAX_BYTES } from '../lib/hiku/pictures';
import { saveDigestOptIn, useDigestOnOpen } from '../lib/hiku/digest';
import {
  activeTurnKey,
  afterSend,
  newClientMessageId,
  sendErrorText,
  useHikuAction,
  useHikuConversation,
  useHikuConversations,
  useHikuEvents,
  useHikuHealth,
  useHikuProgress,
  useHikuSend,
} from '../lib/hiku/queries';
import type { HikuConversationKind, HikuConversationListResponse, HikuHealthResponse, HikuPictureRef } from '../lib/hiku/types';
import { isSeriousText, isWaiting, plainReason } from '../lib/hiku/working';
import { queryKeys } from '../lib/query/keys';
import { useAppQueryClient, useQueryPrefix } from '../lib/query/scope';

function useMedia(query: string): boolean {
  const read = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false);
  const [matches, setMatches] = useState(read);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

interface Block {
  text: string;
  tone: NoticeTone;
}

/**
 * What stops new messages right now, from the health read (design 3.3, 3.6, 8.3; rulings R18, R24): the
 * switch, the halt, the Claude sign-in, the shared allowance (at or above its stop line, or on overage),
 * and this person's daily allowance. The API refuses the send for the same reasons; this only says so
 * before anyone types.
 */
export /** The header's small buttons reach the 44 px touch target on a touch screen, like the More menu beside them. */
const TOUCH = '[@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:px-4';

/** The newest card message, when it is a confirmation card still waiting for a decision; else null. */
function newestPendingCardMessage(detail: HikuCachedDetail | null): string | null {
  if (!detail) return null;
  for (let i = detail.messages.length - 1; i >= 0; i -= 1) {
    const m = detail.messages[i];
    if (m.kind !== 'card' || !m.card) continue;
    const card = parseConfirmCard(m.card);
    if (!card) return null;
    const state = actionFor(detail, card.id)?.state ?? card.state;
    return state === 'pending' ? m.id : null;
  }
  return null;
}

/** When the running turn began, if the chat read says and it is believable (a reload mid-wait keeps its seconds). */
function turnStartMs(detail: HikuCachedDetail | null): number | null {
  if (!detail?.turn || !turnActive(detail)) return null;
  const at = Date.parse(detail.turn.created_at ?? '');
  const now = Date.now();
  return Number.isFinite(at) && at <= now && now - at < 10 * 60_000 ? at : null;
}

function blockFromHealth(health: HikuHealthResponse | undefined): Block | null {
  if (!health) return null;
  if (!health.enabled || health.halted) return { text: HIKU_COPY.switchedOff, tone: 'neutral' };
  if (health.login_state === 'expired') return { text: HIKU_COPY.loginExpired, tone: 'danger' };
  if (health.login_state === 'model_unavailable') return { text: HIKU_COPY.modelUnavailable, tone: 'danger' };
  const allowance = health.allowance;
  if (
    health.login_state === 'limited' ||
    allowance?.using_overage === true ||
    (typeof allowance?.utilization === 'number' && allowance.utilization >= allowance.stop_at)
  ) {
    return { text: HIKU_COPY.usageLimit, tone: 'warning' };
  }
  const today = health.today;
  // Calibration slice 2: the continuous engine counts USD only (a question is one model run, not a step).
  const outOfBudget = today && (today.counts === 'usd_only'
    ? today.usd_used + (today.usd_needed_to_start ?? 0) > today.usd_limit + 1e-9
    : (today.steps_limit !== null && today.steps_used >= today.steps_limit) || today.usd_used >= today.usd_limit);
  if (outOfBudget) {
    return { text: HIKU_COPY.userDailyLimit, tone: 'warning' };
  }
  return null;
}

const KIND_SUBTITLE: Partial<Record<HikuConversationKind, string>> = {
  setup_christy: HIKU_COPY.chipChristy,
  setup_lexy: HIKU_COPY.chipLexy,
};

function BlockNotice({ block }: { block: Block }) {
  return (
    <InlineNotice tone={block.tone} role="status" className="mb-3">
      {block.text}
    </InlineNotice>
  );
}

export function AskHikuPage() {
  const params = useParams();
  const conversationId = params.conversationId ?? null;
  const navigate = useNavigate();
  const cache = useAppQueryClient();
  const prefix = useQueryPrefix();

  const narrow = useMedia('(max-width: 767px)');
  const panelInline = useMedia('(min-width: 1280px)');

  const list = useHikuConversations(cache);
  const detailQuery = useHikuConversation(conversationId, cache);
  const health = useHikuHealth(cache);

  const detail: HikuCachedDetail | null = detailQuery.data ?? null;
  const active = turnActive(detail);
  const turnKey = activeTurnKey(detail);

  const [text, setText] = useState('');
  const [kind, setKind] = useState<ComposerKind>(null);
  const [sending, setSending] = useState(false);
  const [homeError, setHomeError] = useState<string | null>(null);
  const [stickyRefusal, setStickyRefusal] = useState<string | null>(null);
  const [focusActionId, setFocusActionId] = useState<string | null>(null);
  const [chatsOpen, setChatsOpen] = useState(false);
  // The working row (R70): a new chat being made from the home view (its first message, shown at once),
  // a Confirm or Not yet press still on its way, the confirmation turn it started, and a Stop pressed.
  const [starting, setStarting] = useState<{ text: string; kind: ComposerKind } | null>(null);
  // Per chat (a press in one chat never shows a wait in another): the press still on its way, which
  // button it was (only a real Confirm says "Checking that it went through"), and the turn it started.
  const [decisions, setDecisions] = useState<Record<string, { pressed: boolean; which: 'confirm' | 'decline'; turnId: string | null }>>({});
  const [stoppingTurnId, setStoppingTurnId] = useState<string | null>(null);
  const [stopFailed, setStopFailed] = useState<string | null>(null);
  const openChat = useRef<string | null>(conversationId);
  openChat.current = conversationId;
  const [progressOpen, setProgressOpen] = useState(false);
  // Rename or delete, aimed at one chat (the open one from its header, or any from its row in the list).
  const [chatAction, setChatAction] = useState<{ kind: 'rename' | 'delete'; id: string; title: string } | null>(null);
  const [actionSaid, setActionSaid] = useState('');
  const actionReturnRef = useRef<HTMLElement | null>(null);
  const listSearchRef = useRef<HTMLInputElement | null>(null);
  // The JD upload (setup slice): THIS chat's upload state (lib/hiku/uploads.ts keeps it per chat, so it
  // neither follows the person into another chat nor is lost when they come back).
  const upload = useHikuUpload(conversationId);
  // M047 pasted pictures: the pictures waiting in the composer (up to 4), uploaded when the message is sent.
  const drafts = usePictureDrafts();
  // HIKU_PICTURES_ENABLED: the health read says whether the composer offers pictures at all.
  const composerPictures = health.data?.pictures_available !== true ? undefined : {
    items: drafts.items,
    onAdd: drafts.add,
    onRemove: (key: string) => removePicture(key),
    error: drafts.error,
    announcement: drafts.announcement,
  };
  // The per-chat morning digest (S7, lib/hiku/digest.ts): the switch in the chat's menu (shown only when
  // the health read says the digest exists here; its state is the chat read's), and one request for
  // today's digest when a chat whose switch is on is opened.
  const digestAvailable = health.data?.digest_available === true;
  const digestOptIn = detail?.conversation.digest_opt_in === true;
  const [digestError, setDigestError] = useState<string | null>(null);
  const [digestSaving, setDigestSaving] = useState(false);
  const [digestSaid, setDigestSaid] = useState('');
  const chatActive = detail?.conversation.status === 'active';

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const chatsButtonRef = useRef<HTMLButtonElement | null>(null);
  const progressButtonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLButtonElement | null>(null);

  const detailKey = useMemo(() => queryKeys.hikuConversation(prefix, conversationId ?? ''), [prefix, conversationId]);

  const onCardArrived = useCallback(() => {
    const held = cache.client.getQueryData<HikuCachedDetail>(detailKey);
    for (const m of [...(held?.messages ?? [])].reverse()) {
      const card = m.kind === 'card' ? parseConfirmCard(m.card) : null;
      if (card) {
        setFocusActionId(card.id);
        return;
      }
    }
  }, [cache, detailKey]);

  const events = useHikuEvents(conversationId, cache, { turnKey, onCardArrived });
  const sender = useHikuSend(conversationId, cache);
  // M047 slice M mount point.
  const mine = useHikuMine({ conversationId: conversationId ?? null, text, onText: setText, menuRef });
  const agentsOn = (health.data?.capabilities_on ?? []).includes('user_agents');
  const actions = useHikuAction(conversationId, cache);

  const readChat = useCallback(() => {
    void cache.client.invalidateQueries({ queryKey: detailKey, exact: true });
  }, [cache, detailKey]);
  useDigestOnOpen(conversationId, chatActive && digestAvailable, digestOptIn, readChat);

  const toggleDigest = async () => {
    const id = conversationId;
    if (!id || digestSaving) return;
    setDigestError(null);
    setDigestSaid('');
    setDigestSaving(true);
    const result = await saveDigestOptIn(id, !digestOptIn);
    setDigestSaving(false);
    if (result.ok) {
      // The server's answer is the truth: write it where the page reads the switch (the chat and the list).
      cache.client.setQueryData<HikuCachedDetail>(queryKeys.hikuConversation(prefix, id), (held) =>
        held ? { ...held, conversation: { ...held.conversation, digest_opt_in: result.optIn } } : held,
      );
      cache.client.setQueryData<HikuConversationListResponse>(queryKeys.hikuConversations(prefix), (held) =>
        held ? { ...held, conversations: held.conversations.map((c) => (c.id === id ? { ...c, digest_opt_in: result.optIn } : c)) } : held,
      );
      setDigestSaid(result.optIn ? HIKU_COPY.digestOn : HIKU_COPY.digestOff);
      return;
    }
    const apiError = result.error instanceof ApiError ? result.error : null;
    // A 404: the digest is not (or no longer) on this server; read health again so the menu follows.
    if (apiError?.status === 404) void cache.client.invalidateQueries({ queryKey: queryKeys.hikuHealth(prefix), exact: true });
    // A 404 may also be a chat deleted elsewhere: read it again, so its "not available" state shows.
    if (apiError?.status === 404) void cache.client.invalidateQueries({ queryKey: detailKey, exact: true });
    setDigestError(HIKU_COPY.digestSaveFailed);
  };

  const block = useMemo(() => {
    const fromHealth = blockFromHealth(health.data);
    if (fromHealth) return fromHealth;
    return stickyRefusal ? { text: stickyRefusal, tone: 'warning' as NoticeTone } : null;
  }, [health.data, stickyRefusal]);

  // Keep the newest message in view, except a pending confirmation card (review M1): when the newest
  // card asks for a decision (it just arrived, or the chat was opened or reloaded with it), its START is
  // brought into view, so the line saying who is called or what stops is read before the buttons; then
  // its heading takes focus (without scrolling) unless the person is already somewhere else on the page.
  const messageCount = detail?.messages.length ?? 0;
  const latestDetail = useRef(detail);
  useEffect(() => {
    latestDetail.current = detail;
  });
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const pendingMessageId = newestPendingCardMessage(latestDetail.current);
    const card = pendingMessageId
      ? el.querySelector<HTMLElement>(`[data-hiku-message-id="${CSS.escape(pendingMessageId)}"] [data-hiku-card="confirm"]`)
      : null;
    if (!card) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    el.scrollTop += card.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    // A short window scrolls the page too (the chat area has a fixed height there): bring the chat area
    // itself into view, below the sticky top bar (its scroll margin).
    const box = el.getBoundingClientRect();
    if (box.top < 0 || box.bottom > window.innerHeight) el.scrollIntoView?.({ block: 'start' });
    const heading = card.querySelector<HTMLElement>('h3');
    const elsewhere = document.activeElement && document.activeElement !== document.body && document.activeElement !== heading;
    if (heading && !elsewhere) heading.focus({ preventScroll: true });
  }, [messageCount, conversationId]);

  const focusComposer = () => requestAnimationFrame(() => textareaRef.current?.focus());
  // After a send: back to the box on the next frame, unless a card that still asks for a decision has focus
  // (the reply's card arrived before that frame). A card the send put aside does not keep it: the person
  // goes on typing.
  const focusComposerAfterSend = () =>
    requestAnimationFrame(() => {
      if (document.activeElement?.closest('[data-hiku-card="confirm"][data-hiku-card-state="pending"]')) return;
      textareaRef.current?.focus();
    });

  const noteRefusal = (error: unknown) => {
    if (error instanceof ApiError && error.code && STICKY_REFUSALS.has(error.code)) {
      setStickyRefusal(sendErrorText(error));
    }
  };

  /** The composer's pictures that go with this send, as long as the whole fits in one message; else null (said under the thumbnails). */
  const picturesToSend = (): DraftPicture[] | null => {
    const picked = drafts.ready();
    if (picked.reduce((n, d) => n + (d.file?.size ?? 0), 0) > PICTURES_MESSAGE_MAX_BYTES) {
      drafts.setError(HIKU_PICTURE_TEXT.tooMuch);
      return null;
    }
    return picked;
  };

  /** Take back a picture that was uploaded and is not going to be sent (best effort: the server drops it after an hour anyway). */
  const forgetPicture = (draft: DraftPicture | undefined) => {
    if (draft?.uploaded) void api.hikuDeletePicture(draft.uploaded.conversationId, draft.uploaded.ref.id).catch(() => undefined);
  };
  const removePicture = (key: string) => {
    forgetPicture(drafts.items.find((d) => d.key === key));
    drafts.remove(key);
  };

  /**
   * A message in an open chat. `retry` is an earlier message of this chat sent again: its pictures are fetched (the
   * browser still holds them, or the server answers), uploaded as new ones, and sent; if one is gone, nothing is sent and
   * the page says so. The composer's own pictures are not touched by a retry.
   */
  const sendInChat = async (value: string, retry?: readonly HikuPictureRef[]) => {
    const picked = retry === undefined ? picturesToSend() : [];
    if (picked === null) return;
    setText('');
    setSending(true);
    try {
      let refs: readonly HikuPictureRef[] = [];
      if (retry !== undefined && retry.length > 0 && conversationId) {
        try {
          refs = await reuploadPictures(conversationId, retry);
        } catch (error) {
          drafts.setError(error instanceof PictureUploadError ? error.text : HIKU_PICTURE_TEXT.failed);
          setText(value);
          return;
        }
      } else if (picked.length > 0 && conversationId) {
        // Pictures first (each is uploaded into this chat), then the message that names them. A refused upload keeps
        // the text and every picture where they were, with the reason under the thumbnails.
        try {
          refs = await uploadDraftPictures(conversationId, picked, drafts.markUploaded);
        } catch (error) {
          drafts.setError(error instanceof PictureUploadError ? error.text : HIKU_PICTURE_TEXT.failed);
          setText(value);
          return;
        }
      }
      try {
        await sender.send(value, refs);
        if (retry === undefined) drafts.clear();
      } catch (error) {
        if (refs.length > 0 && refusesPictures(error)) {
          // The server refused the pictures themselves: no Retry could ever work. The text and the pictures stay in the
          // composer (to be uploaded again), with the server's sentence.
          noteRefusal(error);
          if (retry === undefined) {
            drafts.setError(sendErrorText(error));
            drafts.forgetUploads();
            setText(value);
          } else {
            drafts.setError(sendErrorText(error));
          }
        } else {
          // Retryable: the failed message in the log carries the pictures (already uploaded); the composer lets go.
          if (retry === undefined) drafts.clear();
          throw error;
        }
      }
      // The server names a new chat from its first message, just after it answers: read it again so the title
      // and the list show the name.
      if (cleanLine(detail?.conversation.title ?? '') === HIKU_COPY.newChatTitle && conversationId) {
        void cache.client.invalidateQueries({ queryKey: detailKey, exact: true });
        void cache.client.invalidateQueries({ queryKey: queryKeys.hikuConversations(prefix), exact: true });
      }
    } catch (error) {
      noteRefusal(error);
    } finally {
      setSending(false);
      focusComposerAfterSend();
    }
  };

  /** The first message: make the chat, send into it, then open it. */
  const startChat = async (value: string) => {
    setSending(true);
    setHomeError(null);
    // M047 pasted pictures: the ones ready now go into the new chat once it exists, before the message that names them.
    const picked = picturesToSend();
    if (picked === null) {
      setSending(false);
      return;
    }
    // The character shrinks into the new chat's waiting row (a View Transition where the browser has
    // one and motion is allowed; otherwise the row simply appears).
    // Never after the chat has opened (a transition's update runs a frame later).
    let over = false;
    const begin = () => {
      if (!over && !openChat.current) setStarting({ text: value !== '' ? value : HIKU_PICTURE_TEXT.startingLabel(picked.length), kind });
    };
    type Transition = { ready?: Promise<unknown>; finished?: Promise<unknown>; updateCallbackDone?: Promise<unknown> };
    const doc = document as Document & { startViewTransition?: (update: () => void) => Transition };
    const still = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof doc.startViewTransition === 'function' && !still) {
      // A moment for the points to shoot out, then the character shrinks into the row.
      window.setTimeout(() => {
        // The chat opened (or the start ended) meanwhile: no movement into a row that will not be there.
        if (over || openChat.current) return;
        try {
          const transition = doc.startViewTransition?.(() => flushSync(begin));
          // A skipped transition (another one started, the tab hid) only skips the movement.
          for (const done of [transition?.ready, transition?.finished, transition?.updateCallbackDone]) done?.catch(() => undefined);
        } catch {
          begin();
        }
      }, 220);
    } else begin();
    let created: string | null = null;
    try {
      const { conversation } = await api.hikuCreateConversation(kind ? { kind } : {});
      created = conversation.id;
      // M047 slice M mount point: the agent picked on the home page answers in the new chat. If it could not
      // be set, nothing is sent: the chat opens with the text kept and the failure shown (review N6).
      if (!(await mine.applyTo(conversation.id))) {
        over = true;
        void cache.client.invalidateQueries({ queryKey: queryKeys.hikuConversations(prefix), exact: true });
        navigate(`/ask-hiku/${encodeURIComponent(conversation.id)}`);
        return;
      }
      const key = queryKeys.hikuConversation(prefix, conversation.id);
      const seed = emptyDetail(conversation);
      const clientMessageId = newClientMessageId();
      let refs: HikuPictureRef[] = [];
      if (picked.length > 0) {
        try {
          refs = await uploadDraftPictures(conversation.id, picked, drafts.markUploaded);
        } catch (error) {
          // The chat is made; the pictures that did upload stay on their thumbnails. Nothing is sent: the text and the
          // pictures wait in the open chat, with the reason shown.
          drafts.setError(error instanceof PictureUploadError ? error.text : HIKU_PICTURE_TEXT.failed);
          over = true;
          void cache.client.invalidateQueries({ queryKey: queryKeys.hikuConversations(prefix), exact: true });
          navigate(`/ask-hiku/${encodeURIComponent(conversation.id)}`);
          return;
        }
      }
      const pictureCard = refs.length > 0 ? picturesCardOf(refs) : null;
      const shown = value === '' && pictureCard ? HIKU_PICTURES_ONLY_BODY : value;
      try {
        const answer = await api.hikuSendMessage(conversation.id, {
          client_message_id: clientMessageId,
          ...(value !== '' ? { text: value } : {}),
          ...(refs.length > 0 ? { picture_ids: refs.map((r) => r.id) } : {}),
        });
        const now = new Date().toISOString();
        cache.client.setQueryData<HikuCachedDetail>(key, afterSend(addOptimistic(seed, clientMessageId, shown, now, pictureCard), clientMessageId, answer));
        if (refs.length > 0) drafts.clear();
      } catch (error) {
        noteRefusal(error);
        if (refs.length > 0 && refusesPictures(error)) {
          // The pictures themselves were refused: no Retry could work. The chat opens empty, the text and the pictures stay
          // in the composer (to be uploaded again) with the server's sentence.
          drafts.setError(sendErrorText(error));
          drafts.forgetUploads();
          over = true;
          void cache.client.invalidateQueries({ queryKey: queryKeys.hikuConversations(prefix), exact: true });
          navigate(`/ask-hiku/${encodeURIComponent(conversation.id)}`);
          return;
        }
        const now = new Date().toISOString();
        cache.client.setQueryData<HikuCachedDetail>(key, failOptimistic(addOptimistic(seed, clientMessageId, shown, now, pictureCard), clientMessageId, sendErrorText(error)));
        if (refs.length > 0) drafts.clear();
      }
      void cache.client.invalidateQueries({ queryKey: queryKeys.hikuConversations(prefix), exact: true });
      setText('');
      setKind(null);
      over = true;
      navigate(`/ask-hiku/${encodeURIComponent(conversation.id)}`);
    } catch (error) {
      over = true;
      if (!created) {
        setStarting(null);
        noteRefusal(error);
        // The API's own words (too many chats) or the design's for its code; never the first-person line.
        const words = sendErrorText(error);
        setHomeError(words === HIKU_COPY.wentWrong ? HIKU_COPY.createFailed : words);
      } else {
        // Made but not opened: never leave the "being made" view up with nothing behind it.
        setStarting(null);
      }
    } finally {
      setSending(false);
    }
  };

  // The new chat's view takes over from the "being made" view only once its address is open: the
  // router's navigation is a transition, so clearing it with the send would leave a moment with no
  // wait at all (the row would restart and the status region would speak twice).
  useEffect(() => {
    if (conversationId) setStarting(null);
  }, [conversationId]);

  const onPrefill = (value: string) => {
    setText(value);
    focusComposer();
  };

  const retryLast = useMemo(() => {
    const lastUser = [...(detail?.messages ?? [])].reverse().find((m) => m.author === 'user' && !m.local);
    if (!lastUser?.body || active || block) return null;
    // M047 pasted pictures: a message that carried pictures is sent again with the same pictures (a new copy of each
    // is not needed: they are already in this chat).
    const pictures = parsePicturesCard(lastUser.card);
    const body = pictures.length > 0 && lastUser.body === HIKU_PICTURES_ONLY_BODY ? '' : lastUser.body;
    return () => void sendInChat(body, pictures);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, active, block]);

  const hasPendingCard = useMemo(
    () =>
      (detail?.messages ?? []).some((m) => {
        const card = m.kind === 'card' ? parseConfirmCard(m.card) : null;
        return card ? (actionFor(detail, card.id)?.state ?? card.state) === 'pending' : false;
      }),
    [detail],
  );

  const cancelTurn = async () => {
    const turnId = detail?.turn?.id;
    if (!turnId) return;
    setStopFailed(null);
    setStoppingTurnId(turnId);
    try {
      // 202 `{cancel_requested}`: the turn stops between steps and the poll reports how it ended.
      await api.hikuCancelTurn(turnId);
    } catch (error) {
      // 409 `turn_not_active`: it already ended; the poll says how. Anything else: the stop did not
      // go through and the turn runs on, so the row goes back to working and Stop can be pressed again.
      if (error instanceof ApiError && error.status === 409) return;
      setStoppingTurnId((held) => (held === turnId ? null : held));
      setStopFailed(turnId);
    }
  };

  /**
   * Confirm and Not yet: the working row shows at once (plain words), and stays plain for the
   * confirmation turn the decision starts (its id is in the chat once the answer is written).
   */
  const decide = async (which: 'confirm' | 'decline', run: () => ReturnType<typeof actions.confirm>) => {
    const chat = conversationId;
    if (!chat) return run();
    const key = detailKey;
    setDecisions((all) => ({ ...all, [chat]: { pressed: true, which, turnId: all[chat]?.turnId ?? null } }));
    try {
      return await run();
    } finally {
      const held = cache.client.getQueryData<HikuCachedDetail>(key);
      const turnId = held?.turn && turnActive(held) ? held.turn.id : null;
      setDecisions((all) => ({ ...all, [chat]: { pressed: false, which, turnId: turnId ?? all[chat]?.turnId ?? null } }));
    }
  };
  const onConfirm = (card: ConfirmCardData) => decide('confirm', () => actions.confirm(card, card.preview_hash));
  const onDecline = (card: ConfirmCardData) => decide('decline', () => actions.decline(card));

  // Chats that are gone for this person whose held reads are still to be dropped. A chat on screen keeps its
  // reads until the page has left it: dropping them under a mounted page makes the page read the chat again.
  const forgotten = useRef(new Set<string>());
  const dropForgottenReads = () => {
    for (const id of [...forgotten.current]) {
      if (id === openChat.current) continue;
      cache.client.removeQueries({ queryKey: queryKeys.hikuConversation(prefix, id), exact: true });
      cache.client.removeQueries({ queryKey: queryKeys.hikuProgress(prefix, id), exact: true });
      forgotten.current.delete(id);
    }
  };
  // Once the page has moved off a deleted chat its reads go, and nothing asks for that chat again.
  useEffect(() => {
    dropForgottenReads();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId]);

  /** A chat is gone for this person (deleted here or elsewhere): out of the list, its reads stopped and dropped. */
  const forgetChat = (id: string) => {
    cache.client.setQueryData<HikuConversationListResponse>(queryKeys.hikuConversations(prefix), (held) =>
      held ? { ...held, conversations: held.conversations.filter((c) => c.id !== id) } : held,
    );
    // Any read of it still on its way is cancelled; the page asks for nothing of it from here on.
    void cache.client.cancelQueries({ queryKey: queryKeys.hikuConversation(prefix, id), exact: true });
    void cache.client.cancelQueries({ queryKey: queryKeys.hikuProgress(prefix, id), exact: true });
    forgotten.current.add(id);
    dropForgottenReads();
  };

  /**
   * Delete a chat (the server hides it). 409 while Hiku is answering in it or a card waits: the server's words
   * are shown in the dialog. A 404 means it is already gone, which is what was asked for. Resolves to the
   * words to show when it did not work, or null.
   */
  const deleteChat = async (): Promise<string | null> => {
    const target = chatAction;
    if (!target || target.kind !== 'delete') return null;
    try {
      await api.hikuDeleteConversation(target.id);
    } catch (error) {
      // Already gone is what was asked for, but only when the server says "not found" (a 404 without that code
      // is Hiku being switched off, which deleted nothing).
      if (!(error instanceof ApiError && error.status === 404 && error.code === 'not_found')) {
        const words = error instanceof ApiError && error.code && !/^\d{3}\b/.test(error.message) ? error.message.trim() : null;
        return words || HIKU_COPY.deleteFailed;
      }
    }
    forgetChat(target.id);
    setChatAction(null);
    setActionSaid(HIKU_COPY.chatDeleted);
    if (target.id === openChat.current) {
      setChatsOpen(false);
      navigate('/ask-hiku');
      focusComposer();
    } else {
      // The row that had focus is gone: the list's search box is the nearest place.
      requestAnimationFrame(() => listSearchRef.current?.focus());
    }
    return null;
  };

  /** Rename a chat. Resolves to the words to show when it did not work, or null. */
  const renameChat = async (title: string): Promise<string | null> => {
    const target = chatAction;
    if (!target || target.kind !== 'rename') return null;
    try {
      const { conversation } = await api.hikuRenameConversation(target.id, title);
      const next = conversation.title;
      cache.client.setQueryData<HikuConversationListResponse>(queryKeys.hikuConversations(prefix), (held) =>
        held ? { ...held, conversations: held.conversations.map((c) => (c.id === target.id ? { ...c, title: next } : c)) } : held,
      );
      cache.client.setQueryData<HikuCachedDetail>(queryKeys.hikuConversation(prefix, target.id), (held) =>
        held ? { ...held, conversation: { ...held.conversation, title: next } } : held,
      );
      setChatAction(null);
      setActionSaid(HIKU_COPY.chatRenamed);
      return null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        // Deleted elsewhere meanwhile: it is gone, so leave it.
        forgetChat(target.id);
        setChatAction(null);
        if (target.id === openChat.current) {
          setChatsOpen(false);
          navigate('/ask-hiku');
        }
        return null;
      }
      return HIKU_COPY.renameFailed;
    }
  };

  const askRename = (id: string, current: string, trigger: HTMLElement) => {
    actionReturnRef.current = trigger;
    setActionSaid('');
    setChatAction({ kind: 'rename', id, title: current });
  };
  const askDelete = (id: string, current: string, trigger: HTMLElement) => {
    actionReturnRef.current = trigger;
    setActionSaid('');
    setChatAction({ kind: 'delete', id, title: current });
  };

  const newChat = () => {
    setStarting(null);
    setChatsOpen(false);
    setText('');
    setKind(null);
    navigate('/ask-hiku');
    focusComposer();
  };

  const conversations = list.data?.conversations ?? null;
  const summary = conversations?.find((c) => c.id === conversationId) ?? null;
  const title = cleanLine(detail?.conversation.title ?? summary?.title ?? '');
  // The right panel is for agent set-up only. A chat is setting one up from its first moment when it was
  // started as a Christy or Lexy set-up (its kind), and in any chat from the moment the server links an agent
  // to it (`role_id`, on the chat or on the list, which is read again when a reply ends). Both stay true for
  // the life of the chat; nothing is guessed from the words typed, and while nothing is known yet the panel is
  // simply not there (it never flickers on for a chat that turns out not to be a set-up). Never beside the
  // "not available" state. The progress read is made only for a chat that is setting up an agent.
  const chatKind = detail?.conversation.kind ?? summary?.kind ?? null;
  // A chat deleted elsewhere answers 404 to the chat read: the page shows that and nothing else of the chat.
  const chatGone = Boolean(conversationId) && detailQuery.error instanceof ApiError && detailQuery.error.status === 404;
  const settingUpAgent =
    Boolean(conversationId) &&
    !chatGone &&
    (chatKind === 'setup_christy' || chatKind === 'setup_lexy' || Boolean(detail?.conversation.role_id || summary?.role_id));
  const progressQuery = useHikuProgress(settingUpAgent ? conversationId : null, cache);
  const subtitle = detail?.conversation.subtitle?.trim() || KIND_SUBTITLE[detail?.conversation.kind ?? summary?.kind ?? 'other'] || null;
  // The chat's agent (the conversation view, else the progress read); no link when the server says the
  // agent is gone. One "Open in Agents" for the page: the header's.
  const agentMissing = progressQuery.data?.progress_detail?.role_and_jd === HIKU_AGENT_MISSING;
  const roleId = agentMissing ? null : (detail?.conversation.role_id ?? progressQuery.data?.role_id ?? null);

  // The working row (R70): up from the moment a message is sent until the turn ends; a lost connection,
  // a refusal, a failure or the end of the turn takes it away at once.
  const here = conversationId ? decisions[conversationId] : undefined;
  const confirmPressed = here?.pressed === true;
  const chatWaiting = Boolean(conversationId) && isWaiting(detail, { confirmPressed, lostTouch: events.lostTouch });
  const homeWaiting = !conversationId && starting !== null;
  const waiting = chatWaiting || homeWaiting;
  // When this wait began: kept from the home view into the new chat, started again in another chat.
  const waitStart = useRef<{ chat: string | null; at: number } | null>(null);
  if (!waiting) waitStart.current = null;
  else if (waitStart.current === null || (waitStart.current.chat !== null && waitStart.current.chat !== conversationId)) {
    waitStart.current = { chat: conversationId, at: turnStartMs(detail) ?? Date.now() };
  } else waitStart.current.chat = conversationId;
  const wait: WorkingRowProps | null =
    waiting && waitStart.current !== null
      ? {
          startedAt: waitStart.current.at,
          status: chatWaiting && active ? (detail?.status ?? null) : null,
          plain: homeWaiting ? (isSeriousText(starting?.text) ? 'serious' : null) : plainReason(detail, { confirmPressed, confirmTurnId: here?.turnId ?? null, decision: here?.which }),
          stopping: Boolean(active && detail?.turn && detail.turn.id === stoppingTurnId),
          canStop: Boolean(active && detail?.turn),
        }
      : null;
  const workingRow = wait ? <WorkingRow {...wait} transitionName={homeWaiting ? HIKU_CHARACTER_TRANSITION : undefined} /> : null;

  // The row comes into view when it appears (unless a confirmation card waits for a decision: then the
  // card's own rule above holds and nothing moves).
  const rowShown = wait !== null;
  useEffect(() => {
    if (!rowShown) return;
    const el = scrollerRef.current;
    if (!el || newestPendingCardMessage(latestDetail.current)) return;
    const row = el.querySelector<HTMLElement>('[data-hiku-working]');
    if (!row) return;
    const over = row.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom + 12;
    if (over > 0) el.scrollTop += over;
  }, [rowShown, conversationId]);

  const chatList = (
    <ChatList
      conversations={conversations}
      loading={list.isLoading}
      error={list.isError}
      onRetry={() => void list.refetch()}
      activeId={conversationId}
      onNewChat={newChat}
      onNavigate={() => setChatsOpen(false)}
      onRename={(c, trigger) => askRename(c.id, cleanLine(c.title), trigger)}
      onDelete={(c, trigger) => askDelete(c.id, cleanLine(c.title), trigger)}
      searchRef={listSearchRef}
    />
  );
  const progressPanel = <ProgressPanel progress={progressQuery.data ?? null} loading={progressQuery.isLoading} />;

  // Files already in this chat: the attachment notices in the loaded chat (the server allows 3).
  const attachmentCount = (detail?.messages ?? []).filter((m) => parseCard(m.card)?.kind === 'attachment').length;
  const attachReason = block
    ? block.text
    : attachmentCount >= UPLOAD_MAX_PER_CHAT
      ? HIKU_UPLOAD_TEXT.tooMany
      : active
        ? HIKU_UPLOAD_TEXT.waitForReply
        : null;

  /**
   * Check, then upload into THIS chat. However it ends (a file stored, a refusal, a Cancel after the
   * server already stored it) the chat, its progress and the list are read once, so the server's notice
   * shows and counts toward the cap. Focus is moved by the attach control only (it never leaves another
   * control or another chat).
   */
  const attachFile = (file: File) => {
    const id = conversationId;
    if (!id) return;
    const refused = precheckUpload(file);
    if (refused) {
      refuseUpload(id, refused);
      return;
    }
    const { client } = cache;
    startUpload({
      conversationId: id,
      name: cleanLine(file.name) || file.name,
      send: (signal) => api.hikuUploadAttachment(id, uploadableFile(file), signal),
      errorText: uploadErrorText,
      nameOf: (answer) => cleanLine(answer.attachment?.filename ?? ''),
      onSettled: () => {
        void client.invalidateQueries({ queryKey: queryKeys.hikuConversation(prefix, id), exact: true });
        void client.invalidateQueries({ queryKey: queryKeys.hikuProgress(prefix, id), exact: true });
        void client.invalidateQueries({ queryKey: queryKeys.hikuConversations(prefix), exact: true });
      },
    });
  };
  const blockNotice = block ? <BlockNotice block={block} /> : null;

  return (
    // A short window (a phone on its side, 200-400% zoom): the chat's own height would leave the messages
    // no room at all, so the page grows instead, the messages keep a fixed area and the page scrolls.
    <div className="flex h-[calc(100dvh-4.5rem-2px)] min-h-[420px] overflow-hidden rounded-sheet lg:h-[calc(100vh/var(--app-zoom,1)-1rem-2px)] [@media(max-height:560px)]:h-auto [@media(max-height:560px)]:overflow-visible">
      <WorkingStatus wait={wait} />
      {!narrow && <div className="flex w-[300px] shrink-0 flex-col border-r border-line-strong bg-surface-secondary">{chatList}</div>}

      <div className="flex min-w-0 flex-1 flex-col">
        {conversationId && chatGone ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center" data-hiku-chat-gone="">
            <h1 className="text-section text-ink">{HIKU_COPY.chatGoneTitle}</h1>
            <p className="max-w-sm text-sm text-ink-secondary">{HIKU_COPY.chatGoneBody}</p>
            <Button variant="primary" onClick={newChat}>
              {HIKU_COPY.startNewChat}
            </Button>
          </div>
        ) : conversationId ? (
          <>
            {/* Under 768 px the title has a row of its own, so it is read, not cut to "Senio…" by the buttons. */}
            <header className="flex flex-wrap items-start gap-3 border-b border-line-strong px-4 py-3 sm:px-8">
              <div className="min-w-0 basis-full md:flex-1 md:basis-0" data-hiku-chat-title="">
                {/* The rename button sits beside the title when there is room and under it when there is not: it never shortens the title. */}
                <div className="flex min-w-0 flex-wrap items-center gap-x-1.5">
                  <h1 dir="auto" className="min-w-0 max-w-full truncate text-section text-ink">{title || ' '}</h1>
                  {detail && (
                    <button
                      type="button"
                      onClick={(e) => askRename(detail.conversation.id, title, e.currentTarget)}
                      className="shrink-0 rounded-control px-1.5 py-0.5 text-label font-medium text-ink-secondary underline underline-offset-2 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
                    >
                      {HIKU_COPY.renameChat}
                    </button>
                  )}
                </div>
                {subtitle && <p className="truncate text-label text-ink-secondary">{subtitle}</p>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {!narrow && mine.buttons}
                {narrow && (
                  <Button ref={chatsButtonRef} size="sm" className={TOUCH} onClick={() => setChatsOpen(true)}>
                    {HIKU_COPY.chatsButton}
                  </Button>
                )}
                {settingUpAgent && !panelInline && (
                  <Button ref={progressButtonRef} size="sm" className={TOUCH} onClick={() => setProgressOpen(true)}>
                    {HIKU_COPY.progressHeading}
                  </Button>
                )}
                {roleId && (
                  <Link to="/roles" className={buttonClass('secondary', 'sm', TOUCH)}>
                    {HIKU_COPY.openInAgents}
                  </Link>
                )}
                {detail && (
                  <OverflowMenu
                    ref={menuRef}
                    label={`${HIKU_COPY.moreActions} for ${title || 'this chat'}`}
                    align="end"
                    items={[
                      ...(chatActive && digestAvailable
                        ? [
                            {
                              key: 'digest',
                              label: HIKU_COPY.morningDigest,
                              checked: digestOptIn,
                              onSelect: () => void toggleDigest(),
                            },
                          ]
                        : []),
                      // M047 slice M mount point: on a phone, Memory and My Hiku agents live in this menu.
                      ...(narrow ? mine.menuItems : []),
                      {
                        key: 'rename',
                        label: HIKU_COPY.renameChat,
                        haspopup: 'dialog',
                        onSelect: (trigger) => askRename(detail.conversation.id, title, trigger),
                      },
                      {
                        key: 'delete',
                        label: HIKU_COPY.deleteChat,
                        haspopup: 'dialog',
                        tone: 'danger',
                        onSelect: (trigger) => askDelete(detail.conversation.id, title, trigger),
                      },
                    ]}
                  />
                )}
              </div>
            </header>
            {/* Says the saved state of the digest switch (the menu has closed by then). */}
            <p role="status" className="sr-only" data-hiku-digest-status="">
              {digestSaid}
            </p>
            {digestError && (
              <div className="border-b border-line px-4 py-2 sm:px-8">
                <InlineNotice tone="danger" role="alert">
                  {digestError}
                </InlineNotice>
              </div>
            )}

            {/* Focusable, so a keyboard can scroll a long chat (a chat of plain text has nothing else to focus). */}
            <div
              ref={scrollerRef}
              data-hiku-scroller=""
              role="region"
              aria-label={HIKU_COPY.messagesRegion}
              tabIndex={0}
              className="min-h-0 flex-1 scroll-mt-16 overflow-y-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink [@media(max-height:560px)]:h-[16rem] [@media(max-height:560px)]:flex-none"
            >
              <div className="mx-auto w-full max-w-[860px] px-4 py-6 sm:px-8">
                {detail ? (
                  <HikuMineContext.Provider value={mine.context}>
                  <MessageList
                    key={conversationId}
                    liveMark={!wait}
                    detail={detail}
                    focusActionId={focusActionId}
                    onConfirm={onConfirm}
                    onDecline={onDecline}
                    onCardExpired={actions.expired}
                    onPrefill={onPrefill}
                    onRetrySend={(id, body) => void sender.retry(id, body).catch(noteRefusal)}
                    onRetryLast={retryLast}
                    blockText={block?.text ?? null}
                    after={workingRow}
                    onAnswerChoices={sender.answer}
                    canAnswerChoices={!turnActive(detail)}
                  />
                  </HikuMineContext.Provider>
                ) : detailQuery.isError ? (
                  <ErrorPanel message={HIKU_COPY.chatReadFailed} onRetry={() => void detailQuery.refetch()} retryLabel={HIKU_COPY.retry} />
                ) : (
                  <div aria-busy="true" className="space-y-4">
                    <Skeleton height={44} width="60%" className="ml-auto block" />
                    <Skeleton height={72} />
                    <Skeleton height={120} />
                  </div>
                )}
              </div>
            </div>

            <div className="px-4 pb-3 pt-2 sm:px-8">
              <div className="mx-auto w-full max-w-[860px]">
                {/* The words of the wait are in the working row; Stop stays here, by the box. */}
                <div className="mb-2 flex min-h-6 items-center justify-end gap-3">
                  {active && detail?.turn && stopFailed === detail.turn.id && (
                    <p role="alert" data-hiku-stop-failed="" className="min-w-0 flex-1 text-label text-error-text">
                      {HIKU_COPY.stopFailed}
                    </p>
                  )}
                  {active && detail?.turn && (
                    <button
                      type="button"
                      onClick={() => void cancelTurn()}
                      className="text-label font-medium text-ink underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                    >
                      {HIKU_COPY.stop}
                    </button>
                  )}
                </div>
                {events.lostTouch && (
                  <InlineNotice
                    tone="warning"
                    role="status"
                    className="mb-3"
                    action={
                      <button type="button" onClick={events.retry} className="text-label font-medium text-ink underline underline-offset-2">
                        {HIKU_COPY.retry}
                      </button>
                    }
                  >
                    {HIKU_COPY.lostTouch}
                  </InlineNotice>
                )}
                {blockNotice}
                {upload.error && (
                  // Keyed by the refusal's number: the same refusal twice is a new alert, read again.
                  <InlineNotice key={upload.error.n} tone="danger" role="alert" className="mb-3">
                    {upload.error.text}
                  </InlineNotice>
                )}
                {/* The "Answering as" line is reserved while a chat can have one, so the box never moves. */}
                <div className={agentsOn ? 'min-h-10' : undefined}>{mine.chip}</div>
                <Composer
                  mention={mine.mention}
                  pictures={composerPictures}
                  attach={{
                    onFile: attachFile,
                    disabledReason: attachReason,
                    uploading: upload.uploading?.name ?? null,
                    onCancel: () => {
                      if (conversationId) cancelUpload(conversationId);
                    },
                    doneText: upload.done?.text ?? null,
                  }}
                  value={text}
                  onChange={setText}
                  onSend={(value) => void sendInChat(value)}
                  placeholder={HIKU_COPY.replyPlaceholder}
                  note={hasPendingCard && !block ? HIKU_COPY.pendingCardNote : null}
                  disabledReason={block ? block.text : null}
                  sending={sending}
                  kind={(detail?.conversation.kind === 'setup_christy' || detail?.conversation.kind === 'setup_lexy' ? detail.conversation.kind : null) as ComposerKind}
                  kindLocked
                  textareaRef={textareaRef}
                  rows={2}
                />
              </div>
            </div>
          </>
        ) : starting ? (
          // A new chat is being made: the first message and the working row at once, laid out as the chat
          // will be, so there is no dead gap while the chat is created and opened.
          <div className="flex min-h-0 flex-1 flex-col" data-hiku-starting="">
            <header className="flex flex-wrap items-start gap-3 border-b border-line-strong px-4 py-3 sm:px-8">
              <div className="min-w-0 basis-full md:flex-1 md:basis-0">
                <h1 className="truncate text-section text-ink">{HIKU_COPY.newChatTitle}</h1>
              </div>
              {/* The chat's header buttons take this much room: keeping it, nothing moves when the chat opens. */}
              <div aria-hidden="true" className="h-9 w-px [@media(pointer:coarse)]:h-11" />
            </header>
            <div
              role="region"
              aria-label={HIKU_COPY.messagesRegion}
              tabIndex={0}
              className="min-h-0 flex-1 overflow-y-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink [@media(max-height:560px)]:h-[16rem] [@media(max-height:560px)]:flex-none"
            >
              <div className="mx-auto w-full max-w-[860px] space-y-5 px-4 py-6 sm:px-8">
                <article aria-label="You said" className="flex flex-col items-end gap-1.5">
                  <UserBubble text={starting.text} />
                </article>
                {workingRow}
              </div>
            </div>
            <div className="px-4 pb-3 pt-2 sm:px-8">
              <div className="mx-auto w-full max-w-[860px]">
                <div className="mb-2 min-h-6" />
                <Composer
                  value=""
                  onChange={() => {}}
                  onSend={() => {}}
                  placeholder={HIKU_COPY.replyPlaceholder}
                  sending
                  kind={starting.kind}
                  kindLocked
                  textareaRef={textareaRef}
                  rows={2}
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <HikuHome
              text={text}
              onText={setText}
              kind={kind}
              onKind={setKind}
              onSend={(value) => void startChat(value)}
              sending={sending}
              disabledReason={block ? block.text : null}
              notice={
                <>
                  {blockNotice}
                  {homeError && (
                    <InlineNotice tone="danger" role="alert" className="mb-3">
                      {homeError}
                    </InlineNotice>
                  )}
                  {mine.chip}
                </>
              }
              mention={mine.mention}
              pictures={composerPictures}
              extra={<div className="mt-3 flex flex-wrap justify-end gap-2">{mine.buttons}</div>}
              attention={mine.home}
              attentionOn={health.data ? (health.data.capabilities_on ?? []).includes('reads') : null}
              agentsOn={health.data ? agentsOn : null}
              textareaRef={textareaRef}
              onStarter={(prefill, starterKind) => {
                setText(prefill);
                if (starterKind) setKind(starterKind);
                focusComposer();
              }}
            />
            {narrow && <div className="border-t border-line-strong bg-surface-secondary">{chatList}</div>}
          </div>
        )}
      </div>

      {settingUpAgent && panelInline && (
        <div className="w-[340px] shrink-0 overflow-y-auto border-l border-line-strong px-6 py-5">{progressPanel}</div>
      )}

      {/* Says the outcome of a rename or a delete once its dialog has closed. */}
      <p role="status" className="sr-only" data-hiku-action-status="">
        {actionSaid}
      </p>
      <RenameChatDialog
        open={chatAction?.kind === 'rename'}
        currentTitle={chatAction?.title ?? ''}
        onClose={() => setChatAction(null)}
        onSave={renameChat}
        returnFocusRef={actionReturnRef}
      />
      <DeleteChatDialog open={chatAction?.kind === 'delete'} onClose={() => setChatAction(null)} onDelete={deleteChat} returnFocusRef={actionReturnRef} />

      {mine.panels}
      {narrow && conversationId && (
        <SlideOver open={chatsOpen} onClose={() => setChatsOpen(false)} title={HIKU_COPY.chatsButton} idPrefix="hiku-chats" returnFocusRef={chatsButtonRef}>
          {chatList}
        </SlideOver>
      )}
      {settingUpAgent && !panelInline && (
        <SlideOver
          open={progressOpen}
          onClose={() => setProgressOpen(false)}
          title={HIKU_COPY.progressHeading}
          idPrefix="hiku-progress"
          returnFocusRef={progressButtonRef}
        >
          {progressPanel}
        </SlideOver>
      )}
    </div>
  );
}
