import '../../styles/r1-read-text.css';
import { R1_READ_TEXTS, type R1ReadTextId } from '../../lib/r1/r1-read-texts';

/**
 * The read-aloud passage on the Meet tile (design v2 rules T1-T3): shown large while the
 * interviewer's `readtext` names one of the four frozen passages; nothing at all otherwise, so the
 * tile is unchanged when the attribute is empty, unknown or never sent. Only the id is known to the
 * page; the text comes from `r1-read-texts.ts` and is never logged.
 */
export function R1ReadText({ id, className }: { id: R1ReadTextId | null | undefined; className?: string }) {
  if (!id) return null;
  const text = R1_READ_TEXTS[id];
  if (!text) return null;
  return (
    <div className={className ? `r1-read ${className}` : 'r1-read'} data-read={id}>
      <p className="r1-read__eyebrow">Please read this out loud</p>
      <p className="r1-read__text" lang="en">
        {text}
      </p>
    </div>
  );
}
