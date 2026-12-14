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
  failOptimistic,
  fromDetailResponse,
  maxSeq,
  resolveOptimistic,
  turnActive,
} from './cache';
import type { HikuCachedDetail } from './cache';
import { HIKU_COPY, refusalText } from './copy';
import { HikuPoller } from './poller';
import type {
  HikuActionInfo,
  HikuConversationListResponse,
  HikuConversationSummary,
  HikuHealthResponse,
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

/**
 * Run the long-poll for `conversationId` while its cached turn is queued or running (design 3.8, 8.5).
 * Aborts on unmount and when the conversation changes; one poll in flight at most.
 */
export function useHikuEvents(
  conversationId: string | null,
  cache: AppQueryClient,
  { active, onCardArrived }: { active: boolean; onCardArrived?: CardArrived },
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

  // A turn became active (a send, a confirmation): start the loop. Idempotent while it runs.
  useEffect(() => {
    if (active) pollerRef.current?.start();
  }, [active]);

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

/** The stored message replaces ours; a queued turn (also on a duplicate whose turn is still active) starts the poll. */
export function afterSend(held: HikuCachedDetail, clientMessageId: string, answer: HikuSendMessageResponse): HikuCachedDetail {
  const resolved = resolveOptimistic(held, clientMessageId, answer.message);
  if (!answer.turn_id) return resolved;
  const same = resolved.turn?.id === answer.turn_id;
  return { ...resolved, turn: same && resolved.turn ? resolved.turn : { id: answer.turn_id, state: 'queued' } };
}

function setTurn(client: QueryClient, key: readonly unknown[], turn: HikuTurnInfo | null | undefined): void {
  if (!turn) return;
  client.setQueryData<HikuCachedDetail>(key, (held) => (held ? { ...held, turn } : held));
}

/**
 * Send a message into an existing chat: the message shows at once (optimistic, keyed by its client id),
 * is replaced by the stored one on 202, and on failure stays with "Not sent" and a retry that re-posts
 * the SAME client id (the API stores it once).
 */
export function useHikuSend(conversationId: string | null, cache: AppQueryClient) {
  const prefix = useQueryPrefix();
  const post = useCallback(
    async (clientMessageId: string, text: string) => {
      if (!conversationId) return;
      const { client } = cache;
      const key = queryKeys.hikuConversation(prefix, conversationId);
      client.setQueryData<HikuCachedDetail>(key, (held) =>
        held ? declinePendingLocally(addOptimistic(held, clientMessageId, text, new Date().toISOString()), new Date().toISOString()) : held,
      );
      try {
        const answer = await api.hikuSendMessage(conversationId, { client_message_id: clientMessageId, text });
        client.setQueryData<HikuCachedDetail>(key, (held) => (held ? afterSend(held, clientMessageId, answer) : held));
      } catch (error) {
        client.setQueryData<HikuCachedDetail>(key, (held) =>
          held ? failOptimistic(held, clientMessageId, sendErrorText(error)) : held,
        );
        throw error;
      }
    },
    [cache, conversationId, prefix],
  );
  const send = useCallback((text: string) => post(newClientMessageId(), text), [post]);
  const retry = useCallback((clientMessageId: string, text: string) => post(clientMessageId, text), [post]);
  return { send, retry };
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

export interface ActionOutcome {
  action: HikuActionInfo | null;
  /** 409: already decided (the card is read again); 410: expired; other: the request failed. */
  error: 'replayed' | 'expired' | 'failed' | null;
}

export function useHikuAction(conversationId: string | null, cache: AppQueryClient) {
  const prefix = useQueryPrefix();
  const key = useMemo(() => queryKeys.hikuConversation(prefix, conversationId ?? ''), [prefix, conversationId]);

  const writeAction = useCallback(
    (action: HikuActionInfo, turn?: HikuTurnInfo | null) => {
      cache.client.setQueryData<HikuCachedDetail>(key, (held) =>
        held ? { ...held, actions: [...held.actions.filter((a) => a.id !== action.id), action] } : held,
      );
      setTurn(cache.client, key, turn);
    },
    [cache, key],
  );

  const settle = useCallback(
    async (call: () => Promise<{ action: HikuActionInfo; turn?: HikuTurnInfo | null }>, tool: string | null): Promise<ActionOutcome> => {
      try {
        const answer = await call();
        writeAction(answer.action, answer.turn);
        if (tool && (answer.action.state === 'executed' || answer.action.state === 'confirmed')) {
          invalidateAfterAction(cache.client, prefix, tool);
        }
        if (conversationId) {
          void cache.client.invalidateQueries({ queryKey: queryKeys.hikuProgress(prefix, conversationId), exact: true });
        }
        return { action: answer.action, error: null };
      } catch (error) {
        if (error instanceof ApiError && error.status === 410) return { action: null, error: 'expired' };
        if (error instanceof ApiError && error.status === 409) {
          // Already decided elsewhere (another tab, a replay): read the chat once for the true state.
          void cache.client.invalidateQueries({ queryKey: key, exact: true });
          return { action: null, error: 'replayed' };
        }
        return { action: null, error: 'failed' };
      }
    },
    [cache, conversationId, key, prefix, writeAction],
  );

  const confirm = useCallback(
    (actionId: string, previewHash: string, tool: string, digestOptIn?: boolean) =>
      settle(
        () =>
          api.hikuConfirmAction(actionId, {
            preview_hash: previewHash,
            ...(digestOptIn === undefined ? {} : { digest_opt_in: digestOptIn }),
          }),
        tool,
      ),
    [settle],
  );
  const decline = useCallback((actionId: string) => settle(() => api.hikuDeclineAction(actionId), null), [settle]);
  /** A card reached its expiry: one read of the chat (design 3.5, 8.3). */
  const expired = useCallback(() => {
    void cache.client.invalidateQueries({ queryKey: key, exact: true });
  }, [cache, key]);
  return { confirm, decline, expired, writeAction };
}

/** The chat list's row for a conversation id, if the list is held. */
export function summaryFrom(list: HikuConversationListResponse | undefined, id: string | null): HikuConversationSummary | null {
  if (!list || !id) return null;
  return list.conversations.find((c) => c.id === id) ?? null;
}

export { useAppQueryClient };
