/**
 * Mission Control — Maintenance (service state + confirmed toggle).
 *
 * Data: GET /api/status (current state) and POST /api/admin/maintenance
 * (atomic toggle + audit reason). The toggle is explicitly confirmed, and
 * success is never optimistic: the message renders only after the API
 * responds, and the state is re-read from the response and refreshed.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { plainErrorText } from '../../lib/api-error-copy';
import { ADMIN_READS, adminReadRoots, heldAdminAnswer, invalidateKeys, readAdmin, useAdminCache } from '../../lib/query/admin';
import type { PublicStatus } from '../../types';
import {
  Button,
  ErrorPanel,
  Field,
  GlassPanel,
  InlineNotice,
  LoadingPanel,
  SectionHeader,
  StatusBadge,
  Switch,
  TextField,
} from '../design';
import { ConfirmButton } from './ConfirmButton';
import { maintenanceMeta, stableMutationMessage } from './statusMeta';

/** The service state read (`GET /api/status`, writes nothing), held in the cache under 'status'. */
const readStatus = () => api.status();

export function MaintenanceSection() {
  // M045 S14: a revisit shows the held state at once (data cache, lib/query/admin.ts), the form seeded from it.
  const admin = useAdminCache();
  const [held] = useState(() => heldAdminAnswer<PublicStatus>(admin, ADMIN_READS.status)?.data ?? null);
  const [status, setStatus] = useState<PublicStatus | null>(held);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(held?.maintenance?.enabled === true);
  const [reason, setReason] = useState(held?.maintenance?.reason ?? '');
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);
  /**
   * True once the person has changed the switch or the reason since the form was last seeded. A read
   * that runs behind a held answer (the mount's) then refreshes the state shown but never the form: input
   * nobody has applied is never overwritten by a background read.
   */
  const formTouched = useRef(false);

  const seedForm = useCallback((next: PublicStatus) => {
    formTouched.current = false;
    setEnabled(next.maintenance?.enabled === true);
    setReason(next.maintenance?.reason ?? '');
  }, []);

  /** `fresh`: always ask (Refresh, Retry), else take a fresh held answer. `background`: see `formTouched`. */
  const read = useCallback(
    (fresh: boolean, background: boolean) => {
      setLoadError(null);
      readAdmin(admin, ADMIN_READS.status, '', readStatus, { fresh })
        .then((next) => {
          setStatus(next);
          if (!background || !formTouched.current) seedForm(next);
        })
        .catch((e: ApiError) => {
          // A visit whose read fails shows the error state, as a first visit does.
          if (background) setStatus(null);
          setLoadError(`Maintenance status couldn't load. ${plainErrorText(e.message)}`);
        });
    },
    [admin, seedForm],
  );

  const load = useCallback(() => read(true, false), [read]);

  // On mount: nothing to ask while the held state is fresh; a stale one stays shown while it is re-read.
  useEffect(() => {
    const now = heldAdminAnswer<PublicStatus>(admin, ADMIN_READS.status);
    if (now?.fresh) return;
    read(false, now !== undefined);
  }, [admin, read]);

  if (loadError && !status) {
    return <ErrorPanel message={loadError} onRetry={load} />;
  }
  if (!status) {
    return <LoadingPanel label="Loading maintenance state…" />;
  }

  const meta = maintenanceMeta(status);

  async function applyToggle() {
    setMessage(null);
    try {
      const res = await api.toggleMaintenance({
        enabled,
        reason: reason.trim(),
      });
      setMessage({
        text: `Maintenance is now ${res.enabled ? 'enabled' : 'disabled'}.`,
        tone: 'ok',
      });
      // Response-confirmed: re-read current state after the mutation (every held copy is stale first).
      void invalidateKeys(admin, adminReadRoots(admin, ADMIN_READS.status));
      const next = await readAdmin(admin, ADMIN_READS.status, '', readStatus, { fresh: true });
      setStatus(next);
      seedForm(next);
    } catch (e) {
      setMessage({
        text: stableMutationMessage(
          e instanceof ApiError ? e.message : null,
          'Failed to change maintenance mode.',
        ),
        tone: 'error',
      });
    }
  }

  const canSubmit = reason.trim().length > 0;

  return (
    <div className="space-y-5">
      <SectionHeader
        title="Maintenance"
        description="When enabled, new screening sessions are blocked — every change is confirmed and audited with a reason."
        actions={
          <Button size="sm" onClick={load}>
            Refresh
          </Button>
        }
      />

      {message && (
        <InlineNotice tone={message.tone === 'ok' ? 'success' : 'danger'} role="status">
          {message.text}
        </InlineNotice>
      )}

      <GlassPanel level="ruled">
        <SectionHeader level={3} title="Current state" />
        <div className="glass-sunken mt-3 flex flex-wrap items-center gap-3 rounded-control p-4">
          <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
          <p className="text-sm text-ink-secondary">{meta.detail}</p>
        </div>
        <p className="mt-3 text-label text-ink-tertiary">
          Status updated {formatUpdatedAt(status.updated_at)} · last change{' '}
          {formatUpdatedAt(status.maintenance?.updated_at)}
        </p>
      </GlassPanel>

      <GlassPanel level="ruled">
        <SectionHeader
          level={3}
          title="Change maintenance mode"
          description="A reason is required for both enabling and disabling — it is written to the audit log."
        />

        <div className="glass-sunken mt-4 rounded-control p-4">
          <Switch
            checked={enabled}
            onCheckedChange={(next) => {
              formTouched.current = true;
              setEnabled(next);
            }}
            label="Enable maintenance (block new sessions)"
          />
        </div>

        <Field label="Reason (required)" id="maintenance-reason" className="mt-4">
          {({ id }) => (
            <TextField
              id={id}
              value={reason}
              onChange={(e) => {
                formTouched.current = true;
                setReason(e.target.value);
              }}
              maxLength={200}
              placeholder="e.g. planned deployment window"
            />
          )}
        </Field>

        <div className="mt-4">
          <ConfirmButton
            label="Apply change"
            confirmLabel="Confirm change"
            variant={enabled ? 'primary' : 'secondary'}
            disabled={!canSubmit}
            summary={
              <span>
                {enabled ? 'Enable' : 'Disable'} maintenance mode? Reason: “
                {reason.trim() || '—'}”. New screening sessions will be{' '}
                {enabled ? 'blocked' : 'allowed'}.
              </span>
            }
            onConfirm={applyToggle}
          />
        </div>
      </GlassPanel>
    </div>
  );
}

function formatUpdatedAt(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}
