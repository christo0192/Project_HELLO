/**
 * Mission Control: "Changes made through Hiku" (R71). Every confirmed live action and every saved draft
 * made through Ask Hiku, with the account that made it as it was then, what changed, and how it ended.
 *
 * Data: GET /api/hiku/changes?account&action&from&to&limit (admins only; 404 to anyone else or while Ask Hiku
 * is off, shown here as "not available"). Filters, all on the server: account (part of the e-mail), action,
 * and a date range in India time. CSV of the rows shown.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient, ApiError } from '../../lib/api-client';
import {
  Combobox,
  Button,
  EmptyPanel,
  ErrorPanel,
  Field,
  LoadingPanel,
  SectionHeader,
  TBody,
  TextField,
  THead,
  Table,
  Td,
  Th,
  Tr,
} from '../design';

export interface HikuChangeRow {
  id: string;
  createdAt: string;
  completedAt: string | null;
  source: 'confirm' | 'draft';
  action: string;
  actorEmail: string | null;
  actorRole: string;
  targetKind: string | null;
  targetName: string | null;
  before: string | null;
  after: string | null;
  detail: string | null;
  outcome: string;
  outcomeCode: string | null;
}

/** The actions a person may filter by, with plain names. */
export const HIKU_CHANGE_ACTIONS: ReadonlyArray<[string, string]> = [
  ['ashby.add_note', 'Note added in Ashby'],
  ['ashby.move_stage', 'Moved in Ashby'],
  ['ashby.create_mapping', 'Job mapped'],
  ['ashby.enable_mapping', 'Job put live'],
  ['ashby.pause_mapping', 'Job paused'],
  ['ashby.map_ai_interview', 'Lexy put on a job'],
  ['dialler.pause_all', 'All calling halted'],
  ['dialler.resume', 'Calling resumed'],
  ['agents.create_draft', 'Agent created'],
  ['agents.update', 'Agent changed'],
  ['agents.duplicate', 'Agent copied'],
  ['scorecard.set', 'Scorecard set'],
  ['scorebar.create_metric', 'Metric created'],
];
const ACTION_NAME = new Map(HIKU_CHANGE_ACTIONS);

const OUTCOME_TEXT: Record<string, string> = {
  started: 'Running',
  done: 'Done',
  different: 'Done, but read back different',
  failed: 'Failed',
  unclear: 'Unclear',
  not_run: 'Not run',
};

const when = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
};

/** One CSV cell: quoted, a leading = + - @ neutralised so a spreadsheet never runs it. */
export function csvCell(value: string | null | undefined): string {
  let v = value ?? '';
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return `"${v.replace(/"/g, '""')}"`;
}

export function changesCsv(rows: readonly HikuChangeRow[]): string {
  const head = ['When (IST)', 'Account', 'Role', 'Action', 'Source', 'Target', 'Before', 'After', 'Outcome'];
  const lines = rows.map((r) => [
    when(r.createdAt), r.actorEmail, r.actorRole, ACTION_NAME.get(r.action) ?? r.action, r.source === 'confirm' ? 'Confirmed card' : 'Saved draft',
    r.targetName, r.before, r.after, OUTCOME_TEXT[r.outcome] ?? r.outcome,
  ].map(csvCell).join(','));
  return [head.map(csvCell).join(','), ...lines].join('\r\n');
}

const PAGE = 500;

export function HikuChangesSection() {
  const [rows, setRows] = useState<HikuChangeRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState('');
  const [action, setAction] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [offset, setOffset] = useState(0);
  const gen = useRef(0);

  const load = useCallback(() => {
    const mine = ++gen.current;
    setError(null);
    setRows(null);
    const q = new URLSearchParams({ limit: String(PAGE) });
    if (account.trim()) q.set('account', account.trim());
    if (action) q.set('action', action);
    if (from) q.set('from', `${from}T00:00:00+05:30`);
    // Inclusive to the end of that India day: the next day's start, exclusive.
    if (to) q.set('to', new Date(Date.parse(`${to}T00:00:00+05:30`) + 86_400_000).toISOString());
    if (offset > 0) q.set('offset', String(offset));
    apiClient
      .request<{ data: { changes: HikuChangeRow[] } }>(`/api/hiku/changes?${q.toString()}`)
      .then((r) => {
        if (mine === gen.current) setRows(r.data.changes);
      })
      .catch((e: unknown) => {
        if (mine !== gen.current) return;
        setError(e instanceof ApiError && e.status === 404 ? 'Not available: Ask Hiku is off, or this account is not an admin.' : 'The change log could not load.');
      });
  }, [account, action, from, to, offset]);

  // Typing in the account box asks again after a short pause, not on every key.
  useEffect(() => {
    const t = setTimeout(load, account ? 400 : 0);
    return () => clearTimeout(t);
  }, [load, account]);

  const shown = rows ?? [];

  function downloadCsv() {
    const blob = new Blob([changesCsv(shown)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'hiku-changes.csv';
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-5">
      <SectionHeader
        level={2}
        title="Changes made through Hiku"
        description="Every change confirmed on a Hiku card and every draft Hiku saved, with the account that made it."
        actions={
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" onClick={load}>
              Refresh
            </Button>
            <Button size="sm" variant="secondary" onClick={downloadCsv} disabled={shown.length === 0}>
              Download CSV
            </Button>
          </div>
        }
      />
      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Account">{({ id }) => <TextField id={id} value={account} onChange={(e) => { setAccount(e.target.value); setOffset(0); }} placeholder="Any account" />}</Field>
        <Field label="Action">
          {({ id, labelId }) => (
            <Combobox
              id={id}
              labelId={labelId}
              size="md"
              searchable={false}
              floating
              value={action}
              onChange={(next) => { setAction(next); setOffset(0); }}
              options={[{ value: '', label: 'Any action' }, ...HIKU_CHANGE_ACTIONS.map(([value, label]) => ({ value, label }))]}
              placeholder="Any action"
              searchLabel="Action"
              listLabel="Actions"
            />
          )}
        </Field>
        <Field label="From (India time)">{({ id }) => <TextField id={id} type="date" value={from} onChange={(e) => { setFrom(e.target.value); setOffset(0); }} />}</Field>
        <Field label="To (India time)">{({ id }) => <TextField id={id} type="date" value={to} onChange={(e) => { setTo(e.target.value); setOffset(0); }} />}</Field>
      </div>
      {error ? (
        <ErrorPanel message={error} onRetry={load} />
      ) : !rows ? (
        <LoadingPanel label="Loading the change log…" />
      ) : shown.length === 0 ? (
        <EmptyPanel title="No changes" hint="Changes appear here once someone confirms a Hiku card or Hiku saves a draft." />
      ) : (
        <>
        <Table bare flush caption="Changes made through Hiku: when, account, action, target, before and after, outcome" maxHeight="34rem">
          <THead>
            <Tr>
              <Th>When</Th>
              <Th>Account</Th>
              <Th>Action</Th>
              <Th>Target</Th>
              <Th>Before</Th>
              <Th>After</Th>
              <Th>Outcome</Th>
            </Tr>
          </THead>
          <TBody>
            {shown.map((r) => (
              <Tr key={r.id}>
                <Td>{when(r.createdAt)}</Td>
                <Td>{r.actorEmail ?? 'Account removed'}</Td>
                <Td>{ACTION_NAME.get(r.action) ?? r.action}</Td>
                <Td>{r.targetName ?? ''}</Td>
                <Td>{r.before ?? ''}</Td>
                <Td>{r.after ?? ''}</Td>
                <Td>{OUTCOME_TEXT[r.outcome] ?? r.outcome}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
        <div className="mt-3 flex items-center gap-2">
          <Button size="sm" variant="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            Newer
          </Button>
          <Button size="sm" variant="secondary" disabled={shown.length < PAGE} onClick={() => setOffset(offset + PAGE)}>
            Older
          </Button>
          <span className="text-ink-secondary">
            Rows {offset + 1} to {offset + shown.length}
          </span>
        </div>
        </>
      )}
    </div>
  );
}
