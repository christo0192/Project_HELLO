import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, makeOverview } from '../../test/botKnowledgeFixtures';

const api = vi.hoisted(() => ({ saveBotKnowledgeSettings: vi.fn() }));
vi.mock('../../api', () => ({ api }));

import { SettingsTab, normaliseWebsite } from './SettingsTab';
import { COPY } from './botKnowledgeCopy';

const base = { ...makeOverview().settings, enabled: false, version: 7 };

function renderTab(settings = base) {
  const onSaved = vi.fn();
  const onStale = vi.fn();
  render(<SettingsTab settings={settings} onSaved={onSaved} onStale={onStale} />);
  return { onSaved, onStale };
}

beforeEach(() => {
  api.saveBotKnowledgeSettings.mockReset();
  api.saveBotKnowledgeSettings.mockImplementation(async (body) => ({ settings: { ...base, ...body, version: body.expected_version + 1 } }));
});

describe('SettingsTab', () => {
  it('switching on asks first and mentions Legal', async () => {
    const { onSaved } = renderTab();
    expect(screen.getByText(COPY.legalNote)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: COPY.settingsOn }));
    const dialog = screen.getByRole('dialog', { name: 'Switch on Bot knowledge?' });
    expect(dialog).toHaveTextContent('Check with Legal first');
    expect(api.saveBotKnowledgeSettings).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch on' }));
    await waitFor(() =>
      expect(api.saveBotKnowledgeSettings).toHaveBeenCalledWith({ enabled: true, pay_allowed: false, website: null, ta_access: false, expected_version: 7 }),
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }), 'Bot knowledge is on.'));
  });

  it('Let TAs use this page asks first and sends ta_access', async () => {
    renderTab();
    fireEvent.click(screen.getByRole('switch', { name: COPY.settingsTa }));
    const dialog = screen.getByRole('dialog', { name: 'Let TAs use Bot knowledge?' });
    expect(dialog).toHaveTextContent('Pay and all-jobs knowledge still need an admin.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Let TAs in' }));
    await waitFor(() => expect(api.saveBotKnowledgeSettings).toHaveBeenCalledWith(expect.objectContaining({ ta_access: true, enabled: false })));
  });

  it('pay asks first and says the text is sent word for word', async () => {
    renderTab();
    fireEvent.click(screen.getByRole('switch', { name: COPY.settingsPay }));
    const dialog = screen.getByRole('dialog', { name: 'Allow pay?' });
    expect(dialog).toHaveTextContent('word for word');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(api.saveBotKnowledgeSettings).not.toHaveBeenCalled();
  });

  it('the website must be https', async () => {
    renderTab();
    const field = screen.getByLabelText(/^Website address/);
    fireEvent.change(field, { target: { value: 'http://www.example-hiring.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(COPY.settingsWebsiteError)).toBeInTheDocument();
    expect(api.saveBotKnowledgeSettings).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: '  HTTPS://WWW.Example-Hiring.test/careers ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.saveBotKnowledgeSettings).toHaveBeenCalledWith(expect.objectContaining({ website: 'https://www.example-hiring.test/careers' })),
    );
    expect(normaliseWebsite('https://localhost')).toBeNull();
    expect(normaliseWebsite('https://a.test/x?y=1')).toBeNull();
    expect(normaliseWebsite('https://jobs.example-hiring.test')).toBe('https://jobs.example-hiring.test');
  });

  it('sends the version read, and a conflict says to reload', async () => {
    api.saveBotKnowledgeSettings.mockRejectedValue(apiError(409, { error: 'version_conflict', version: 8 }));
    const { onStale } = renderTab();
    fireEvent.click(screen.getByRole('switch', { name: COPY.settingsOn }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Switch on' }));
    await waitFor(() => expect(api.saveBotKnowledgeSettings).toHaveBeenCalledWith(expect.objectContaining({ expected_version: 7 })));
    expect(await screen.findByText(COPY.settingsConflict)).toBeInTheDocument();
    expect(onStale).toHaveBeenCalled();
  });
});
