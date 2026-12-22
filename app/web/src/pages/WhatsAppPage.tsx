/**
 * WhatsApp (M052 design 6.2): one page for both WhatsApp bots. Christy messages candidates before
 * her phone screening calls; Lexy invites candidates to the AI interview on Google Meet and chats
 * with them about it. Tabs: Overview (switches, today, setup), Chats, Questions to answer,
 * Approved answers, Invite.
 *
 * Roles (the API checks every call again): an admin does everything here; a viewer who types the address
 * may read. An interviewer may not open it (owner, 2026-12-22): they get "Not available to your role" and
 * nothing is requested. What they need is on the candidate's own page (WhatsAppPanel). The route is NOT
 * behind `requireRole` (App.tsx): that gate matches one exact role. A shared view-only visitor never reaches here (ProtectedRoute).
 *
 * Everything ships switched off. Nothing on this page sends a message by itself.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { ApiError } from '../lib/api-client';
import { useAuthRole } from '../lib/auth';
import type { WhatsappOverview } from '../lib/whatsapp';
import type { CandidateAshbyJob } from '../types';
import { EmptyPanel, ErrorPanel, GlassPanel, LoadingPanel, PageHeader } from '../components/design';
import { Tabs, type TabItem } from '../components/talent/Tabs';
import { WhatsappAnswersTab } from '../components/whatsapp/WhatsappAnswersTab';
import { WhatsappConversationsTab } from '../components/whatsapp/WhatsappConversationsTab';
import { WhatsappInviteTab } from '../components/whatsapp/WhatsappInviteTab';
import { WhatsappOverviewTab } from '../components/whatsapp/WhatsappOverviewTab';
import { WhatsappQuestionsTab } from '../components/whatsapp/WhatsappQuestionsTab';
import { whatsappErrorLine } from '../components/whatsapp/whatsappErrors';
import { WhatsAppIcon } from '../components/whatsapp/WhatsAppIcon';

export type WhatsappTab = 'overview' | 'chats' | 'questions' | 'answers' | 'invite';
const TABS: readonly WhatsappTab[] = ['overview', 'chats', 'questions', 'answers', 'invite'];

type OverviewState =
  | { status: 'loading' }
  | { status: 'ready'; overview: WhatsappOverview }
  | { status: 'denied' }
  | { status: 'missing' }
  | { status: 'failed'; message: string };

export function WhatsAppPage() {
  const role = useAuthRole();
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab: WhatsappTab = TABS.includes(tabParam as WhatsappTab) ? (tabParam as WhatsappTab) : 'overview';
  const [state, setState] = useState<OverviewState>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [jobs, setJobs] = useState<CandidateAshbyJob[]>([]);
  const [chatsNeedTeam, setChatsNeedTeam] = useState(false);

  // An allow list: who may open the page. Anyone else asks the API nothing.
  const mayOpen = role === 'admin' || role === 'viewer';

  useEffect(() => {
    if (!mayOpen) return undefined;
    const ctrl = new AbortController();
    if (reload === 0) setState({ status: 'loading' });
    api
      .getWhatsappOverview(ctrl.signal)
      .then((overview) => {
        if (!ctrl.signal.aborted) setState({ status: 'ready', overview });
      })
      .catch((e: unknown) => {
        if (ctrl.signal.aborted) return;
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) setState({ status: 'denied' });
        else if (e instanceof ApiError && e.status === 404) setState({ status: 'missing' });
        else setState({ status: 'failed', message: whatsappErrorLine(e, 'load') });
      });
    return () => ctrl.abort();
  }, [mayOpen, role, reload]);

  // Job names for answers (per job) and the Invite tab's picker. A failure leaves the list empty.
  useEffect(() => {
    if (!mayOpen) return;
    let live = true;
    api
      .listCandidateAshbyJobs()
      .then((res) => {
        if (live) setJobs(Array.isArray(res?.jobs) ? res.jobs : []);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [mayOpen, role]);

  const refresh = useCallback(() => setReload((n) => n + 1), []);

  const select = useCallback(
    (id: string) => {
      const next = new URLSearchParams(params);
      if (id === 'overview') next.delete('tab');
      else next.set('tab', id);
      setParams(next, { replace: true });
    },
    [params, setParams],
  );

  const overview = state.status === 'ready' ? state.overview : null;
  const isAdmin = overview ? overview.caller.can_switch : role === 'admin';
  const canEditAnswers = overview ? overview.caller.can_edit_answers : role === 'admin';
  const canInvite = overview ? overview.caller.can_invite : role === 'admin';

  const items: TabItem[] = useMemo(() => {
    if (!overview) return [];
    const questions = overview.open_questions;
    return [
      {
        id: 'overview',
        label: 'Overview',
        panel:
          tab === 'overview' ? (
            <WhatsappOverviewTab
              overview={overview}
              canSwitch={isAdmin}
              onChanged={refresh}
              onOpenTab={(t) => {
                if (t === 'conversations') setChatsNeedTeam(true);
                select(t === 'conversations' ? 'chats' : 'questions');
              }}
            />
          ) : null,
      },
      {
        id: 'chats',
        label: overview.needs_team > 0 ? `Chats (${overview.needs_team} need the team)` : 'Chats',
        panel: tab === 'chats' ? <WhatsappConversationsTab canAdmin={isAdmin} initialNeedsTeam={chatsNeedTeam} /> : null,
      },
      {
        id: 'questions',
        label: questions > 0 ? `Questions to answer (${questions})` : 'Questions to answer',
        panel: tab === 'questions' ? <WhatsappQuestionsTab canAdmin={canEditAnswers} jobs={jobs} onChanged={refresh} /> : null,
      },
      {
        id: 'answers',
        label: 'Approved answers',
        panel: tab === 'answers' ? <WhatsappAnswersTab canAdmin={canEditAnswers} jobs={jobs} /> : null,
      },
      {
        id: 'invite',
        label: 'Invite',
        panel:
          tab === 'invite' ? (
            <WhatsappInviteTab jobs={jobs} manualOn={overview.switches.lexy.manual} canInvite={canInvite} onChanged={refresh} />
          ) : null,
      },
    ];
  }, [overview, tab, isAdmin, canEditAnswers, canInvite, jobs, refresh, select, chatsNeedTeam]);

  const header = (
    <PageHeader
      title={<span className="inline-flex items-center gap-2"><WhatsAppIcon className="h-6 w-6 shrink-0" />WhatsApp</span>}
      description="Christy's messages before her phone screening calls, and Lexy's invites to the AI interview on Google Meet."
    />
  );

  // Only outside a `ProtectedRoute`, which renders nothing until the role is known.
  if (role === null) return <LoadingPanel label="Checking access…" />;

  if ((role !== null && !mayOpen) || state.status === 'denied') {
    return (
      <div>
        {header}
        <GlassPanel level="ruled" padding="sm" className="mt-6">
          <EmptyPanel title="Not available to your role" hint="Ask an admin if you need to see the WhatsApp chats." />
        </GlassPanel>
      </div>
    );
  }

  return (
    <div>
      {header}
      <div className="mt-6">
        {state.status === 'loading' && <LoadingPanel label="Loading WhatsApp…" />}
        {state.status === 'missing' && (
          <GlassPanel level="ruled" padding="sm">
            <EmptyPanel title="WhatsApp is not set up here yet" hint="This page fills in once the WhatsApp update is live." />
          </GlassPanel>
        )}
        {state.status === 'failed' && <ErrorPanel message={state.message} onRetry={refresh} />}
        {overview && <Tabs items={items} ariaLabel="WhatsApp" selectedId={tab} onSelect={select} />}
      </div>
    </div>
  );
}
