/**
 * Slice M on the Ask Hiku page, in one hook, so the page only mounts what it returns (small, marked mount
 * points in AskHikuPage, HikuHome and Composer):
 *
 *   buttons   "Memory" and "My Hiku agents" (each opens a side panel; shown only when its switch is on)
 *   panels    the two side panels
 *   chip      "Answering as <agent>" with Remove, above the composer (the chat's agent, or the one picked
 *             on the home page for the next chat)
 *   mention   the composer's "@" menu
 *   home      the home page block: what needs you today, and your agents to pick from
 *   context   for the cards in the chat (the chat id, opening Hiku's agent draft in the form)
 *   applyTo   called by the page right after it creates a chat from the home page: puts the picked agent on it
 */
import { useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, InlineNotice, SlideOver } from '../../design';
import { MINE_COPY, MINE_KEYS, mineApi, mineErrorText, type AgentDraft, type MyAgent } from '../../../lib/hiku/mine';
import { useHikuHealth } from '../../../lib/hiku/queries';
import { AttentionBlock } from './AttentionBlock';
import { useAgentMention, type ComposerMention } from './AgentMention';
import { MemoryPanel } from './MemoryPanel';
import { AgentSwatch, MyAgentsPanel } from './MyAgentsPanel';
import type { HikuMineContextValue } from './MineCards';

const TOUCH = 'min-h-11 sm:min-h-0';

export interface HikuMine {
  buttons: ReactNode;
  /** The same two as items of the chat's "More" menu (a phone's header has no room for two more buttons). */
  menuItems: Array<{ key: string; label: string; haspopup: 'dialog'; onSelect: () => void }>;
  panels: ReactNode;
  chip: ReactNode;
  mention: ComposerMention | undefined;
  home: ReactNode;
  context: HikuMineContextValue;
  /** True when the picked agent is on the new chat (or none was picked); false shows the failure (review N6). */
  applyTo: (conversationId: string) => Promise<boolean>;
}

export function useHikuMine(input: { conversationId: string | null; text: string; onText: (v: string) => void; menuRef?: RefObject<HTMLElement | null> }): HikuMine {
  const client = useQueryClient();
  const { conversationId } = input;
  // Which parts are on comes from the page's own health read (`capabilities_on`): with the switches off the
  // page asks nothing of slice M at all (no extra read, no failed request).
  const health = useHikuHealth();
  const on = new Set(health.data?.capabilities_on ?? []);
  const agentsOn = on.has('user_agents');
  const memoryOn = on.has('memory');
  const attentionOn = on.has('reads');
  const agentsQuery = useQuery({ queryKey: MINE_KEYS.agents, queryFn: () => mineApi.agents(), enabled: agentsOn, retry: false });
  const chatAgentQuery = useQuery({
    queryKey: MINE_KEYS.chatAgent(conversationId ?? ''),
    queryFn: () => mineApi.chatAgent(conversationId as string),
    enabled: agentsOn && conversationId !== null,
    retry: false,
  });
  const [pending, setPending] = useState<MyAgent | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [draft, setDraft] = useState<AgentDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const memoryRef = useRef<HTMLButtonElement>(null);
  const agentsRef = useRef<HTMLButtonElement>(null);
  // Focus goes back to what opened the panel: its button, or the "More" menu's trigger.
  const [fromMenu, setFromMenu] = useState(false);
  const back = (ref: RefObject<HTMLButtonElement | null>) => (fromMenu && input.menuRef ? input.menuRef : ref);

  const agents = useMemo(() => (agentsQuery.data?.agents ?? []).filter((a) => !a.archived), [agentsQuery.data]);
  const current = conversationId ? (chatAgentQuery.data?.agent ?? null) : pending;

  const pick = useCallback(
    async (agent: MyAgent) => {
      setError(null);
      if (!conversationId) {
        setPending(agent);
        return;
      }
      try {
        const { agent: set } = await mineApi.setChatAgent(conversationId, agent.id);
        client.setQueryData(MINE_KEYS.chatAgent(conversationId), { agent: set });
      } catch (e) {
        setError(mineErrorText(e, MINE_COPY.agentSetFailed));
      }
    },
    [client, conversationId],
  );

  const remove = async () => {
    setError(null);
    if (!conversationId) {
      setPending(null);
      return;
    }
    try {
      await mineApi.clearChatAgent(conversationId);
      client.setQueryData(MINE_KEYS.chatAgent(conversationId), { agent: null });
    } catch (e) {
      setError(mineErrorText(e, MINE_COPY.agentSetFailed));
    }
  };

  const applyTo = async (newId: string): Promise<boolean> => {
    if (!pending || !agentsOn) return true;
    try {
      const { agent } = await mineApi.setChatAgent(newId, pending.id);
      client.setQueryData(MINE_KEYS.chatAgent(newId), { agent });
      return true;
    } catch {
      // Review N6: said, not swallowed. The chat still opens; the chip shows the failure.
      setError(MINE_COPY.agentNotApplied);
      return false;
    } finally {
      setPending(null);
    }
  };

  const mention = useAgentMention({ value: input.text, onChange: input.onText, agents: agentsOn ? agents : [], onPick: (a) => void pick(a) });

  const buttons = (
    <>
      {memoryOn && (
        <Button ref={memoryRef} size="sm" className={TOUCH} onClick={() => { setFromMenu(false); setMemoryOpen(true); }}>
          {MINE_COPY.memoryButton}
        </Button>
      )}
      {agentsOn && (
        <Button ref={agentsRef} size="sm" className={TOUCH} onClick={() => { setFromMenu(false); setAgentsOpen(true); }}>
          {MINE_COPY.agentsButton}
        </Button>
      )}
    </>
  );

  const menuItems: HikuMine['menuItems'] = [
    ...(memoryOn ? [{ key: 'hiku-memory', label: MINE_COPY.memoryButton, haspopup: 'dialog' as const, onSelect: () => { setFromMenu(true); setMemoryOpen(true); } }] : []),
    ...(agentsOn ? [{ key: 'hiku-my-agents', label: MINE_COPY.agentsButton, haspopup: 'dialog' as const, onSelect: () => { setFromMenu(true); setAgentsOpen(true); } }] : []),
  ];

  const panels = (
    <>
      {memoryOn && (
        <SlideOver open={memoryOpen} onClose={() => setMemoryOpen(false)} title={MINE_COPY.memoryHeading} idPrefix="hiku-memory" returnFocusRef={back(memoryRef)}>
          <MemoryPanel />
        </SlideOver>
      )}
      {agentsOn && (
        <SlideOver open={agentsOpen} onClose={() => setAgentsOpen(false)} title={MINE_COPY.agentsHeading} idPrefix="hiku-my-agents" returnFocusRef={back(agentsRef)} size="wide">
          <MyAgentsPanel
            draft={draft}
            onDraftUsed={() => setDraft(null)}
            onUse={(a) => {
              void pick(a);
              setAgentsOpen(false);
            }}
          />
        </SlideOver>
      )}
    </>
  );

  const chip =
    current || error ? (
      <div className="mb-2 flex flex-wrap items-center gap-2" data-hiku-agent-chip="">
        {current && (
          <span className="inline-flex min-h-8 max-w-full items-center gap-2 rounded-control border border-line-strong bg-surface-secondary px-2 text-label text-ink">
            <AgentSwatch agent={current} />
            <span className="text-ink-secondary">{MINE_COPY.answeringAs}</span>
            <span className="min-w-0 truncate font-medium" title={current.name}>
              {current.name}
            </span>
            <button
              type="button"
              onClick={() => void remove()}
              aria-label={MINE_COPY.removeAgentLabel(current.name)}
              className="min-h-8 font-medium underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
            >
              {MINE_COPY.removeAgent}
            </button>
          </span>
        )}
        {error && (
          <InlineNotice tone="danger" role="alert">
            {error}
          </InlineNotice>
        )}
      </div>
    ) : null;

  const home = (
    <div className="mt-6 w-full space-y-3 text-left" data-hiku-mine-home="">
      {attentionOn && <AttentionBlock />}
      {agentsOn && agents.length > 0 && (
        <section aria-labelledby="hiku-home-agents" className="space-y-2">
          <h2 id="hiku-home-agents" className="text-label font-medium text-ink">
            {MINE_COPY.homeAgents}
          </h2>
          <ul className="flex flex-wrap gap-2">
            {agents.slice(0, 8).map((a) => (
              <li key={a.id}>
                <button
                  type="button"
                  aria-pressed={pending?.id === a.id}
                  onClick={() => {
                    void pick(a);
                    if (a.starter && input.text.trim() === '') input.onText(a.starter);
                  }}
                  className="inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong bg-surface px-3 text-sm text-ink transition-colors duration-hover hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink aria-pressed:border-ink aria-pressed:bg-surface-secondary"
                >
                  <AgentSwatch agent={a} />
                  <span className="max-w-[16rem] truncate">{a.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );

  const context: HikuMineContextValue = {
    conversationId,
    openAgentDraft: (d) => {
      setDraft(d);
      setAgentsOpen(true);
    },
    onMemorySaved: () => void client.invalidateQueries({ queryKey: ['hiku-mine', 'memories'] }),
  };

  return { buttons, menuItems, panels, chip, mention, home, context, applyTo };
}
