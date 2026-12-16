/**
 * The two slice M cards in the chat (server-built, checked in full by parseMineCard):
 *
 *   memory_proposal  "Save to memory?" with the user's own words. Nothing is saved until Save is pressed;
 *                    the server checks the text again. "Not now" saves nothing.
 *   agent_proposal   Hiku's draft of a "My Hiku agent". "Open in the form" opens it prefilled; the user edits
 *                    and saves there. Nothing is saved from the card.
 *
 * Everything on a card is text (never markup). The page provides the chat id and the form opener through
 * HikuMineContext.
 */
import { createContext, useContext, useState } from 'react';
import { Button, InlineNotice } from '../../design';
import { MINE_COPY, mineApi, mineErrorText, type AgentDraft, type MineCard } from '../../../lib/hiku/mine';
import { AgentSwatch } from './MyAgentsPanel';

export interface HikuMineContextValue {
  conversationId: string | null;
  openAgentDraft: (draft: AgentDraft) => void;
  onMemorySaved?: () => void;
}

export const HikuMineContext = createContext<HikuMineContextValue>({ conversationId: null, openAgentDraft: () => undefined });

function MemoryProposal({ memory }: { memory: Extract<MineCard, { kind: 'memory_proposal' }>['memory'] }) {
  const ctx = useContext(HikuMineContext);
  const [state, setState] = useState<'open' | 'saving' | 'saved' | 'dismissed'>('open');
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setState('saving');
    setError(null);
    try {
      await mineApi.saveMemory({ kind: memory.kind, subject: memory.subject === 'general' ? undefined : memory.subject, text: memory.text, ...(ctx.conversationId ? { source_conversation_id: ctx.conversationId } : {}) });
      setState('saved');
      ctx.onMemorySaved?.();
    } catch (e) {
      setState('open');
      setError(mineErrorText(e, MINE_COPY.saveFailed));
    }
  };
  return (
    <section data-hiku-card="memory_proposal" aria-label={MINE_COPY.proposalHeading} className="space-y-2 rounded-card border border-line-strong bg-surface px-4 py-3">
      <h3 className="text-sm font-semibold text-ink">{MINE_COPY.proposalHeading}</h3>
      <blockquote className="border-l-2 border-line-strong pl-3 text-sm text-ink [overflow-wrap:anywhere]">{memory.text}</blockquote>
      <p className="text-label text-ink-secondary">
        {MINE_COPY.memoryKinds[memory.kind]} · {memory.subject === 'general' ? MINE_COPY.general : memory.subject}
      </p>
      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      {state === 'saved' || state === 'dismissed' ? (
        <p role="status" className="text-label text-ink-secondary">
          {state === 'saved' ? MINE_COPY.proposalSaved : MINE_COPY.proposalDismissed}
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="primary" loading={state === 'saving'} onClick={() => void save()}>
            {MINE_COPY.proposalSave}
          </Button>
          <Button size="sm" variant="secondary" disabled={state === 'saving'} onClick={() => setState('dismissed')}>
            {MINE_COPY.proposalDismiss}
          </Button>
        </div>
      )}
    </section>
  );
}

function AgentProposal({ agent }: { agent: AgentDraft }) {
  const ctx = useContext(HikuMineContext);
  return (
    <section data-hiku-card="agent_proposal" aria-label={MINE_COPY.agentProposalHeading} className="space-y-2 rounded-card border border-line-strong bg-surface px-4 py-3">
      <h3 className="text-sm font-semibold text-ink">{MINE_COPY.agentProposalHeading}</h3>
      <p className="flex items-center gap-2 text-sm font-medium text-ink">
        <AgentSwatch agent={agent} />
        <span className="min-w-0 [overflow-wrap:anywhere]">{agent.name}</span>
      </p>
      {agent.description && <p className="text-label text-ink-secondary [overflow-wrap:anywhere]">{agent.description}</p>}
      <p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-label text-ink [overflow-wrap:anywhere]">{agent.instructions}</p>
      <Button size="sm" variant="primary" onClick={() => ctx.openAgentDraft(agent)}>
        {MINE_COPY.agentProposalOpen}
      </Button>
    </section>
  );
}

export function MineCardView({ card }: { card: MineCard }) {
  return card.kind === 'memory_proposal' ? <MemoryProposal memory={card.memory} /> : <AgentProposal agent={card.agent} />;
}
