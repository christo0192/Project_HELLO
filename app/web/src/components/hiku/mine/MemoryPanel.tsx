/**
 * The Memory panel (R71 item 4, design M2): list, search, add, edit, forget one, forget everything (with a
 * confirmation). Only the signed-in user's own memories (the server scopes every query). Stored text is
 * rendered as text only. Every control is a native element with a visible label.
 */
import { useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Combobox, Dialog, Field, InlineNotice, Skeleton, TextField } from '../../design';
import { MINE_COPY, MINE_KEYS, mineApi, mineErrorText, type Memory, type MemoryKind } from '../../../lib/hiku/mine';

const KINDS: MemoryKind[] = ['preference', 'person', 'job', 'note'];

interface FormValue {
  kind: MemoryKind;
  subject: string;
  text: string;
}

function MemoryForm({ initial, onSave, onCancel, submitLabel }: { initial: FormValue; onSave: (v: FormValue) => Promise<void>; onCancel?: () => void; submitLabel: string }) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (value.text.trim() === '' || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSave({ ...value, subject: value.subject.trim(), text: value.text.trim() });
    } catch (e) {
      setError(mineErrorText(e, MINE_COPY.saveFailed));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Field label={MINE_COPY.memoryText}>
        {({ id, describedBy }) => (
          <TextField id={id} aria-describedby={describedBy} value={value.text} maxLength={400} onChange={(e) => setValue({ ...value, text: e.target.value })} required />
        )}
      </Field>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[10rem_1fr]">
        <Field label={MINE_COPY.memoryKind}>
          {({ id, labelId }) => (
            <Combobox
              id={id}
              labelId={labelId}
              size="md"
              searchable={false}
              value={value.kind}
              onChange={(kind) => setValue({ ...value, kind: kind as MemoryKind })}
              options={KINDS.map((k) => ({ value: k, label: MINE_COPY.memoryKinds[k] }))}
              placeholder={MINE_COPY.memoryKinds.note}
              searchLabel={MINE_COPY.memoryKind}
              listLabel={MINE_COPY.memoryKind}
            />
          )}
        </Field>
        <Field label={MINE_COPY.memorySubject}>
          {({ id }) => <TextField id={id} value={value.subject === 'general' ? '' : value.subject} maxLength={80} onChange={(e) => setValue({ ...value, subject: e.target.value })} />}
        </Field>
      </div>
      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel && (
          <Button variant="secondary" size="sm" onClick={onCancel} disabled={busy}>
            {MINE_COPY.cancel}
          </Button>
        )}
        <Button variant="primary" size="sm" type="submit" loading={busy}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

export function MemoryPanel() {
  const client = useQueryClient();
  const searchId = useId();
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [forgetting, setForgetting] = useState(false);
  const [said, setSaid] = useState('');
  const [error, setError] = useState<string | null>(null);
  const forgetAllRef = useRef<HTMLButtonElement>(null);
  const query = useQuery({ queryKey: MINE_KEYS.memories(q.trim()), queryFn: () => mineApi.memories(q.trim()), retry: false });
  const refresh = () => client.invalidateQueries({ queryKey: ['hiku-mine', 'memories'] });

  const forget = async (m: Memory) => {
    setError(null);
    try {
      await mineApi.deleteMemory(m.id);
      setSaid(`${MINE_COPY.forget}: ${m.text.slice(0, 60)}`);
      await refresh();
    } catch (e) {
      setError(mineErrorText(e, MINE_COPY.saveFailed));
    }
  };

  const forgetAll = async () => {
    setForgetting(true);
    setError(null);
    try {
      const { deleted } = await mineApi.forgetAll();
      setSaid(MINE_COPY.forgotAll(deleted));
      setConfirmAll(false);
      await refresh();
    } catch (e) {
      setError(mineErrorText(e, MINE_COPY.saveFailed));
    } finally {
      setForgetting(false);
    }
  };

  const memories = query.data?.memories ?? [];
  return (
    <div className="space-y-4" data-hiku-memory="">
      <p className="text-sm text-ink-secondary">{MINE_COPY.memoryIntro}</p>
      <p role="status" className="sr-only">
        {said}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor={searchId} className="mb-1 block text-label font-medium text-ink">
            {MINE_COPY.memorySearch}
          </label>
          <TextField id={searchId} type="search" value={q} maxLength={80} onChange={(e) => setQ(e.target.value)} />
        </div>
        {query.data && <span className="pb-2 text-label text-ink-secondary">{MINE_COPY.memoryCount(query.data.total, query.data.limit)}</span>}
      </div>
      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      {adding ? (
        <div className="rounded-card border border-line-strong p-3">
          <MemoryForm
            initial={{ kind: 'preference', subject: '', text: '' }}
            submitLabel={MINE_COPY.save}
            onCancel={() => setAdding(false)}
            onSave={async (v) => {
              await mineApi.saveMemory({ kind: v.kind, subject: v.subject || undefined, text: v.text });
              setAdding(false);
              setSaid(MINE_COPY.proposalSaved);
              await refresh();
            }}
          />
        </div>
      ) : (
        <Button size="sm" onClick={() => setAdding(true)}>
          {MINE_COPY.memoryAdd}
        </Button>
      )}
      {query.isLoading ? (
        <div className="space-y-2" aria-busy="true">
          <Skeleton height={40} />
          <Skeleton height={40} />
        </div>
      ) : query.isError ? (
        <InlineNotice tone="danger" role="alert">
          {MINE_COPY.readFailed}
        </InlineNotice>
      ) : memories.length === 0 ? (
        <p className="text-sm text-ink-secondary">{q.trim() ? MINE_COPY.memoryNone : MINE_COPY.memoryEmpty}</p>
      ) : (
        <ul className="divide-y divide-line rounded-card border border-line-strong">
          {memories.map((m) => (
            <li key={m.id} className="px-3 py-2.5">
              {editing === m.id ? (
                <MemoryForm
                  initial={{ kind: m.kind, subject: m.subject, text: m.text }}
                  submitLabel={MINE_COPY.save}
                  onCancel={() => setEditing(null)}
                  onSave={async (v) => {
                    await mineApi.updateMemory(m.id, { kind: v.kind, subject: v.subject || 'general', text: v.text });
                    setEditing(null);
                    await refresh();
                  }}
                />
              ) : (
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-ink [overflow-wrap:anywhere]">{m.text}</p>
                    <p className="text-label text-ink-secondary">
                      {MINE_COPY.memoryKinds[m.kind]} · {m.subject === 'general' ? MINE_COPY.general : m.subject}
                    </p>
                  </div>
                  <div className="flex gap-1">
                    <Button size="sm" variant="secondary" onClick={() => setEditing(m.id)} aria-label={`${MINE_COPY.edit}: ${m.text.slice(0, 60)}`}>
                      {MINE_COPY.edit}
                    </Button>
                    <Button size="sm" variant="secondary" onClick={() => void forget(m)} aria-label={`${MINE_COPY.forget}: ${m.text.slice(0, 60)}`}>
                      {MINE_COPY.forget}
                    </Button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {(query.data?.total ?? 0) > 0 && (
        <Button ref={forgetAllRef} size="sm" variant="secondary" onClick={() => setConfirmAll(true)}>
          {MINE_COPY.forgetAll}
        </Button>
      )}
      <Dialog
        open={confirmAll}
        onClose={() => setConfirmAll(false)}
        title={MINE_COPY.forgetAllTitle}
        description={MINE_COPY.forgetAllBody}
        idPrefix="hiku-forget-all"
        returnFocusRef={forgetAllRef}
        busy={forgetting}
      >
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={() => setConfirmAll(false)} disabled={forgetting}>
            {MINE_COPY.cancel}
          </Button>
          <Button variant="danger" loading={forgetting} onClick={() => void forgetAll()}>
            {MINE_COPY.forgetAll}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
