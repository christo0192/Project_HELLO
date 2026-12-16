/**
 * usePhoneRouting: one read of GET /routing (0208 Calling rules) for the Ashby Live Jobs page,
 * shared by the switch panel and every job's bot pickers. `reload` after every write; a newer read
 * always wins over an older one that lands late.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { getPhoneRouting, type PhoneRouting } from '../../lib/phone-routing';

export interface PhoneRoutingState {
  routing: PhoneRouting | null;
  status: 'loading' | 'ready' | 'error';
  reload: () => Promise<void>;
}

/**
 * One read of GET /routing per visit, made the first time `enabled` is true (the TA Screening
 * view), never on a switch back to it; `reload` after a routing write of this page only.
 */
export function usePhoneRouting(enabled = true): PhoneRoutingState {
  const [routing, setRouting] = useState<PhoneRouting | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const seq = useRef(0);
  const readOnce = useRef(false);
  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const next = await getPhoneRouting();
      if (mine !== seq.current) return;
      setRouting(next);
      setStatus('ready');
    } catch {
      if (mine !== seq.current) return;
      setStatus('error');
    }
  }, []);
  useEffect(() => {
    if (!enabled || readOnce.current) return;
    readOnce.current = true;
    void reload();
  }, [enabled, reload]);
  return { routing, status, reload };
}
