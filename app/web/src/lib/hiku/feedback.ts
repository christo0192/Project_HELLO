/**
 * Ask Hiku reply feedback (the thumbs under a Hiku reply): which messages can be rated, when the controls stay
 * hidden, the cache edit a stored rating makes, and the hook that runs one reply's thumbs.
 *
 *   - Only a Hiku TEXT reply can be rated: not our own message, a card, a notice or an error.
 *   - Nothing shows while that reply's turn is still being written (the chat's active turn, or a reply with no
 *     turn while one runs).
 *   - A press asks the server for the state it wants (set this thumb, or clear it): never "toggle", so two quick
 *     presses cannot cross over. While one is in flight further presses wait (the buttons say so), the page
 *     changes at once and goes back with a plain sentence when the server says no.
 *   - "Not helpful" opens an optional note; the rating is stored the moment it is pressed, and a skipped note
 *     leaves it stored.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { useAppQueryClient, useQueryPrefix } from '../query/scope';
import { queryKeys } from '../query/keys';
import { turnActive, type HikuCachedDetail, type HikuCachedMessage } from './cache';
import { HIKU_FEEDBACK_TEXT } from './copy';
import type { HikuRatingValue } from './types';

/** A Hiku reply in words: not ours, not a card, not a notice, not an error, and stored. */
export function isRateableReply(message: HikuCachedMessage): boolean {
  return message.author === 'hiku' && message.kind === 'text' && !message.local && (message.body ?? '').trim() !== '';
}

/** True while the reply's turn is still running: the controls wait until the answer is whole. */
export function isReplyBeingWritten(detail: HikuCachedDetail, message: HikuCachedMessage): boolean {
  if (!turnActive(detail)) return false;
  return message.turn_id === null || message.turn_id === detail.turn?.id;
}

/** The newest reply that can be rated and is whole: the one that carries the visible disclosure line. */
export function newestRateableId(detail: HikuCachedDetail): string | null {
  for (let i = detail.messages.length - 1; i >= 0; i -= 1) {
    const m = detail.messages[i];
    if (isRateableReply(m) && !isReplyBeingWritten(detail, m)) return m.id;
  }
  return null;
}

/** The chat with one reply's rating changed (a new object; the same one when nothing matches). */
export function withRating(detail: HikuCachedDetail, messageId: string, rating: HikuRatingValue | null, note: string | null): HikuCachedDetail {
  if (!detail.messages.some((m) => m.id === messageId)) return detail;
  return {
    ...detail,
    messages: detail.messages.map((m) => (m.id === messageId ? { ...m, rating, rating_note: rating === 'down' ? note : null } : m)),
  };
}

/** One line, whitespace collapsed, as the server will store it. */
export function cleanNote(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export interface ReplyRating {
  value: HikuRatingValue | null;
  /** A request is in flight: presses wait. */
  busy: boolean;
  /** The note box is open (after "not helpful"). */
  noteOpen: boolean;
  noteBusy: boolean;
  /** What happened last, for a polite status (cleared by the next press). */
  said: string | null;
  /** A plain sentence when the last press or save did not work. */
  error: string | null;
  press: (target: HikuRatingValue) => void;
  saveNote: (text: string) => void;
  skipNote: () => void;
}

export function useReplyRating(conversationId: string, message: HikuCachedMessage): ReplyRating {
  const { client } = useAppQueryClient();
  const prefix = useQueryPrefix();
  const serverValue = message.rating ?? null;
  const serverNote = message.rating_note ?? null;
  const [value, setValue] = useState<HikuRatingValue | null>(serverValue);
  const [note, setNote] = useState<string | null>(serverNote);
  const [busy, setBusy] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteBusy, setNoteBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  // The page read a different answer (another tab, a reload): follow it unless a press is under way.
  useEffect(() => {
    if (inFlight.current) return;
    setValue(serverValue);
    setNote(serverNote);
    if (serverValue !== 'down') setNoteOpen(false);
  }, [serverValue, serverNote]);

  const remember = useCallback(
    (rating: HikuRatingValue | null, stored: string | null) => {
      client.setQueryData<HikuCachedDetail>(queryKeys.hikuConversation(prefix, conversationId), (held) =>
        held ? withRating(held, message.id, rating, stored) : held,
      );
    },
    [client, prefix, conversationId, message.id],
  );

  const press = useCallback(
    (target: HikuRatingValue) => {
      if (inFlight.current) return;
      inFlight.current = true;
      const before = { value, note, noteOpen };
      const next = value === target ? null : target;
      setBusy(true);
      setError(null);
      setSaid(null);
      setValue(next);
      if (next !== 'down') {
        setNote(null);
        setNoteOpen(false);
      }
      void (async () => {
        try {
          const answer = next ? await api.hikuRateReply(conversationId, message.id, { rating: next }) : await api.hikuClearReplyRating(conversationId, message.id);
          const stored = answer.rating;
          setValue(stored?.value ?? null);
          setNote(stored?.note ?? null);
          remember(stored?.value ?? null, stored?.note ?? null);
          setSaid(next === 'up' ? HIKU_FEEDBACK_TEXT.markedHelpful : next === 'down' ? HIKU_FEEDBACK_TEXT.markedNotHelpful : HIKU_FEEDBACK_TEXT.cleared);
          if (stored?.value === 'down' && !stored.note) setNoteOpen(true);
        } catch {
          setValue(before.value);
          setNote(before.note);
          setNoteOpen(before.noteOpen);
          setError(HIKU_FEEDBACK_TEXT.failed);
        } finally {
          inFlight.current = false;
          setBusy(false);
        }
      })();
    },
    [value, note, noteOpen, conversationId, message.id, remember],
  );

  const saveNote = useCallback(
    (text: string) => {
      if (inFlight.current || value !== 'down') return;
      const clean = cleanNote(text);
      // Nothing written is the same as Skip: the rating stays as it is.
      if (clean === '') {
        setNoteOpen(false);
        return;
      }
      inFlight.current = true;
      setNoteBusy(true);
      setError(null);
      void (async () => {
        try {
          const answer = await api.hikuRateReply(conversationId, message.id, { rating: 'down', note: clean });
          const stored = answer.rating;
          setValue(stored?.value ?? 'down');
          setNote(stored?.note ?? clean);
          remember(stored?.value ?? 'down', stored?.note ?? clean);
          setSaid(HIKU_FEEDBACK_TEXT.noteSaved);
          setNoteOpen(false);
        } catch {
          // The box stays open with what was typed; the rating itself is still stored.
          setError(HIKU_FEEDBACK_TEXT.noteFailed);
        } finally {
          inFlight.current = false;
          setNoteBusy(false);
        }
      })();
    },
    [value, conversationId, message.id, remember],
  );

  const skipNote = useCallback(() => {
    setNoteOpen(false);
    setError(null);
  }, []);

  return { value, busy, noteOpen, noteBusy, said, error, press, saveNote, skipNote };
}
