/**
 * 0208 Calling rules on Ashby Live Jobs: the words (lib/phone-routing.ts), the switch panel, the
 * per-job bot pickers and the one-candidate test dialog. Fixture data only; the API is mocked at
 * `apiClient.request`.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient, ApiError } from '../../../lib/api-client';
import {
  jobLaneLine,
  parsePhoneRouting,
  switchConfirmation,
  switchLine,
  testCheckText,
  routingErrorCopy,
  type PhoneRouting,
  type RoutingJob,
} from '../../../lib/phone-routing';
import { CallingRulesPanel } from '../CallingRulesPanel';
import type { PhoneRoutingState } from '../usePhoneRouting';
import { LaneAgentPickers } from '../LaneAgentPickers';
import { RoutingTestDialog } from '../RoutingTestDialog';

const MAP_A = '11111111-1111-4111-8111-111111111111';
const MAP_B = '11111111-1111-4111-8111-222222222222';
const COLD_BOT = '44444444-4444-4444-8444-444444444444';
const WARM_BOT = '55555555-5555-4555-8555-555555555555';
const MAIN = '66666666-6666-4666-8666-666666666666';

function rawRouting(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    available: true,
    lanesEnabled: true,
    status: 'ok',
    control: {
      version: 7,
      new_lead_stage_ids: ['nl'],
      go_live_at: null,
      cold: { on: false, on_at: null, first_on_at: null },
      warm: { on: false, on_at: null, first_on_at: null },
    },
    jobs: [
      {
        mapping_id: MAP_A, external_job_id: 'job_a', label: 'Program Advisor - US', status: 'enabled', main_role_id: MAIN,
        cold: { role_id: MAIN, own: false, ok: true, reason: null },
        warm: { role_id: null, own: false, ok: false, reason: 'no_agent' },
        queued_hello_christy: 12, queued_new_lead: 0,
      },
      {
        mapping_id: MAP_B, external_job_id: 'job_b', label: 'Sales Associate', status: 'enabled', main_role_id: null,
        cold: { role_id: null, own: false, ok: false, reason: 'no_agent' },
        warm: { role_id: WARM_BOT, own: true, ok: true, reason: null },
        queued_hello_christy: 3, queued_new_lead: 0,
      },
    ],
    tests: [],
    agents: [
      { id: COLD_BOT, name: 'Cold advisor', bot_type: 'cold' },
      { id: MAIN, name: 'US advisor', bot_type: 'cold' },
      { id: WARM_BOT, name: 'Warm advisor', bot_type: 'warm' },
    ],
    ...over,
  };
}

function routing(over: Record<string, unknown> = {}) {
  const r = parsePhoneRouting(rawRouting(over));
  if (!r.available) throw new Error('fixture');
  return r;
}

const jobName = (j: RoutingJob) => j.label ?? 'job';
const names: Record<string, string> = { [COLD_BOT]: 'Cold advisor', [MAIN]: 'US advisor', [WARM_BOT]: 'Warm advisor' };
const agentName = (id: string | null) => (id ? names[id] ?? 'an agent' : 'no agent');

afterEach(() => vi.restoreAllMocks());

describe('lib/phone-routing words', () => {
  it('parses the contract and refuses a wrong shape', () => {
    const r = routing();
    expect(r.jobs[0]).toMatchObject({ mappingId: MAP_A, cold: { ok: true, roleId: MAIN }, queuedHelloChristy: 12 });
    expect(r.agents.map((a) => a.botType)).toEqual(['cold', 'cold', 'warm']);
    expect(() => parsePhoneRouting({ available: true, control: {} })).toThrow('phone_routing_malformed');
    expect(parsePhoneRouting({ ok: true, available: false, lanesEnabled: true, reason: 'database_not_ready' }))
      .toEqual({ available: false, lanesEnabled: true, reason: 'database_not_ready' });
  });

  it('switch lines: before warm was ever on, Hello Christy stays with today\'s agent', () => {
    const r = routing();
    expect(switchLine('cold', r.control)).toBe('Off. Nobody in New Lead is called.');
    expect(switchLine('warm', r.control)).toBe("Off. Hello Christy is still called by today's agent until you turn this on.");
    const after = routing({ control: { ...rawRouting().control, warm: { on: false, on_at: '2026-12-10T05:00:00Z', first_on_at: '2026-12-10T05:00:00Z' } } });
    expect(switchLine('warm', after.control)).toBe('Off. Nobody in Hello Christy is called.');
    const on = routing({ control: { ...rawRouting().control, cold: { on: true, on_at: '2026-12-10T05:00:00Z', first_on_at: '2026-12-10T05:00:00Z' } } });
    expect(switchLine('cold', on.control)).toMatch(/^On since .+ IST\. People added to New Lead after that are called by each job's cold bot\.$/);
  });

  it('cold confirmation names the jobs that will and will not call', () => {
    expect(switchConfirmation('cold', true, routing(), jobName)).toBe(
      'Turn on cold calling? It starts on 1 live job: Program Advisor - US. 1 live job will not call (no cold bot): Sales Associate. '
      + 'Only people added to New Lead from now on are called; people already in New Lead are left alone.',
    );
  });

  it('first warm confirmation: queued people are handed over, and it cannot go back', () => {
    const text = switchConfirmation('warm', true, routing(), jobName);
    expect(text).toContain('on 1 live job: Sales Associate.');
    expect(text).toContain('1 live job will not call anyone in Hello Christy: Program Advisor - US (no warm bot).');
    expect(text).toContain('The 3 people already queued in Hello Christy are handed to the warm bot.');
    expect(text).toContain('12 people queued on jobs with no warm bot will not be called.');
    expect(text).toContain("This cannot go back to today's rules");
  });

  it('off confirmations', () => {
    expect(switchConfirmation('cold', false, routing(), jobName)).toBe(
      'Turn off cold calling? Nobody in New Lead is called until you turn it on again. A call already ringing finishes.',
    );
  });

  it('job lines say who calls or why nobody does', () => {
    const r = routing();
    expect(jobLaneLine('cold', r.jobs[1], r.control, agentName)).toBe('No cold bot attached: nobody in New Lead will be called');
    expect(jobLaneLine('cold', r.jobs[0], r.control, agentName)).toBe('New Lead: US advisor. Cold calling is off.');
    expect(jobLaneLine('warm', r.jobs[0], r.control, agentName)).toBe(
      "Hello Christy: today's agent calls until warm calling is on. No warm bot attached: nobody in Hello Christy will be called after that.",
    );
    const paused = { ...r.jobs[0], status: 'paused' };
    expect(jobLaneLine('cold', paused, r.control, agentName)).toBe('Paused: nobody on this job is called');
    expect(jobLaneLine('warm', { ...r.jobs[0], status: 'drift' }, r.control, agentName)).toBe('Out of sync: nobody on this job is called');
  });

  it('test results and errors in plain words', () => {
    expect(testCheckText('not_in_stage', 'cold')).toBe('Not in New Lead on this job yet. Add them to New Lead, then press Check again.');
    expect(testCheckText('found_in_stage', 'cold')).toBe('Found in New Lead. The call will be queued within a minute and is made within calling hours.');
    expect(testCheckText('entered_before_live', 'warm')).toMatch(/^They entered Hello Christy before this job went live in HIKU/);
    expect(routingErrorCopy(new ApiError('x', 404, 'candidate_not_found'))).toMatch(/no candidate with that link/);
    expect(routingErrorCopy(new ApiError('x', 502, 'ashby_unavailable'))).toMatch(/Ashby could not be reached/);
    expect(routingErrorCopy(new ApiError('x', 409, 'version_conflict'))).toMatch(/Someone changed the calling rules/);
    expect(routingErrorCopy(new ApiError('x', 409, 'some_new_code'))).toBe('Could not save. Try again.');
  });
});

function panelState(r: PhoneRouting, reload = vi.fn(async () => undefined)): PhoneRoutingState {
  return { routing: r, status: 'ready', reload };
}

describe('CallingRulesPanel', () => {
  it('shows both switches as text; an admin confirms with real counts and the CAS version', async () => {
    const request = vi.spyOn(apiClient, 'request').mockResolvedValue({ ok: true, status: 'ok' });
    const reload = vi.fn(async () => undefined);
    render(<CallingRulesPanel state={panelState(routing(), reload)} canEdit jobName={jobName} />);
    const cold = screen.getByTestId('calling-rule-cold');
    expect(within(cold).getByRole('heading', { name: 'Cold calling (New Lead)' })).toBeInTheDocument();
    expect(within(cold).getByText('Off')).toBeInTheDocument();
    fireEvent.click(within(cold).getByRole('button', { name: 'Turn on cold calling' }));
    expect(screen.getByText(/It starts on 1 live job: Program Advisor - US/)).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      '/api/integrations/ashby/mission-control/routing/switch',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ lane: 'cold', on: true, expected_version: 7 }) }),
    ));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(await screen.findByText('Cold calling (New Lead) is now on.')).toBeInTheDocument();
  });

  it('a non-admin reads the same text with no buttons', () => {
    render(<CallingRulesPanel state={panelState(routing())} canEdit={false} jobName={jobName} />);
    expect(screen.getByText("Off. Hello Christy is still called by today's agent until you turn this on.")).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('a version conflict is shown in plain words', async () => {
    vi.spyOn(apiClient, 'request').mockRejectedValue(new ApiError('version_conflict', 409, 'version_conflict'));
    render(<CallingRulesPanel state={panelState(routing())} canEdit jobName={jobName} />);
    fireEvent.click(screen.getByRole('button', { name: 'Turn on warm calling' }));
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Someone changed the calling rules');
  });

  it('a database before 0208 says calls follow today\'s rules', () => {
    render(<CallingRulesPanel state={panelState({ available: false, lanesEnabled: true, reason: 'database_not_ready' })} canEdit jobName={jobName} />);
    expect(screen.getByText(/not set up in the database yet/)).toBeInTheDocument();
  });
});

describe('LaneAgentPickers', () => {
  function renderPickers(canEdit = true, over: Partial<Parameters<typeof LaneAgentPickers>[0]> = {}) {
    const r = routing();
    const onChanged = vi.fn(async () => undefined);
    const onTest = vi.fn();
    render(
      <LaneAgentPickers
        job={r.jobs[0]}
        jobName="Program Advisor - US"
        control={r.control}
        agents={r.agents}
        tests={r.tests}
        agentName={agentName}
        canEdit={canEdit}
        lanesEnabled
        onChanged={onChanged}
        onTest={onTest}
        onCheckTest={vi.fn()}
        {...over}
      />,
    );
    return { onChanged, onTest };
  }

  it('pickers offer only agents of their type; the line under each is always visible and linked', () => {
    renderPickers();
    const cold = screen.getByRole('button', { name: /^Cold bot \(New Lead\)/ });
    expect(cold).toHaveAccessibleName("Cold bot (New Lead) Job's own agent (US advisor)");
    fireEvent.click(cold);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(["Job's own agent (US advisor)", 'Cold advisor', 'US advisor']);
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
    const warm = screen.getByRole('button', { name: /^Warm bot \(Hello Christy\)/ });
    fireEvent.click(warm);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['None', 'Warm advisor']);
    const line = document.getElementById(warm.getAttribute('aria-describedby') ?? '');
    expect(line?.textContent).toMatch(/No warm bot attached/);
  });

  it('save goes through a confirmation and sends both columns', async () => {
    const request = vi.spyOn(apiClient, 'request').mockResolvedValue({ ok: true, status: 'ok' });
    const { onChanged } = renderPickers();
    expect(screen.getByRole('button', { name: 'Save bots' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^Warm bot \(Hello Christy\)/ }));
    fireEvent.click(screen.getByRole('option', { name: 'Warm advisor' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save bots' }));
    expect(screen.getByText(/Warm bot: Warm advisor\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      `/api/integrations/ashby/mission-control/mappings/${MAP_A}/lanes`,
      expect.objectContaining({ body: JSON.stringify({ cold_role_id: null, warm_role_id: WARM_BOT }) }),
    ));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('read-only for a non-admin', () => {
    renderPickers(false);
    expect(screen.getByRole('button', { name: /^Cold bot \(New Lead\)/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save bots' })).not.toBeInTheDocument();
  });

  it('Test cold bot opens the dialog from its button', () => {
    const { onTest } = renderPickers();
    fireEvent.click(screen.getByRole('button', { name: 'Test cold bot' }));
    expect(onTest).toHaveBeenCalledWith('cold', expect.any(HTMLButtonElement));
  });
});

describe('RoutingTestDialog', () => {
  it('arms with the pasted link, shows the name once and what was found, then Check again', async () => {
    const request = vi.spyOn(apiClient, 'request')
      .mockResolvedValueOnce({ ok: true, test: { status: 'ok', id: 'p1', expires_at: '2026-12-16T12:00:00Z' }, check: 'not_in_stage', candidate_name: 'Test Person' })
      .mockResolvedValueOnce({ ok: true, check: 'found_in_stage', candidate_name: 'Test Person' });
    const onChanged = vi.fn(async () => undefined);
    render(<RoutingTestDialog open onClose={vi.fn()} jobName="Program Advisor - US" mappingId={MAP_A} lane="cold" onChanged={onChanged} />);
    expect(screen.getByText(/09:00 and 21:00 IST/)).toBeInTheDocument();
    expect(screen.getByText(/about 15 minutes/)).toBeInTheDocument();
    // The warm-only note is not on a cold test.
    expect(screen.queryByText(/not called again until Warm calling is on/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Ashby candidate link'), { target: { value: 'https://app.ashbyhq.com/candidates/x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
    expect(await screen.findByText('Test candidate: Test Person')).toBeInTheDocument();
    expect(screen.getByText('Not in New Lead on this job yet. Add them to New Lead, then press Check again.')).toBeInTheDocument();
    expect(request).toHaveBeenNthCalledWith(1, '/api/integrations/ashby/mission-control/routing/tests', expect.objectContaining({
      body: JSON.stringify({ mapping_id: MAP_A, lane: 'cold', ashby_link: 'https://app.ashbyhq.com/candidates/x', minutes: 120 }),
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Found in New Lead. The call will be queued within a minute and is made within calling hours.')).toBeInTheDocument();
    expect(request).toHaveBeenNthCalledWith(2, '/api/integrations/ashby/mission-control/routing/tests/p1/check', expect.anything());
  });

  it('a refusal is shown in plain words', async () => {
    vi.spyOn(apiClient, 'request').mockRejectedValue(new ApiError('ashby_link_invalid', 400, 'ashby_link_invalid'));
    render(<RoutingTestDialog open onClose={vi.fn()} jobName="Job" mappingId={MAP_A} lane="warm" onChanged={vi.fn()} />);
    expect(screen.getByText(/not called again until Warm calling is on/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Ashby candidate link'), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Copy the candidate's own page link from Ashby");
  });
});
