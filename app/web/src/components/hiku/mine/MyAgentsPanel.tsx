/**
 * "My Hiku agents" (R71 item 5, design M3): the user's own saved helpers. List (in use, archived), create
 * from scratch or a template, change, copy, archive, restore, delete an archived one, and "Use in a chat".
 * Only the signed-in user's own agents (the server scopes every query). Names and instructions are text only.
 * The form opens prefilled from Hiku's draft card too (`draft`). Edits carry the version the form was opened
 * at; a change made meanwhile answers with the server's sentence.
 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Combobox, Field, InlineNotice, Skeleton, Switch, TextArea, TextField } from '../../design';
import { cx } from '../../design/cx';
import {
  AGENT_AREAS,
  AGENT_COLOURS,
  AGENT_ICONS,
  AGENT_STYLES,
  COLOUR_CLASS,
  MINE_COPY,
  MINE_KEYS,
  mineApi,
  mineErrorText,
  type AgentDraft,
  type MyAgent,
} from '../../../lib/hiku/mine';

export const EMPTY_AGENT: AgentDraft = {
  name: '',
  icon: 'spark',
  colour: 'terracotta',
  description: '',
  instructions: '',
  inputs: [],
  answer_style: 'short',
  areas: { candidates: true, agents: true, calling: true, ashby: true, reports: true, actions: false },
  starter: '',
};

export function AgentSwatch({ agent, className }: { agent: Pick<AgentDraft, 'colour'>; className?: string }) {
  return <span aria-hidden="true" className={cx('inline-block h-2.5 w-2.5 shrink-0 rounded-full', COLOUR_CLASS[agent.colour], className)} />;
}

function AgentForm({ initial, onSaved, onCancel, editing }: { initial: AgentDraft; editing: MyAgent | null; onSaved: (a: MyAgent) => void; onCancel: () => void }) {
  const [v, setV] = useState<AgentDraft>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<AgentDraft>) => setV((old) => ({ ...old, ...patch }));
  const submit = async () => {
    if (busy || v.name.trim() === '' || v.instructions.trim() === '') return;
    setBusy(true);
    setError(null);
    try {
      const clean = { ...v, inputs: v.inputs.filter((i) => i.label.trim() !== '') };
      const { agent } = editing ? await mineApi.updateAgent(editing.id, editing.version, clean) : await mineApi.createAgent(clean);
      onSaved(agent);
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
      <Field label={MINE_COPY.agentName}>
        {({ id }) => <TextField id={id} value={v.name} maxLength={40} required onChange={(e) => set({ name: e.target.value })} />}
      </Field>
      <Field label={MINE_COPY.agentDescription}>
        {({ id }) => <TextField id={id} value={v.description} maxLength={120} onChange={(e) => set({ description: e.target.value })} />}
      </Field>
      <Field label={MINE_COPY.agentInstructions} hint={MINE_COPY.agentInstructionsHint}>
        {({ id, describedBy }) => (
          <TextArea id={id} aria-describedby={describedBy} value={v.instructions} maxLength={4000} rows={6} required onChange={(e) => set({ instructions: e.target.value })} />
        )}
      </Field>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label={MINE_COPY.agentStyle}>
          {({ id, labelId }) => (
            <Combobox
              id={id}
              labelId={labelId}
              size="md"
              searchable={false}
              value={v.answer_style}
              onChange={(next) => set({ answer_style: next as AgentDraft['answer_style'] })}
              options={AGENT_STYLES.map((s) => ({ value: s, label: MINE_COPY.agentStyles[s] }))}
              placeholder={MINE_COPY.agentStyle}
              searchLabel={MINE_COPY.agentStyle}
              listLabel={MINE_COPY.agentStyle}
            />
          )}
        </Field>
        <Field label={MINE_COPY.agentIcon}>
          {({ id, labelId }) => (
            <Combobox
              id={id}
              labelId={labelId}
              size="md"
              searchable={false}
              value={v.icon}
              onChange={(next) => set({ icon: next as AgentDraft['icon'] })}
              options={AGENT_ICONS.map((s) => ({ value: s, label: MINE_COPY.agentIconNames[s] ?? s }))}
              placeholder={MINE_COPY.agentIcon}
              searchLabel={MINE_COPY.agentIcon}
              listLabel={MINE_COPY.agentIcon}
            />
          )}
        </Field>
        <Field label={MINE_COPY.agentColour}>
          {({ id, labelId }) => (
            <Combobox
              id={id}
              labelId={labelId}
              size="md"
              searchable={false}
              value={v.colour}
              onChange={(next) => set({ colour: next as AgentDraft['colour'] })}
              options={AGENT_COLOURS.map((s) => ({ value: s, label: MINE_COPY.agentColourNames[s] ?? s }))}
              placeholder={MINE_COPY.agentColour}
              searchLabel={MINE_COPY.agentColour}
              listLabel={MINE_COPY.agentColour}
            />
          )}
        </Field>
      </div>
      <fieldset className="space-y-1.5">
        <legend className="text-label font-medium text-ink">{MINE_COPY.agentAreas}</legend>
        {AGENT_AREAS.map((area) => (
          <Switch key={area} checked={v.areas[area]} onCheckedChange={(on: boolean) => set({ areas: { ...v.areas, [area]: on } })} label={MINE_COPY.agentAreaNames[area]} />
        ))}
      </fieldset>
      <Field label={MINE_COPY.agentStarter}>
        {({ id }) => <TextField id={id} value={v.starter} maxLength={200} onChange={(e) => set({ starter: e.target.value })} />}
      </Field>
      <fieldset className="space-y-2">
        <legend className="text-label font-medium text-ink">{MINE_COPY.agentInputs}</legend>
        {v.inputs.map((input, i) => (
          <div key={i} className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
            <Field label={`${MINE_COPY.agentInputLabel} ${i + 1}`}>
              {({ id }) => <TextField id={id} value={input.label} maxLength={40} onChange={(e) => set({ inputs: v.inputs.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />}
            </Field>
            <Field label={`${MINE_COPY.agentInputHint} ${i + 1}`}>
              {({ id }) => <TextField id={id} value={input.hint} maxLength={80} onChange={(e) => set({ inputs: v.inputs.map((x, j) => (j === i ? { ...x, hint: e.target.value } : x)) })} />}
            </Field>
            <Button size="sm" variant="secondary" aria-label={`${MINE_COPY.removeInput} ${i + 1}`} onClick={() => set({ inputs: v.inputs.filter((_, j) => j !== i) })}>
              {MINE_COPY.removeInput}
            </Button>
          </div>
        ))}
        {v.inputs.length < 4 && (
          <Button size="sm" variant="secondary" onClick={() => set({ inputs: [...v.inputs, { label: '', hint: '' }] })}>
            {MINE_COPY.addInput}
          </Button>
        )}
      </fieldset>
      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onCancel} disabled={busy}>
          {MINE_COPY.cancel}
        </Button>
        <Button variant="primary" size="sm" type="submit" loading={busy}>
          {MINE_COPY.save}
        </Button>
      </div>
    </form>
  );
}

export interface MyAgentsPanelProps {
  /** Open the form prefilled (Hiku's draft card). */
  draft?: AgentDraft | null;
  onDraftUsed?: () => void;
  /** "Use in a chat": the page puts it on the open chat, or on the next one from the home page. */
  onUse: (agent: MyAgent) => void;
}

export function MyAgentsPanel({ draft, onDraftUsed, onUse }: MyAgentsPanelProps) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: MINE_KEYS.agents, queryFn: () => mineApi.agents(), retry: false });
  const [form, setForm] = useState<{ initial: AgentDraft; editing: MyAgent | null } | null>(null);
  const [said, setSaid] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (draft) {
      setForm({ initial: draft, editing: null });
      onDraftUsed?.();
    }
  }, [draft, onDraftUsed]);
  const refresh = () => client.invalidateQueries({ queryKey: MINE_KEYS.agents });
  const act = async (run: () => Promise<unknown>, done: string) => {
    setError(null);
    try {
      await run();
      setSaid(done);
      await refresh();
    } catch (e) {
      setError(mineErrorText(e, MINE_COPY.saveFailed));
    }
  };

  if (form) {
    return (
      <AgentForm
        initial={form.initial}
        editing={form.editing}
        onCancel={() => setForm(null)}
        onSaved={(a) => {
          setForm(null);
          setSaid(`${MINE_COPY.agentSaved} ${a.name}`);
          void refresh();
        }}
      />
    );
  }

  const agents = query.data?.agents ?? [];
  const inUse = agents.filter((a) => !a.archived);
  const archived = agents.filter((a) => a.archived);
  return (
    <div className="space-y-4" data-hiku-my-agents="">
      <p className="text-sm text-ink-secondary">{MINE_COPY.agentsIntro}</p>
      <p role="status" className="sr-only">
        {said}
      </p>
      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" onClick={() => setForm({ initial: EMPTY_AGENT, editing: null })}>
          {MINE_COPY.newAgent}
        </Button>
      </div>
      {query.data && query.data.templates.length > 0 && (
        <section aria-labelledby="hiku-agent-templates" className="space-y-2">
          <h3 id="hiku-agent-templates" className="text-label font-medium text-ink">
            {MINE_COPY.fromTemplate}
          </h3>
          <ul className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {query.data.templates.map(({ key, ...t }) => (
              <li key={key}>
                <button
                  type="button"
                  onClick={() => setForm({ initial: t, editing: null })}
                  className="h-full w-full rounded-card border border-line-strong bg-surface px-3 py-2 text-left transition-colors duration-hover hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                >
                  <span className="flex items-center gap-2 text-sm font-semibold text-ink">
                    <AgentSwatch agent={t} />
                    {t.name}
                  </span>
                  <span className="mt-0.5 block text-label text-ink-secondary">{t.description}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {query.isLoading ? (
        <Skeleton height={56} />
      ) : query.isError ? (
        <InlineNotice tone="danger" role="alert">
          {MINE_COPY.readFailed}
        </InlineNotice>
      ) : inUse.length === 0 ? (
        <p className="text-sm text-ink-secondary">{MINE_COPY.agentsEmpty}</p>
      ) : (
        <ul className="divide-y divide-line rounded-card border border-line-strong">
          {inUse.map((a) => (
            <li key={a.id} className="space-y-2 px-3 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <AgentSwatch agent={a} />
                <span className="min-w-0 truncate text-sm font-semibold text-ink" title={a.name}>
                  {a.name}
                </span>
              </div>
              {a.description && <p className="text-label text-ink-secondary [overflow-wrap:anywhere]">{a.description}</p>}
              <div className="flex flex-wrap gap-1.5">
                <Button size="sm" variant="primary" onClick={() => onUse(a)} aria-label={MINE_COPY.pickAgent(a.name)}>
                  {MINE_COPY.use}
                </Button>
                <Button size="sm" variant="secondary" onClick={() => setForm({ initial: a, editing: a })} aria-label={`${MINE_COPY.edit} ${a.name}`}>
                  {MINE_COPY.edit}
                </Button>
                <Button size="sm" variant="secondary" onClick={() => void act(() => mineApi.copyAgent(a.id), MINE_COPY.copy)} aria-label={`${MINE_COPY.copy} ${a.name}`}>
                  {MINE_COPY.copy}
                </Button>
                <Button size="sm" variant="secondary" onClick={() => void act(() => mineApi.archiveAgent(a.id, a.version, true), MINE_COPY.archive)} aria-label={`${MINE_COPY.archive} ${a.name}`}>
                  {MINE_COPY.archive}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {archived.length > 0 && (
        <section aria-labelledby="hiku-agents-archived" className="space-y-2">
          <h3 id="hiku-agents-archived" className="text-label font-medium text-ink">
            {MINE_COPY.archivedHeading}
          </h3>
          <ul className="divide-y divide-line rounded-card border border-line">
            {archived.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-sm text-ink-secondary" title={a.name}>
                  {a.name}
                </span>
                <Button size="sm" variant="secondary" onClick={() => void act(() => mineApi.archiveAgent(a.id, a.version, false), MINE_COPY.restore)} aria-label={`${MINE_COPY.restore} ${a.name}`}>
                  {MINE_COPY.restore}
                </Button>
                <Button size="sm" variant="danger-quiet" onClick={() => void act(() => mineApi.deleteAgent(a.id), MINE_COPY.delete)} aria-label={`${MINE_COPY.delete} ${a.name}`}>
                  {MINE_COPY.delete}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
