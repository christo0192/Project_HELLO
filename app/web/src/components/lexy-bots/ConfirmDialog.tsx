/**
 * A confirmation in the dashboard's own dialog (never the browser's `window.confirm`):
 * `const { confirm, element } = useConfirm()`, render `element`, then `if (await confirm({...}))`.
 * Cancel, Escape and the backdrop answer no; focus goes back to the control that asked.
 */
import { useCallback, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Dialog } from '../design';
import { TOUCH } from './TopicCard';

export interface ConfirmOptions {
  title: string;
  description?: string;
  confirmLabel: string;
  danger?: boolean;
}

export type Confirm = (options: ConfirmOptions) => Promise<boolean>;

export function useConfirm(): { confirm: Confirm; element: ReactNode } {
  const [asking, setAsking] = useState<(ConfirmOptions & { resolve: (yes: boolean) => void }) | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  const confirm = useCallback<Confirm>(
    (options) =>
      new Promise<boolean>((resolve) => {
        returnFocus.current = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
        setAsking({ ...options, resolve });
      }),
    [],
  );

  const answer = (yes: boolean) => {
    if (!asking) return;
    asking.resolve(yes);
    setAsking(null);
  };

  const element = asking ? (
    <Dialog
      open
      onClose={() => answer(false)}
      idPrefix="lexy-confirm"
      title={asking.title}
      description={asking.description}
      returnFocusRef={returnFocus}
    >
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" className={TOUCH} onClick={() => answer(false)}>
          Cancel
        </Button>
        <Button type="button" variant={asking.danger ? 'danger' : 'primary'} className={TOUCH} onClick={() => answer(true)}>
          {asking.confirmLabel}
        </Button>
      </div>
    </Dialog>
  ) : null;

  return { confirm, element };
}
