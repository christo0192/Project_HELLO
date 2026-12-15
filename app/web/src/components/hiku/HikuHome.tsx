/**
 * The empty state (F1): Hiku's mark, "What do you want to set up?", the composer, and four starter cards
 * that fill the composer (they send nothing by themselves).
 */
import type { ComponentProps, ReactNode, Ref } from 'react';
import { HIKU_COPY, HIKU_STARTERS } from '../../lib/hiku/copy';
import { HikuAvatar } from './Avatars';
import { Composer, type ComposerKind } from './Composer';

export interface HikuHomeProps {
  text: string;
  onText: (value: string) => void;
  kind: ComposerKind;
  onKind: (kind: ComposerKind) => void;
  onSend: (text: string) => void;
  sending: boolean;
  disabledReason: string | null;
  notice?: ReactNode;
  textareaRef: Ref<HTMLTextAreaElement>;
  /** Focus the composer after a starter filled it. */
  onStarter: (prefill: string, kind: ComposerKind) => void;
  /** M047 slice M mount point: the attention list and the user's own agents, under the composer. */
  extra?: ReactNode;
  /** M047 slice M mount point: the composer's "@" menu. */
  mention?: ComponentProps<typeof Composer>['mention'];
}

export function HikuHome({ text, onText, kind, onKind, onSend, sending, disabledReason, notice, textareaRef, onStarter, extra, mention }: HikuHomeProps) {
  return (
    <div className="mx-auto flex w-full max-w-[860px] flex-col items-center px-4 py-10 text-center sm:px-6 md:py-16">
      <HikuAvatar size="lg" />
      <h1 className="mt-6 text-title text-ink">{HIKU_COPY.homeHeading}</h1>
      <p className="mt-2 max-w-[720px] text-sm leading-6 text-ink-secondary">{HIKU_COPY.homeIntro}</p>
      <div className="mt-8 w-full text-left">
        {notice}
        <Composer
          value={text}
          onChange={onText}
          onSend={onSend}
          placeholder={HIKU_COPY.homePlaceholder}
          disabledReason={disabledReason}
          sending={sending}
          kind={kind}
          onKind={onKind}
          textareaRef={textareaRef}
          rows={3}
          footer={false}
          mention={mention}
        />
        {extra}
      </div>
      <ul className="mt-4 grid w-full grid-cols-1 gap-3 text-left md:grid-cols-2">
        {HIKU_STARTERS.map((starter) => (
          <li key={starter.title}>
            <button
              type="button"
              onClick={() => onStarter(starter.prefill, starter.kind)}
              disabled={Boolean(disabledReason)}
              className="h-full w-full rounded-card border border-line-strong bg-surface px-4 py-3 text-left transition-colors duration-hover hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 disabled:cursor-not-allowed"
            >
              <span className="block text-sm font-semibold text-ink">{starter.title}</span>
              <span className="mt-0.5 block text-label leading-5 text-ink-secondary">{starter.hint}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="mt-8 text-label text-ink-secondary">{HIKU_COPY.footer}</p>
    </div>
  );
}
