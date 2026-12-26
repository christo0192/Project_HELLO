import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, makeItem, makeOverview } from '../test/botKnowledgeFixtures';
import { makeDetail, makeList, makeSection, makeSource, makeVersion } from '../test/botSourcesFixtures';

const api = vi.hoisted(() => ({
  getBotKnowledgeOverview: vi.fn(),
  listBotKnowledgeItems: vi.fn(),
  listBotKnowledgeQuestions: vi.fn(),
  getBotKnowledgeHistory: vi.fn(),
  checkBotKnowledgeText: vi.fn(),
  createBotKnowledgeItem: vi.fn(),
  makeBotKnowledgeItemLive: vi.fn(),
  tryBotKnowledge: vi.fn(),
  listBotSources: vi.fn(),
  getBotSource: vi.fn(),
}));
vi.mock('../api', () => ({ api }));
vi.mock('../lib/auth', () => ({ useAuth: () => ({ user: { id: 'u1' }, role: 'admin', principal: 'staff' }) }));

import { BotKnowledgePage } from './BotKnowledgePage';
import { resetBotKnowledgeArmedCache } from '../lib/bot-knowledge';
import { COPY } from '../components/bot-knowledge/botKnowledgeCopy';

function Where() {
  const loc = useLocation();
  return <p data-testid="where">{loc.search}</p>;
}

function renderPage(entry = '/bot-knowledge') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route
          path="/bot-knowledge"
          element={
            <>
              <BotKnowledgePage />
              <Where />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  resetBotKnowledgeArmedCache();
  for (const fn of Object.values(api)) fn.mockReset();
  api.getBotKnowledgeOverview.mockResolvedValue(makeOverview());
  api.listBotKnowledgeItems.mockResolvedValue({ items: [makeItem()], total: 1 });
  api.listBotKnowledgeQuestions.mockResolvedValue({ since: '', total: 0, groups: [] });
  api.getBotKnowledgeHistory.mockResolvedValue({ items: [], next_cursor: null });
  api.checkBotKnowledgeText.mockResolvedValue({ blocked: [] });
});

describe('BotKnowledgePage', () => {
  it('the Try it chat and the Knowledge filters survive a trip to another tab', async () => {
    api.tryBotKnowledge.mockResolvedValue({
      outcome: 'reply',
      messages: [{ by: 'bot', text: 'The call takes about 10 minutes.' }],
      items_given: [],
      pay_item_id: null,
      website_sent: false,
      dropped: [],
      would_list_question: false,
      ms: 900,
      prompt_version: 'v',
      enabled: true,
    });
    renderPage();
    const tabs = await screen.findByRole('tablist', { name: COPY.title });
    // Knowledge: show archived.
    fireEvent.click(await screen.findByRole('checkbox', { name: COPY.showArchived }));
    await waitFor(() => expect(api.listBotKnowledgeItems).toHaveBeenLastCalledWith({ archived: true }, expect.anything()));
    // Try it: one exchange.
    fireEvent.click(within(tabs).getByRole('tab', { name: 'Try it' }));
    fireEvent.click(await screen.findByRole('button', { name: 'How long is the call?' }));
    expect(await screen.findByText('The call takes about 10 minutes.')).toBeInTheDocument();
    // Away to History and back.
    fireEvent.click(within(tabs).getByRole('tab', { name: 'History' }));
    fireEvent.click(within(tabs).getByRole('tab', { name: 'Try it' }));
    expect(screen.getByText('The call takes about 10 minutes.')).toBeVisible();
    fireEvent.click(within(tabs).getByRole('tab', { name: 'Knowledge' }));
    expect(screen.getByRole('checkbox', { name: COPY.showArchived })).toBeChecked();
    expect(api.tryBotKnowledge).toHaveBeenCalledTimes(1);
  });

  it('the off message is plain words', async () => {
    api.getBotKnowledgeOverview.mockResolvedValue({ armed: false });
    renderPage();
    expect(await screen.findByText(COPY.notArmed)).toBeInTheDocument();
    expect(COPY.notArmed).not.toMatch(/server/i);
  });

  it('renders the five tabs for an admin and four for an interviewer', async () => {
    const first = renderPage();
    const tabs = await screen.findByRole('tablist', { name: COPY.title });
    expect(within(tabs).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Knowledge', 'Teach the bot', 'Try it', 'History', 'Settings']);
    expect(screen.getByRole('heading', { level: 1, name: COPY.title })).toBeInTheDocument();
    expect(screen.getByText(COPY.subtitle)).toBeInTheDocument();
    first.unmount();

    resetBotKnowledgeArmedCache();
    api.getBotKnowledgeOverview.mockResolvedValue(makeOverview({ role: 'interviewer', open_questions: 3 }));
    renderPage('/bot-knowledge?tab=settings');
    const tabs2 = await screen.findByRole('tablist', { name: COPY.title });
    expect(within(tabs2).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Knowledge', 'Teach the bot (3)', 'Try it', 'History']);
    // ?tab=settings is the Knowledge tab for an interviewer.
    expect(within(tabs2).getByRole('tab', { name: 'Knowledge' })).toHaveAttribute('aria-selected', 'true');
  });

  it('shows the off badge and the Settings link for an admin', async () => {
    api.getBotKnowledgeOverview.mockResolvedValue(makeOverview({ settings: { ...makeOverview().settings, enabled: false } }));
    renderPage();
    expect(await screen.findByText(COPY.badgeOff)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: COPY.changeInSettings }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('?tab=settings'));
    expect(screen.getByRole('tab', { name: 'Settings' })).toHaveAttribute('aria-selected', 'true');
  });

  it('shows the on badge with no Settings link', async () => {
    renderPage();
    expect(await screen.findByText(COPY.badgeOn)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: COPY.changeInSettings })).toBeNull();
  });

  it('shows not ready when the database update is missing', async () => {
    api.getBotKnowledgeOverview.mockResolvedValue(makeOverview({ deployed: false, jobs: [], pools: [] }));
    renderPage();
    expect(await screen.findByText(COPY.notReady)).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(api.listBotKnowledgeItems).not.toHaveBeenCalled();
  });

  it('shows the error panel and retries', async () => {
    api.getBotKnowledgeOverview.mockRejectedValueOnce(apiError(500)).mockResolvedValue(makeOverview());
    renderPage();
    expect(await screen.findByText(COPY.loadFailed)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('tablist', { name: COPY.title })).toBeInTheDocument();
    expect(api.getBotKnowledgeOverview).toHaveBeenCalledTimes(2);
  });

  it('announces a save and reads the list and the overview again', async () => {
    const created = makeItem({ id: 'new-1', heading: 'company', body: 'We are a registered company.' });
    api.createBotKnowledgeItem.mockResolvedValue({ item: created });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: COPY.addKnowledge }));
    const dialog = await screen.findByRole('dialog', { name: COPY.editorAdd });
    fireEvent.change(within(dialog).getByLabelText(/^Text$/), { target: { value: 'We are a registered company.' } });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: COPY.saveDraft })).toBeEnabled(), { timeout: 3000 });
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.saveDraft }));
    expect(await screen.findByText(COPY.saved)).toBeInTheDocument();
    await waitFor(() => expect(api.listBotKnowledgeItems).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.getBotKnowledgeOverview).toHaveBeenCalledTimes(2));
  });
});

describe('the Sources tab (M067)', () => {
  const summary = { armed: true as const, deployed: true, enabled: true, in_use: true, waiting: 2, needs_review: 1, page_changed: 1, cannot_check: 0 };
  const names = async () => within(await screen.findByRole('tablist', { name: COPY.title })).getAllByRole('tab').map((t) => t.textContent);

  it('exists, with its count after Knowledge, only when the overview has the key', async () => {
    api.getBotKnowledgeOverview.mockResolvedValue(makeOverview({ sources: summary }));
    api.listBotSources.mockResolvedValue(makeList([]));
    renderPage();
    expect(await names()).toEqual(['Knowledge', 'Sources (2)', 'Teach the bot', 'Try it', 'History', 'Settings']);
    // Not opened yet: nothing of it is asked for.
    expect(api.listBotSources).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: 'Sources (2)' }));
    await waitFor(() => expect(api.listBotSources).toHaveBeenCalledWith({ archived: false }));
    expect(screen.getByTestId('where')).toHaveTextContent('?tab=sources');
  });

  it.each([null, 0])('a count of %s shows no number', async (waiting) => {
    api.getBotKnowledgeOverview.mockResolvedValue(makeOverview({ sources: { ...summary, waiting } }));
    renderPage();
    expect((await names())[1]).toBe('Sources');
  });

  it('without the key: no tab, no call, and its address opens Knowledge', async () => {
    renderPage('/bot-knowledge?tab=sources&source=x');
    expect(await names()).toEqual(['Knowledge', 'Teach the bot', 'Try it', 'History', 'Settings']);
    expect(screen.getByRole('tab', { name: 'Knowledge' })).toHaveAttribute('aria-selected', 'true');
    expect(api.listBotSources).not.toHaveBeenCalled();
    expect(api.getBotSource).not.toHaveBeenCalled();
  });

  it('S20: never for an interviewer, even if an answer had the key', async () => {
    api.getBotKnowledgeOverview.mockResolvedValue(makeOverview({ role: 'interviewer', sources: summary }));
    renderPage('/bot-knowledge?tab=sources');
    expect(await names()).toEqual(['Knowledge', 'Teach the bot', 'Try it', 'History']);
    expect(api.listBotSources).not.toHaveBeenCalled();
  });

  it('one source has an address of its own: opening it, and Back to the list', async () => {
    const source = makeSource({ label: 'Careers page', waiting: makeVersion([makeSection()]) });
    api.getBotKnowledgeOverview.mockResolvedValue(makeOverview({ sources: summary }));
    api.listBotSources.mockResolvedValue(makeList([source]));
    api.getBotSource.mockResolvedValue(makeDetail(source));
    renderPage('/bot-knowledge?tab=sources');
    fireEvent.click(await screen.findByRole('button', { name: 'Review: Careers page' }));
    expect(screen.getByTestId('where')).toHaveTextContent(`?tab=sources&source=${source.id}`);
    expect(await screen.findByRole('switch', { name: 'Health insurance' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'All sources' }));
    expect(screen.getByTestId('where')).toHaveTextContent(/^\?tab=sources$/);
    expect(await screen.findByRole('article', { name: 'Careers page' })).toBeInTheDocument();
  });

  it('S13: "not available yet" comes from the overview', async () => {
    api.getBotKnowledgeOverview.mockResolvedValue(makeOverview({ sources: { ...summary, deployed: false, waiting: null } }));
    renderPage('/bot-knowledge?tab=sources');
    expect(await screen.findByText('Sources are not available yet.')).toBeInTheDocument();
    expect(api.listBotSources).not.toHaveBeenCalled();
  });
});
