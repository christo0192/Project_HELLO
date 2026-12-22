import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, makeItem, makeOverview } from '../test/botKnowledgeFixtures';

const api = vi.hoisted(() => ({
  getBotKnowledgeOverview: vi.fn(),
  listBotKnowledgeItems: vi.fn(),
  listBotKnowledgeQuestions: vi.fn(),
  getBotKnowledgeHistory: vi.fn(),
  checkBotKnowledgeText: vi.fn(),
  createBotKnowledgeItem: vi.fn(),
  makeBotKnowledgeItemLive: vi.fn(),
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
