/**
 * The Agents page's Lexy side, `/roles/lexy` (design 1.1 item 1, 7.1): the built-in mock call role-play
 * and every structured interview bot, "Show archived", and "New interview bot".
 *
 * Reached only when GET /api/me says `lexy_bots: true` (the route's gate in App.tsx); the Christy / Lexy
 * control at the top goes back to today's Agents page. Who sees what mirrors the agents: an admin and
 * an interviewer see and edit every bot, whoever owns it, and the API answers by that rule.
 */
import { useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Button,
  ErrorPanel,
  GlassPanel,
  LoadingPanel,
  PageHeader,
  SectionHeader,
  Switch,
} from '../components/design';
import { AgentsLaneSwitch } from '../components/agents/AgentsLaneSwitch';
import { BotList } from '../components/lexy-bots/BotList';
import { NewBotDialog } from '../components/lexy-bots/NewBotDialog';
import { useAuthMe, useAuthRole } from '../lib/auth';
import { hasFullAccess } from '../lib/roles';
import { lexyBotErrorCopy, lexyBotKeys, lexyBotsEnabledFor, listLexyBots } from '../lib/lexy-bots';
import { useAppQuery, useAppQueryClient, useQueryPrefix } from '../lib/query/scope';

const LIST_HEADING = 'lexy-bots-heading';

export function LexyBotsPage() {
  const role = useAuthRole();
  // The route's gate already keeps everyone without the flag out; the page checks too, so it never
  // reads or shows a bot for them however it is reached.
  const enabled = lexyBotsEnabledFor(useAuthMe());
  const canCreate = hasFullAccess(role);
  const prefix = useQueryPrefix();
  const cache = useAppQueryClient();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const archived = params.get('archived') === '1';
  const query = useAppQuery(
    {
      queryKey: lexyBotKeys.list(prefix, archived),
      queryFn: ({ signal }) => listLexyBots(archived, signal),
      staleTime: 0,
      enabled,
    },
    cache,
  );
  const [creating, setCreating] = useState(false);
  const newButton = useRef<HTMLButtonElement>(null);

  const data = query.data;
  const bots = data?.bots ?? [];
  const live = bots.filter((bot) => bot.status === 'live').length;
  const summary = data
    ? `${bots.length} interview ${bots.length === 1 ? 'bot' : 'bots'}${live ? `, ${live} live` : ''}, and the built-in mock call`
    : undefined;

  if (!enabled) return null;
  return (
    <div className="space-y-6">
      <AgentsLaneSwitch current="lexy" />
      <PageHeader
        title="AI screening bots"
        description="Lexy runs the R1 interview. Each job uses the mock call role-play unless an interview bot is attached to it."
        actions={
          canCreate ? (
            <Button ref={newButton} variant="primary" aria-haspopup="dialog" onClick={() => setCreating(true)}>
              New interview bot
            </Button>
          ) : undefined
        }
      />

      {query.error && (
        <ErrorPanel message={lexyBotErrorCopy(query.error, 'Interview bots could not load.')} onRetry={() => void query.refetch()} />
      )}
      {!query.error && !data && <LoadingPanel label="Loading interview bots…" />}
      {data && (
        <GlassPanel level="ruled">
          <SectionHeader
            id={LIST_HEADING}
            title="Lexy's interviews"
            description={summary}
            actions={
              <Switch
                size="sm"
                label="Show archived"
                checked={archived}
                onCheckedChange={(on) =>
                  setParams((prev) => {
                    const next = new URLSearchParams(prev);
                    if (on) next.set('archived', '1');
                    else next.delete('archived');
                    return next;
                  }, { replace: true })
                }
              />
            }
          />
          <BotList roleplayName={data.roleplay.name} bots={bots} headingId={LIST_HEADING} />
          {bots.length === 0 && (
            <p className="mt-2 border-t border-glass-ring pt-4 text-label text-ink-secondary">
              {archived ? 'No interview bots yet, archived or not.' : 'No interview bots yet. Create one to ask your own questions in the R1 interview.'}
            </p>
          )}
        </GlassPanel>
      )}

      <NewBotDialog
        open={creating}
        returnFocusRef={newButton}
        onClose={() => setCreating(false)}
        onCreated={(bot) => {
          setCreating(false);
          void cache.client.invalidateQueries({ queryKey: lexyBotKeys.all(prefix) });
          navigate(`/roles/lexy/${encodeURIComponent(bot.id)}`);
        }}
      />
    </div>
  );
}
