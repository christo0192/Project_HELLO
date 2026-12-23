/**
 * Ask Hiku: the fixed sentences of pasted pictures (M047). Never model text. The web's copy (lib/hiku/copy.ts
 * HIKU_PICTURE_TEXT) holds the same sentences, so a refusal before any request and the server's read the same.
 * Plain, short and joke-free, like every refusal.
 */

export const HIKU_PICTURE_TEXT = Object.freeze({
  unsupported: 'I can look at PNG, JPEG or WebP pictures.',
  tooLarge: 'That picture is over 3.5 MB, even after shrinking it. Try a smaller screenshot.',
  dimensions: 'That picture is too big in pixels. Try a smaller screenshot.',
  infected: "That picture didn't pass the virus check, so I didn't keep it.",
  notScanned: "I couldn't check that picture for viruses right now, so I didn't keep it. Try again in a few minutes.",
  tooMany: 'You can send up to 4 pictures with one message.',
  tooManyWaiting: 'There are already several pictures waiting in this chat. Send your message first.',
  tooMuch: 'Those pictures are too big together. Send fewer or smaller ones.',
  notFound: 'One of those pictures is no longer here. Add it again.',
  archived: 'This chat is archived. Start a new chat to add a picture.',
  unavailable: 'Pictures are not available right now.',
  gone: 'This picture is no longer available.',
});

/** The body of a message that holds pictures and no words. The page shows the pictures alone; the model reads this line. */
export const HIKU_PICTURES_ONLY_BODY = '(Pictures only, no text.)';

/**
 * Posted right after a user message with pictures when they cannot be shown to the model (the brain does not
 * advertise picture support yet, or the older step engine runs). The text of the message still goes through.
 */
export const HIKU_PICTURE_NOTICE = Object.freeze({
  brainNotReady: "Pictures aren't available yet, so I'm reading your message without them.",
  refused: "I couldn't use your pictures, so I'm reading your message without them.",
  readFailed: "I couldn't load your pictures just now, so I'm reading your message without them.",
  engine: 'Pictures need the current engine, so I read your message without them.',
});

/** What the model reads in place of a picture it is not shown (fixed text, no user words). */
export const HIKU_PICTURE_TRANSCRIPT = Object.freeze({
  /** One picture, shown above this message, in the order given. */
  shown: (n: number): string => (n === 1 ? '[1 picture attached to this message, shown to you above, before the transcript]' : `[${n} pictures attached to this message, shown to you above, before the transcript, in the order they were attached]`),
  /** A picture the session already holds, or one left out of a rebuild. */
  earlier: '[picture attached earlier, not shown again]',
  /** Pictures that could not be passed to the model on this run. */
  unavailable: (n: number): string => (n === 1 ? '[1 picture attached to this message, not shown to you: pictures are not available on this run]' : `[${n} pictures attached to this message, not shown to you: pictures are not available on this run]`),
});
