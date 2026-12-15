/**
 * Ask Hiku (setup slice): JD uploads kept PER CONVERSATION, outside the page component.
 *
 * The chat page is drawn again for every chat (and the shell remounts it per path), so an upload's
 * state cannot live in the page: chat A's busy line, Cancel, refusal or confirmation must neither follow
 * the user into chat B nor be lost when they come back to A. This small store (useSyncExternalStore) is
 * keyed by conversation id and lives for the tab:
 *
 *   - `uploading`: the file name and its AbortController (Cancel aborts THIS chat's request only);
 *   - `error`: the last refusal sentence, with a counter so the same refusal twice is announced twice;
 *   - `done`: "Uploaded {name}." after a 201, for the status region.
 *
 * Whatever way an upload ends (success, refusal, Cancel), `onSettled` runs once: the page reads the
 * chat and its progress again, because the server may have stored the file and posted its notice before
 * an abort (a cancelled upload can still count toward the 3-file cap).
 */
import { useCallback, useSyncExternalStore } from 'react';
import { HIKU_UPLOAD_TEXT } from './copy';

export interface UploadState {
  uploading: { name: string; controller: AbortController } | null;
  error: { text: string; n: number } | null;
  done: { text: string; n: number } | null;
}

const EMPTY: UploadState = Object.freeze({ uploading: null, error: null, done: null }) as UploadState;

const states = new Map<string, UploadState>();
const listeners = new Set<() => void>();
let counter = 0;

function set(conversationId: string, next: UploadState): void {
  states.set(conversationId, next);
  for (const l of [...listeners]) l();
}

function get(conversationId: string | null): UploadState {
  return (conversationId && states.get(conversationId)) || EMPTY;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** For tests: forget every chat's upload state. */
export function resetUploadsForTests(): void {
  states.clear();
  counter = 0;
}

/** A refusal before any request (the pre-check), shown for this chat only. */
export function refuseUpload(conversationId: string, text: string): void {
  counter += 1;
  set(conversationId, { ...get(conversationId), error: { text, n: counter }, done: null });
}

export interface StartUpload<T> {
  conversationId: string;
  name: string;
  send: (signal: AbortSignal) => Promise<T>;
  /** The sentence for a failed upload (not called for an abort). */
  errorText: (error: unknown) => string;
  /** The file name the server reports on success (the 201 body), for "Uploaded {name}.". */
  nameOf: (answer: T) => string;
  /** Runs once however the upload ends. */
  onSettled: () => void;
}

/** Start an upload for one chat; a second one for the same chat while one runs is ignored. */
export function startUpload<T>({ conversationId, name, send, errorText, nameOf, onSettled }: StartUpload<T>): void {
  if (get(conversationId).uploading) return;
  const controller = new AbortController();
  set(conversationId, { uploading: { name, controller }, error: null, done: null });
  send(controller.signal).then(
    (answer) => {
      counter += 1;
      set(conversationId, { uploading: null, error: null, done: { text: HIKU_UPLOAD_TEXT.uploaded(nameOf(answer) || name), n: counter } });
      onSettled();
    },
    (error: unknown) => {
      counter += 1;
      const aborted = controller.signal.aborted;
      set(conversationId, { uploading: null, error: aborted ? null : { text: errorText(error), n: counter }, done: null });
      onSettled();
    },
  );
}

/** Cancel this chat's upload (nothing else). */
export function cancelUpload(conversationId: string): void {
  get(conversationId).uploading?.controller.abort();
}

/** The upload state of one chat (empty for no chat). */
export function useHikuUpload(conversationId: string | null): UploadState {
  const read = useCallback(() => get(conversationId), [conversationId]);
  return useSyncExternalStore(subscribe, read, read);
}
