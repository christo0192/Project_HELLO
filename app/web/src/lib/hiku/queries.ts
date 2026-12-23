/**
 * Ask Hiku (M047, design 8.5): the chat's reads on the shared query layer, the long-poll hook, sending
 * (optimistic, idempotent retry) and the confirmation card's two buttons.
 *
 *   - Reads use the shared defaults (no retry, no refetch on focus or reconnect; `FRESH.hiku = 0`), so a
 *     tab switch asks nothing. Opening a chat reads the chat, its progress and the chat list.
 *   - Polling is NOT `refetchInterval`: `useHikuEvents` runs `HikuPoller` only while the cached turn is
 *     queued or running and writes each event into the `hikuConversation` key with `setQueryData`. On
 *     `turn_end` it invalidates the progress and the chat list once.
 *   - After a confirmed action the caches of the areas it changed are invalidated: the roles (agent and
 *     scorecard writes), the Ashby jobs list (mapping writes; the Ashby Live Jobs page's own reads are
 *     audited and never cached) and every phone read (dialler changes).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { ApiError } from '../api-client';
import { areaKeys, FRESH, queryKeys } from '../query/keys';
import type { QueryPrefix } from '../query/keys';
import { useAppQuery, useAppQueryClient, useQueryPrefix } from '../query/scope';
import type { AppQueryClient } from '../query/scope';
import {
  addOptimistic,
  applyEvents,
  declinePendingLocally,
  dropOptimistic,
  failOptimistic,
  fromDetailResponse,
  maxSeq,
  resolveOptimistic,
  turnActive,
} from './cache';
import type { HikuCachedDetail } from './cache';
import type { HikuChoicesAnswerPayload } from './choices';
import { refusesPictures } from './picture-drafts';
import { HIKU_ALREADY_DONE_TEXT, HIKU_COPY, HIKU_PICTURES_ONLY_BODY, refusalText } from './copy';
import { parsePicturesCard, picturesCardOf } from './pictures';
import { HikuPoller } from './poller';
import type {
  HikuActionInfo,
  HikuActionState,
  HikuConversationListResponse,
  HikuConversationSummary,
  HikuHealthResponse,
  HikuPictureRef,
  HikuProgressResponse,
  HikuSendMessageResponse,
  HikuTurnInfo,
} from './types';

/* ── Reads ─────────────────────────────────────────────────────────────── */

export function useHikuConversations(cache?: AppQueryClient) {
  const prefix = useQueryPrefix();
  return useAppQuery<HikuConversationListResponse>(
    {
      queryKey: queryKeys.hikuConversations(prefix),
      queryFn: ({ signal }) => api.hikuListConversations(signal),
      staleTime: FRESH.hiku,
    },
    cache,
  );
}

export function useHikuConversation(conversationId: string | null, cache: AppQueryClient) {
  const prefix = useQueryPrefix();
  const key = queryKeys.hikuConversation(prefix, conversationId ?? '');
  return useAppQuery<HikuCachedDetail>(
    {
      queryKey: key,
      // A fresh read keeps the messages we are still sending and the decisions made here (cache.ts).
      queryFn: async ({ signal }) =>
        fromDetailResponse(await api.hikuGetConversation(conversationId ?? '', signal), cache.client.getQueryData<HikuCachedDetail>(key)),
      staleTime: FRESH.hiku,
      enabled: Boolean(conversationId),
    },
    cache,
  );
}

export function useHikuProgress(conversationId: string | null, cache?: AppQueryClient) {
  const prefix = useQueryPrefix();
  return useAppQuery<HikuProgressResponse>(
    {
      queryKey: queryKeys.hikuProgress(prefix, conversationId ?? ''),
      queryFn: ({ signal }) => api.hikuProgress(conversationId ?? '', signal),
      staleTime: FRESH.hiku,
      enabled: Boolean(conversationId),
    },
    cache,
  );
}

export function useHikuHealth(cache?: AppQueryClient) {
  const prefix = useQueryPrefix();
  return useAppQuery<HikuHealthResponse>(
    {
      queryKey: queryKeys.hikuHealth(prefix),
      queryFn: ({ signal }) => api.hikuHealth(signal),
      staleTime: FRESH.hikuHealth,
    },
    cache,
  );
}

/* ── Long-poll ─────────────────────────────────────────────────────────── */

export interface HikuEventsState {
  /** The loop gave up after repeated failures (the page offers Retry). */
  lostTouch: boolean;
  /** Start again after `lostTouch`. */
  retry: () => void;
}

/** Called after a batch: true when a NEW confirmation card arrived (the page moves focus to it). */
export type CardArrived = () => void;

/** The key the poll restarts on: the active turn's id and state, or null when no turn is active. */
export function activeTurnKey(detail: HikuCachedDetail | null | undefined): string | null {
  return detail?.turn && turnActive(detail) ? `${detail.turn.id}:${detail.turn.state}` : null;
}

/**
 * Run the long-poll for `conversationId` while its cached turn is queued or running (design 3.8, 8.5).
 * Aborts on unmount and when the conversation changes; one poll in flight at most. `turnKey`
 * (`activeTurnKey`) restarts it whenever a turn becomes active, including a new turn after another.
 */
export function useHikuEvents(
  conversationId: string | null,
  cache: AppQueryClient,
  { turnKey, onCardArrived }: { turnKey: string | null; onCardArrived?: CardArrived },
): HikuEventsState {
  const prefix = useQueryPrefix();
  const [lostTouch, setLostTouch] = useState(false);
  const pollerRef = useRef<HikuPoller | null>(null);
  const cardRef = useRef(onCardArrived);
  cardRef.current = onCardArrived;

  useEffect(() => {
    if (!conversationId) return undefined;
    const { client } = cache;
    const key = queryKeys.hikuConversation(prefix, conversationId);
    let hiddenAt: number | null = typeof document !== 'undefined' && document.hidden ? Date.now() : null;
    const poller = new HikuPoller({
      fetchEvents: (after, signal) => api.hikuEvents(conversationId, after, signal),
      afterSeq: () => maxSeq(client.getQueryData<HikuCachedDetail>(key)),
      isActive: () => turnActive(client.getQueryData<HikuCachedDetail>(key)),
      apply: (response) => {
        const held = client.getQueryData<HikuCachedDetail>(key);
        if (!held) return 'stop';
        const { detail, ended, pendingCard } = applyEvents(held, response.events ?? [], response);
        if (detail !== held) client.setQueryData(key, detail);
        if (pendingCard) cardRef.current?.();
        if (ended) {
          // An action whose outcome is still unknown settles later: read the chat once after the turn.
          if (detail.actions.some((a) => a.state === 'unknown')) void client.invalidateQueries({ queryKey: key, exact: true });
          void client.invalidateQueries({ queryKey: queryKeys.hikuProgress(prefix, conversationId), exact: true });
          void client.invalidateQueries({ queryKey: queryKeys.hikuConversations(prefix), exact: true });
        }
        return ended || pendingCard ? 'stop' : 'continue';
      },
      onIdle: () => {
        // The server has no active turn but the cache still thinks one runs (its turn_end was missed):
        // one read of the chat settles it.
        if (turnActive(client.getQueryData<HikuCachedDetail>(key))) {
          void client.invalidateQueries({ queryKey: key, exact: true });
          void client.invalidateQueries({ queryKey: queryKeys.hikuProgress(prefix, conversationId), exact: true });
        }
      },
      onError: (_error, final) => {
        if (final) setLostTouch(true);
      },
      onRecovered: () => setLostTouch(false),
      hiddenSince: () => hiddenAt,
    });
    pollerRef.current = poller;
    const onVisibility = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
      } else {
        hiddenAt = null;
        poller.onVisible();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    poller.start();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      poller.dispose();
      if (pollerRef.current === poller) pollerRef.current = null;
    };
  }, [conversationId, cache, prefix]);

  // A turn became active (a send, a confirmation turn): start the loop. Idempotent while it runs.
  useEffect(() => {
    if (turnKey) pollerRef.current?.start();
  }, [turnKey]);

  const retry = useCallback(() => {
    setLostTouch(false);
    pollerRef.current?.start();
  }, []);

  return { lostTouch, retry };
}

/* ── Sending ───────────────────────────────────────────────────────────── */

export function newClientMessageId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // RFC 4122 v4 from getRandomValues (older browsers).
  const bytes = new Uint8Array(16);
  c?.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The sentence for a refused or failed send: the API's own fixed wording when it sent one
 * (`{error: {code, message}}`), else the design's sentence for the code, else the generic one.
 */
export function sendErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return HIKU_COPY.wentWrong;
  const serverWords = error.code !== null && error.message.trim() !== '' && error.message !== error.code && !/^\d{3}\b/.test(error.message);
  if (serverWords && error.status !== 0) return error.message.trim();
  return refusalText(error.code) ?? HIKU_COPY.wentWrong;
}

/**
 * The stored message replaces ours; a queued turn (also on a duplicate whose turn is still active) starts
 * the poll. Only now, with the message taken, is a pending card put aside (design 3.8 step 1): a refused
 * or failed send leaves the card as it was.
 */
export function afterSend(held: HikuCachedDetail, clientMessageId: string, answer: HikuSendMessageResponse): HikuCachedDetail {
  const taken = answer.status === 'queued' ? declinePendingLocally(held, new Date().toISOString()) : held;
  const resolved = resolveOptimistic(taken, clientMessageId, answer.message);
  if (!answer.turn_id) return resolved;
  const same = resolved.turn?.id === answer.turn_id;
  return { ...resolved, turn: same && resolved.turn ? resolved.turn : { id: answer.turn_id, state: 'queued' } };
}

function setTurn(client: QueryClient, key: readonly unknown[], turn: HikuTurnInfo | null | undefined): void {
  if (!turn) return;
  client.setQueryData<HikuCachedDetail>(key, (held) => (held ? { ...held, turn } : held));
}

/**
 * A 404 on a call made inside a chat means the chat is gone for this person (deleted in another tab or window):
 * read the chat and the list again, so the page shows its "not available" state instead of offering a retry
 * that can never work.
 */
export function noteChatMaybeGone(client: QueryClient, prefix: QueryPrefix, conversationId: string, error: unknown): void {
  if (!(error instanceof ApiError) || error.status !== 404) return;
  void client.invalidateQueries({ queryKey: queryKeys.hikuConversation(prefix, conversationId), exact: true });
  void client.invalidateQueries({ queryKey: queryKeys.hikuConversations(prefix), exact: true });
}

/**
 * Send a message into an existing chat: the message shows at once (optimistic, keyed by its client id),
 * is replaced by the stored one on 202, and on failure stays with "Not sent" and a retry that re-posts
 * the SAME client id (the API stores it once).
 */
export function useHikuSend(conversationId: string | null, cache: AppQueryClient) {
  const prefix = useQueryPrefix();
  const post = useCallback(
    async (clientMessageId: string, text: string, pictures: readonly HikuPictureRef[] = []) => {
      if (!conversationId) return;
      const { client } = cache;
      const key = queryKeys.hikuConversation(prefix, conversationId);
      // M047 pasted pictures: they travel as ids of pictures already uploaded; a pictures-only message shows no words.
      const card = pictures.length > 0 ? picturesCardOf(pictures) : null;
      client.setQueryData<HikuCachedDetail>(key, (held) =>
        held ? addOptimistic(held, clientMessageId, text === '' && card ? HIKU_PICTURES_ONLY_BODY : text, new Date().toISOString(), card) : held,
      );
      try {
        const answer = await api.hikuSendMessage(conversationId, {
          client_message_id: clientMessageId,
          ...(text !== '' ? { text } : {}),
          ...(pictures.length > 0 ? { picture_ids: pictures.map((p) => p.id) } : {}),
        });
        client.setQueryData<HikuCachedDetail>(key, (held) => (held ? afterSend(held, clientMessageId, answer) : held));
      } catch (error) {
        // A message whose pictures were refused can never succeed on a second try: it leaves no "Not sent" and no Retry
        // (the page keeps the text and the pictures in the composer instead).
        client.setQueryData<HikuCachedDetail>(key, (held) =>
          held ? (pictures.length > 0 && refusesPictures(error) ? dropOptimistic(held, clientMessageId) : failOptimistic(held, clientMessageId, sendErrorText(error))) : held,
        );
        noteChatMaybeGone(client, prefix, conversationId, error);
        throw error;
      }
    },
    [cache, conversationId, prefix],
  );
  const send = useCallback((text: string, pictures: readonly HikuPictureRef[] = []) => post(newClientMessageId(), text, pictures), [post]);
  const retry = useCallback(
    (clientMessageId: string, text: string) => {
      // A message that carried pictures is sent again with the same pictures (they are uploaded already).
      const held = conversationId ? cache.client.getQueryData<HikuCachedDetail>(queryKeys.hikuConversation(prefix, conversationId)) : undefined;
      const mine = held?.messages.find((m) => m.local && m.client_message_id === clientMessageId);
      const pictures = parsePicturesCard(mine?.card);
      return post(clientMessageId, pictures.length > 0 && text === HIKU_PICTURES_ONLY_BODY ? '' : text, pictures);
    },
    [cache, conversationId, post, prefix],
  );
  /**
   * Calibration slice 1: answer the chat's choices. Shown at once as our message (the server's plain words
   * replace the preview); a refused answer leaves no message and rejects with the sentence the card shows.
   */
  const answer = useCallback(
    async (payload: HikuChoicesAnswerPayload, preview: string) => {
      if (!conversationId) return;
      const { client } = cache;
      const key = queryKeys.hikuConversation(prefix, conversationId);
      const clientMessageId = newClientMessageId();
      const card = { type: 'choices_answer' as const, message_id: payload.message_id };
      client.setQueryData<HikuCachedDetail>(key, (held) => (held ? addOptimistic(held, clientMessageId, preview, new Date().toISOString(), card) : held));
      try {
        const reply = await api.hikuSendMessage(conversationId, { client_message_id: clientMessageId, choices_answer: payload });
        client.setQueryData<HikuCachedDetail>(key, (held) => (held ? afterSend(held, clientMessageId, reply) : held));
      } catch (error) {
        client.setQueryData<HikuCachedDetail>(key, (held) => (held ? dropOptimistic(held, clientMessageId) : held));
        noteChatMaybeGone(client, prefix, conversationId, error);
        throw new Error(sendErrorText(error));
      }
    },
    [cache, conversationId, prefix],
  );
  return { send, retry, answer };
}

/* ── Confirmation card ─────────────────────────────────────────────────── */

/** The area caches a confirmed live tool changed (design 8.5). */
export function invalidateAfterAction(client: QueryClient, prefix: QueryPrefix, tool: string): void {
  if (tool.startsWith('agents.') || tool.startsWith('scorecard.') || tool.startsWith('ashby.') || tool.startsWith('testcall.')) {
    void client.invalidateQueries({ queryKey: queryKeys.roles(prefix), exact: true });
  }
  if (tool.startsWith('ashby.') || tool.startsWith('testcall.')) {
    void client.invalidateQueries({ queryKey: queryKeys.ashbyJobs(prefix), exact: true });
  }
  if (tool.startsWith('dialler.') || tool.startsWith('testcall.')) {
    void client.invalidateQueries({ queryKey: areaKeys.phone(prefix) });
  }
}

/** What a confirm or decline press came to, for the card. */
export type ActionOutcome =
  | { ok: true; state: HikuActionState }
  | {
      ok: false;
      /**
       * expired: 410. stale: 409 already decided or hash mismatch (the chat is read again).
       * audit_unavailable: 503, nothing done, the card stays. unreachable: no answer (the chat is read
       * again to show the truth). hiku_error: 500, nothing was executed (the chat is read again).
       * failed: anything else.
       */
      error: 'expired' | 'stale' | 'audit_unavailable' | 'unreachable' | 'hiku_error' | 'failed';
      message: string | null;
    };

/** What the card needs to report back. */
export interface ActionTarget {
  id: string;
  tool: string;
  expires_at: string;
}

export function useHikuAction(conversationId: string | null, cache: AppQueryClient) {
  const prefix = useQueryPrefix();
  const key = useMemo(() => queryKeys.hikuConversation(prefix, conversationId ?? ''), [prefix, conversationId]);

  const writeAction = useCallback(
    (action: HikuActionInfo) => {
      cache.client.setQueryData<HikuCachedDetail>(key, (held) =>
        held ? { ...held, actions: [...held.actions.filter((a) => a.id !== action.id), action] } : held,
      );
    },
    [cache, key],
  );

  const reread = useCallback(() => {
    void cache.client.invalidateQueries({ queryKey: key, exact: true });
  }, [cache, key]);

  const settle = useCallback(
    async (
      target: ActionTarget,
      call: () => Promise<{ data: { status: HikuActionState; confirmation_turn_id: string | null; message?: string | null; code?: string | null } }>,
    ): Promise<ActionOutcome> => {
      try {
        const { data } = await call();
        // `unknown` (confirm slice): neither a success nor a failure; the card shows the server's sentence
        // and the poll (or one read) brings the settled state later. `already_done` (S8): nothing ran; the
        // answer has the guard's code and no sentence, so the card shows the server's sentence for the code.
        const words = typeof data.message === 'string' && data.message.trim() ? data.message.trim() : null;
        const message =
          data.status === 'unknown' ? words : data.status === 'already_done' ? (words ?? HIKU_ALREADY_DONE_TEXT[data.code ?? ''] ?? null) : null;
        writeAction({ id: target.id, state: data.status, expires_at: target.expires_at, decided_by: 'button', message });
        // Done here, or found already done by someone else: either way the Live Jobs and mapping data held on
        // the page may be out of date.
        if (data.status === 'executed' || data.status === 'already_done') invalidateAfterAction(cache.client, prefix, target.tool);
        if (conversationId) {
          void cache.client.invalidateQueries({ queryKey: queryKeys.hikuProgress(prefix, conversationId), exact: true });
        }
        // The decision starts a confirmation turn: poll for it (its message, a fresh card on superseded).
        // Without one, read the chat once so nothing stays stale.
        if (data.confirmation_turn_id) setTurn(cache.client, key, { id: data.confirmation_turn_id, state: 'queued' });
        else reread();
        return { ok: true, state: data.status };
      } catch (error) {
        const apiError = error instanceof ApiError ? error : null;
        const words = apiError && apiError.code && !/^\d{3}\b/.test(apiError.message) ? apiError.message.trim() : null;
        if (apiError?.status === 410) {
          writeAction({ id: target.id, state: 'expired', expires_at: target.expires_at });
          return { ok: false, error: 'expired', message: words };
        }
        if (apiError?.status === 409) {
          reread();
          return { ok: false, error: 'stale', message: words };
        }
        if (apiError?.status === 500 && apiError.code === 'hiku_error') {
          // Nothing was executed; one read puts the card back in its server state.
          reread();
          return { ok: false, error: 'hiku_error', message: null };
        }
        if (apiError?.status === 503 && apiError.code === 'audit_unavailable') {
          return { ok: false, error: 'audit_unavailable', message: words };
        }
        if (!apiError || apiError.status === 0) {
          reread();
          return { ok: false, error: 'unreachable', message: null };
        }
        return { ok: false, error: 'failed', message: null };
      }
    },
    [cache, conversationId, key, prefix, reread, writeAction],
  );

  const confirm = useCallback(
    (target: ActionTarget, previewHash: string) => settle(target, () => api.hikuConfirmAction(target.id, { preview_hash: previewHash })),
    [settle],
  );
  const decline = useCallback((target: ActionTarget) => settle(target, () => api.hikuDeclineAction(target.id)), [settle]);
  /** A card's countdown reached zero: one read of the chat (design 3.5, 8.3); the server's state decides. */
  const expired = reread;
  return { confirm, decline, expired };
}

/** The chat list's row for a conversation id, if the list is held. */
export function summaryFrom(list: HikuConversationListResponse | undefined, id: string | null): HikuConversationSummary | null {
  if (!list || !id) return null;
  return list.conversations.find((c) => c.id === id) ?? null;
}

export { useAppQueryClient };
