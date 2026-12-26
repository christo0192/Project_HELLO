/**
 * M045 S14 (builder D): the Agents page on the browser data cache.
 *
 *   - the roles list: painted at once and read again on every visit (pull request 580 review S5; only a
 *     list read in the hover read window just before is not), a refocus reads nothing, the raw answer
 *     under the shared key, a failed read read again on the next visit;
 *   - the editors: a refetch, a reset or an invalidation of the list never touches what was typed,
 *     moved or changed and not saved (agent form, question order, scorecard weights);
 *   - the question parts: read on every opening of the form, the held answer painted meanwhile, forgotten
 *     on save;
 *   - every write and what it marks stale or reads again;
 *   - the sidebar prefetch for `/roles`.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RolesPage } from './RolesPage';
import { mockRole } from '../test/helpers';
import { ApiError } from '../api';
import { loadRolesPage } from '../lib/first-page';
import { createAppQueryClient } from '../lib/query/client';
import { FRESH, queryKeys, queryPrefix } from '../lib/query/keys';
import { candidateRecordsRoot, roleQuestionPartsKey, ROLES_PAGE_JOIN_MS, rolesListOptions } from '../lib/query/roles';
import { routePrefetchFor } from '../lib/query/route-registry';
import { sessionKeys } from '../lib/query/sessions';
import '../lib/query/routes/roles';

vi.mock('../lib/auth', () => ({
  useAuth: () => ({ role: 'interviewer' }),
  useAuthUserId: () => 'user-1',
  useAuthMe: () => ({ userId: 'user-1', email: null, role: 'interviewer', active: true }),
  useIsSharedViewer: () => false,
}));

const mockApi = vi.hoisted(() => ({
  listRoles: vi.fn(),
  createRole: vi.fn(),
  updateRole: vi.fn(),
  deleteRole: vi.fn(),
  duplicateRole: vi.fn(),
  archiveRole: vi.fn(),
  getRoleQuestionParts: vi.fn(),
  getRoleScorecard: vi.fn(),
  listScorecardMetrics: vi.fn(),
  putRoleScorecard: vi.fn(),
  getActiveRoleDraft: vi.fn(),
  startRoleDraft: vi.fn(),
  getRoleDraft: vi.fn(),
  cancelRoleDraft: vi.fn(),
  rephraseQuestion: vi.fn(),
}));

vi.mock('../api', () => ({
  api: Object.fromEntries(
    Object.keys(mockApi).map((name) => [
      name,
      (...args: unknown[]) => (mockApi as Record<string, (...a: unknown[]) => unknown>)[name](...args),
    ]),
  ),
  ApiError: class extends Error {
    status: number;
    constructor(m: string, s: number) {
      super(m);
      this.status = s;
    }
  },
}));

const PREFIX = queryPrefix('user-1', 'interviewer');
const ROLES_KEY = queryKeys.roles(PREFIX);
const SCORECARD = {
  metrics: [
    { id: 'm1', libraryMetricId: 'l1', key: 'clarity', name: 'Clarity', instruction: 'Listen', rubric: { 1: 'a', 2: 'b', 3: 'c', 4: 'd' }, weightBps: 10000, displayOrder: 0 },
  ],
};
const READY_PARTS = {
  questions: [
    { id: 'q1', status: 'ready', parts: [{ label: 'their react experience', kind: 'open' }, { label: 'which projects they built', kind: 'named' }] },
  ],
};
const PARTS_LINE = 'The bot listens for: their react experience · which projects they built';

let client: QueryClient;

beforeEach(() => {
  vi.clearAllMocks();
  client = createAppQueryClient();
  mockApi.listRoles.mockResolvedValue([mockRole]);
  mockApi.getRoleQuestionParts.mockResolvedValue(READY_PARTS);
  mockApi.getRoleScorecard.mockResolvedValue({ scorecard: SCORECARD });
  mockApi.listScorecardMetrics.mockResolvedValue([]);
  mockApi.getActiveRoleDraft.mockResolvedValue({ active: null });
});

afterEach(() => {
  client.clear();
  focusManager.setFocused(undefined);
});

function renderPage() {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/roles']}>
        <RolesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function settle(ms = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function isInvalidated(key: QueryKey): boolean | undefined {
  return client.getQueryState(key)?.isInvalidated;
}

async function openEdit(user = userEvent.setup()) {
  await user.click(await screen.findByRole('button', { name: /^edit/i }));
  return screen.findByLabelText('Job role');
}

describe('the roles list', () => {
  it('holds exactly what api.listRoles answered, under the shared key', async () => {
    const answer = [mockRole];
    mockApi.listRoles.mockResolvedValue(answer);
    renderPage();
    await screen.findByRole('heading', { name: mockRole.title });
    expect(client.getQueryData(ROLES_KEY)).toBe(answer);
  });

  it('a revisit straight after the last read (the hover read window) shows the held list at once and reads nothing', async () => {
    const first = renderPage();
    await screen.findByRole('heading', { name: mockRole.title });
    first.unmount();
    renderPage();
    expect(screen.getByRole('heading', { name: mockRole.title })).toBeInTheDocument();
    expect(screen.queryByText('Loading agents…')).toBeNull();
    await settle();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
  });

  it('a revisit after five minutes shows the held list and reads it again behind it', async () => {
    mockApi.listRoles.mockResolvedValueOnce([mockRole]).mockResolvedValueOnce([{ ...mockRole, title: 'Renamed agent' }]);
    const first = renderPage();
    await screen.findByRole('heading', { name: mockRole.title });
    first.unmount();
    const query = client.getQueryCache().find({ queryKey: ROLES_KEY, exact: true });
    query?.setState({ ...query.state, dataUpdatedAt: Date.now() - FRESH.roles - 1 });
    renderPage();
    expect(screen.getByRole('heading', { name: mockRole.title })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Renamed agent' })).toBeInTheDocument();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(2);
  });

  /** Make the held list older than the hover read window, yet well inside its five fresh minutes. */
  function ageHeldList() {
    const query = client.getQueryCache().find({ queryKey: ROLES_KEY, exact: true });
    query?.setState({ ...query.state, dataUpdatedAt: Date.now() - ROLES_PAGE_JOIN_MS - 1 });
  }

  // Pull request 580 review S5: the edit form is seeded from the list, so the page reads it on every visit.
  it('a revisit inside five minutes paints the held list at once and still reads it again', async () => {
    mockApi.listRoles.mockResolvedValueOnce([mockRole]).mockResolvedValueOnce([{ ...mockRole, title: 'Renamed agent' }]);
    const first = renderPage();
    await screen.findByRole('heading', { name: mockRole.title });
    first.unmount();
    ageHeldList();
    renderPage();
    expect(screen.getByRole('heading', { name: mockRole.title })).toBeInTheDocument();
    expect(screen.queryByText('Loading agents…')).toBeNull();
    expect(await screen.findByRole('heading', { name: 'Renamed agent' })).toBeInTheDocument();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(2);
  });

  it('Edit pressed once this visit’s read has landed opens this visit’s answer', async () => {
    mockApi.listRoles.mockResolvedValueOnce([mockRole]).mockResolvedValueOnce([{ ...mockRole, title: 'Renamed agent' }]);
    const first = renderPage();
    await screen.findByRole('heading', { name: mockRole.title });
    first.unmount();
    ageHeldList();
    renderPage();
    await screen.findByRole('heading', { name: 'Renamed agent' });
    expect(await openEdit()).toHaveValue('Renamed agent');
  });

  it('Edit pressed while that read is on its way opens the held agent at once, and the answer never resets the form', async () => {
    let landList: (value: unknown) => void = () => {};
    mockApi.listRoles.mockResolvedValueOnce([mockRole]).mockReturnValueOnce(new Promise((resolve) => { landList = resolve; }));
    const user = userEvent.setup();
    const first = renderPage();
    await screen.findByRole('heading', { name: mockRole.title });
    first.unmount();
    ageHeldList();
    renderPage();
    const jobRole = await openEdit(user);
    // Not blocked: the held agent on screen, at once.
    expect(jobRole).toHaveValue(mockRole.title);
    await user.type(jobRole, ' (typed)');
    await act(async () => landList([{ ...mockRole, title: 'Renamed agent' }]));
    // The rows follow the answer; the open form keeps what it opened with and what was typed.
    expect(await screen.findByRole('heading', { name: 'Renamed agent' })).toBeInTheDocument();
    expect(screen.getByLabelText('Job role')).toHaveValue(`${mockRole.title} (typed)`);
    expect(mockApi.listRoles).toHaveBeenCalledTimes(2);
  });

  it('other pages keep the five-minute freshness of the shared list', async () => {
    const first = renderPage();
    await screen.findByRole('heading', { name: mockRole.title });
    first.unmount();
    ageHeldList();
    // What a filter or picker on another page (and the sidebar hover) reads with: the held list is fresh.
    await client.prefetchQuery(rolesListOptions(PREFIX));
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
  });

  it('a tab refocus reads nothing', async () => {
    renderPage();
    await screen.findByRole('heading', { name: mockRole.title });
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
  });

  it('a read that failed shows the error and Retry at once, and the next visit reads again', async () => {
    mockApi.listRoles.mockRejectedValueOnce(new ApiError('Internal server error', 500));
    const first = renderPage();
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
    first.unmount();
    renderPage();
    expect(await screen.findByRole('heading', { name: mockRole.title })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(2);
  });

  it('Retry forgets the failure and shows Loading while it reads again', async () => {
    mockApi.listRoles.mockRejectedValueOnce(new ApiError('Internal server error', 500)).mockReturnValueOnce(new Promise(() => {}));
    renderPage();
    const alert = await screen.findByRole('alert');
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Loading agents…')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the editors keep what was typed through a read of the list', () => {
  it('the agent form keeps typed text and moved questions through an invalidation and a reset', async () => {
    const user = userEvent.setup();
    renderPage();
    const jobRole = await openEdit(user);
    await user.clear(jobRole);
    await user.type(jobRole, 'Typed but not saved');
    const q2 = screen.getByLabelText('Question 2') as HTMLInputElement;
    await user.clear(q2);
    await user.type(q2, 'What would you change about your last team?');
    await user.click(screen.getByRole('button', { name: 'Move question 2 up' }));
    expect(screen.getByLabelText('Question 1')).toHaveValue('What would you change about your last team?');

    // Another page's write lands on the shared key while the form is open.
    mockApi.listRoles.mockResolvedValue([
      { ...mockRole, title: 'Renamed in another tab', screening_template: [{ id: 'q9', question: 'Something else entirely?', weight: 1 }] },
    ]);
    await act(async () => {
      await client.invalidateQueries({ queryKey: ROLES_KEY });
    });
    expect(await screen.findByRole('heading', { name: 'Renamed in another tab' })).toBeInTheDocument();
    await act(async () => {
      await client.resetQueries({ queryKey: ROLES_KEY });
    });
    await settle();

    expect(mockApi.listRoles).toHaveBeenCalledTimes(3);
    expect(screen.getByLabelText('Job role')).toHaveValue('Typed but not saved');
    expect(screen.getByLabelText('Question 1')).toHaveValue('What would you change about your last team?');
    expect(screen.getByLabelText('Question 2')).toHaveValue(mockRole.screening_template[0].question);
    expect(screen.queryByDisplayValue('Something else entirely?')).toBeNull();
  });

  it('the scorecard editor keeps an unsaved weight through a read of the list, and is not read again', async () => {
    renderPage();
    await openEdit();
    const weight = await screen.findByLabelText('Weight for Clarity');
    fireEvent.change(weight, { target: { value: '60' } });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ROLES_KEY });
    });
    await settle();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Weight for Clarity')).toHaveValue(60);
    expect(mockApi.getRoleScorecard).toHaveBeenCalledTimes(1);
  });

  it('a question parts answer never touches a typed question', async () => {
    let landParts: (value: unknown) => void = () => {};
    mockApi.getRoleQuestionParts.mockReturnValueOnce(new Promise((resolve) => { landParts = resolve; }));
    const user = userEvent.setup();
    renderPage();
    await openEdit(user);
    const q1 = screen.getByLabelText('Question 1');
    await user.clear(q1);
    await user.type(q1, 'Typed while the parts were read?');
    await act(async () => landParts(READY_PARTS));
    expect(screen.getByLabelText('Question 1')).toHaveValue('Typed while the parts were read?');
    expect(await screen.findByText("The bot works out this question's parts again after you save.")).toBeInTheDocument();
    expect(screen.getByLabelText('Question 1')).toHaveValue('Typed while the parts were read?');
  });
});

describe('the question parts', () => {
  it('are read on every opening of the form, painting the held answer while the read runs', async () => {
    const user = userEvent.setup();
    renderPage();
    await openEdit(user);
    expect(await screen.findByText(PARTS_LINE)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    mockApi.getRoleQuestionParts.mockReturnValueOnce(new Promise(() => {}));
    await openEdit(user);
    expect(screen.getByText(PARTS_LINE)).toBeInTheDocument();
    expect(mockApi.getRoleQuestionParts).toHaveBeenCalledTimes(2);
  });

  it('show nothing when the read fails, even with an answer held', async () => {
    const user = userEvent.setup();
    renderPage();
    await openEdit(user);
    await screen.findByText(PARTS_LINE);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    mockApi.getRoleQuestionParts.mockRejectedValueOnce(new Error('404'));
    await openEdit(user);
    await waitFor(() => expect(document.querySelectorAll('[data-question-parts]')).toHaveLength(0));
  });

  it('are forgotten when the agent is saved, so the next opening paints none until read', async () => {
    mockApi.updateRole.mockResolvedValue(mockRole);
    const user = userEvent.setup();
    renderPage();
    await openEdit(user);
    await screen.findByText(PARTS_LINE);
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByLabelText('Job role')).toBeNull());
    expect(client.getQueryState(roleQuestionPartsKey(PREFIX, mockRole.id))).toBeUndefined();
    mockApi.getRoleQuestionParts.mockReturnValueOnce(new Promise(() => {}));
    await openEdit(user);
    expect(screen.queryByText(PARTS_LINE)).toBeNull();
  });
});

describe('every write', () => {
  const CANDIDATE_KEY = queryKeys.candidate(PREFIX, 'c1');
  const ASHBY_KEY = queryKeys.ashbyJobs(PREFIX);
  const CANDIDATES_KEY = queryKeys.candidateList(PREFIX, null);

  beforeEach(() => {
    client.setQueryData(CANDIDATE_KEY, { id: 'c1' });
    client.setQueryData(ASHBY_KEY, { jobs: [] });
    client.setQueryData(CANDIDATES_KEY, []);
  });

  function untouched(...keys: QueryKey[]) {
    for (const key of keys) expect(isInvalidated(key), JSON.stringify(key)).toBe(false);
  }

  it('saving an agent reads the list again (Loading first) and marks candidate records stale', async () => {
    mockApi.updateRole.mockResolvedValue(mockRole);
    let landList: (value: unknown) => void = () => {};
    const user = userEvent.setup();
    renderPage();
    await openEdit(user);
    mockApi.listRoles.mockReturnValueOnce(new Promise((resolve) => { landList = resolve; }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Loading agents…')).toBeInTheDocument();
    await act(async () => landList([mockRole]));
    expect(mockApi.listRoles).toHaveBeenCalledTimes(2);
    expect(isInvalidated(CANDIDATE_KEY)).toBe(true);
    untouched(ASHBY_KEY, CANDIDATES_KEY);
  });

  it('creating an agent reads the list again and marks nothing else', async () => {
    mockApi.createRole.mockResolvedValue({ ...mockRole, id: 'role-new' });
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('heading', { name: mockRole.title });
    await user.click(screen.getByRole('button', { name: 'New agent' }));
    await user.click(screen.getByRole('button', { name: 'Cold calling' }));
    await user.type(screen.getByLabelText('Job role'), 'Support Lead');
    await user.type(screen.getByLabelText('Question 1'), 'What does your current role involve?');
    await user.click(screen.getByRole('button', { name: 'Create agent' }));
    await waitFor(() => expect(mockApi.listRoles).toHaveBeenCalledTimes(2));
    untouched(CANDIDATE_KEY, ASHBY_KEY, CANDIDATES_KEY);
  });

  it('a save that may have landed (500) marks the list stale and reads nothing now', async () => {
    mockApi.updateRole.mockRejectedValue(new ApiError('Internal server error', 500));
    const user = userEvent.setup();
    renderPage();
    await openEdit(user);
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
    expect(isInvalidated(ROLES_KEY)).toBe(true);
    await settle();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
    untouched(CANDIDATE_KEY, ASHBY_KEY, CANDIDATES_KEY);
  });

  it.each([
    ['delete', () => mockApi.deleteRole.mockResolvedValue({ outcome: 'deleted' }), `Delete agent ${mockRole.title}`],
    ['archive', () => mockApi.archiveRole.mockResolvedValue({ outcome: 'archived' }), `Archive agent ${mockRole.title}`],
    ['duplicate', () => mockApi.duplicateRole.mockResolvedValue({ ...mockRole, id: 'role-copy' }), `Duplicate agent ${mockRole.title}`],
  ])('%s reads the list again and marks no other page', async (_name, arrange, button) => {
    arrange();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: button }));
      await waitFor(() => expect(mockApi.listRoles).toHaveBeenCalledTimes(2));
      untouched(CANDIDATE_KEY, ASHBY_KEY, CANDIDATES_KEY);
    } finally {
      confirm.mockRestore();
    }
  });

  // Pull request 580 review S8: Session detail's role title is held under the roles key, per role.
  describe('a role write marks every read under the roles key stale, with no extra read', () => {
    const ONE_ROLE_KEY = sessionKeys.role(PREFIX, mockRole.id);
    beforeEach(() => {
      client.setQueryData(ONE_ROLE_KEY, mockRole);
    });

    async function expectOneListReadAndRoleStale() {
      await waitFor(() => expect(mockApi.listRoles).toHaveBeenCalledTimes(2));
      await settle();
      expect(mockApi.listRoles).toHaveBeenCalledTimes(2);
      expect(isInvalidated(ONE_ROLE_KEY)).toBe(true);
    }

    it('a save', async () => {
      mockApi.updateRole.mockResolvedValue(mockRole);
      const user = userEvent.setup();
      renderPage();
      await openEdit(user);
      await user.click(screen.getByRole('button', { name: 'Save changes' }));
      await expectOneListReadAndRoleStale();
    });

    it.each([
      ['delete', () => mockApi.deleteRole.mockResolvedValue({ outcome: 'deleted' }), `Delete agent ${mockRole.title}`],
      ['archive', () => mockApi.archiveRole.mockResolvedValue({ outcome: 'archived' }), `Archive agent ${mockRole.title}`],
    ])('%s', async (_name, arrange, button) => {
      arrange();
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      try {
        renderPage();
        await userEvent.click(await screen.findByRole('button', { name: button }));
        await expectOneListReadAndRoleStale();
      } finally {
        confirm.mockRestore();
      }
    });

    it('a save that may have landed (500): stale, and nothing read now', async () => {
      mockApi.updateRole.mockRejectedValue(new ApiError('Internal server error', 500));
      const user = userEvent.setup();
      renderPage();
      await openEdit(user);
      await user.click(screen.getByRole('button', { name: 'Save changes' }));
      expect(await screen.findByText('Internal server error')).toBeInTheDocument();
      await settle();
      expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
      expect(isInvalidated(ONE_ROLE_KEY)).toBe(true);
    });
  });

  it('un-archive reads the list again and marks no other page', async () => {
    mockApi.listRoles.mockResolvedValue([{ ...mockRole, is_active: false }]);
    mockApi.updateRole.mockResolvedValue(mockRole);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: `Un-archive agent ${mockRole.title}` }));
    await waitFor(() => expect(mockApi.listRoles).toHaveBeenCalledTimes(2));
    untouched(CANDIDATE_KEY, ASHBY_KEY, CANDIDATES_KEY);
  });

  it('a scorecard save marks the list and the Ashby jobs stale, and reads neither now', async () => {
    mockApi.putRoleScorecard.mockResolvedValue({});
    renderPage();
    await openEdit();
    await screen.findByLabelText('Weight for Clarity');
    await userEvent.click(screen.getByRole('button', { name: 'Save scorecard' }));
    expect(await screen.findByText('Scorecard saved as a new version.')).toBeInTheDocument();
    expect(isInvalidated(ROLES_KEY)).toBe(true);
    expect(isInvalidated(ASHBY_KEY)).toBe(true);
    await settle();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
    untouched(CANDIDATE_KEY, CANDIDATES_KEY);
  });
});

describe('the sidebar prefetch for /roles', () => {
  it('warms only the roles list, under the page’s key, and the page then reads nothing', async () => {
    const entry = routePrefetchFor('/roles');
    expect(entry?.reads).toEqual(['GET /api/roles']);
    expect(entry?.chunk).toBe(loadRolesPage);
    const context = { client, prefix: PREFIX, me: { userId: 'user-1', email: null, role: 'interviewer' as const, active: true } };
    await entry?.data?.(context);
    await entry?.data?.(context);
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
    renderPage();
    expect(screen.getByRole('heading', { name: mockRole.title })).toBeInTheDocument();
    await settle();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
  });
});

it('candidate records sit under the root a role save marks stale', () => {
  const root = candidateRecordsRoot(PREFIX);
  expect(queryKeys.candidate(PREFIX, 'c1').slice(0, root.length)).toEqual(root);
  expect(queryKeys.candidateSub(PREFIX, 'c1', 'notes').slice(0, root.length)).toEqual(root);
  expect(queryKeys.candidateList(PREFIX, null).slice(0, root.length)).not.toEqual(root);
});
