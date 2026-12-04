/**
 * The blocked page and (M039) the shared-only page: an account the app does not
 * accept is never stuck, because a signed-in visitor can sign out and use
 * another account.
 */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedPage } from './UnauthorizedPage';
import { SharedOnlyPage } from './SharedOnlyPage';

const auth = vi.hoisted(() => ({ isAuthenticated: true, signOut: vi.fn() }));

vi.mock('../lib/auth', () => ({
  useAuth: () => ({ isAuthenticated: auth.isAuthenticated, signOut: auth.signOut }),
}));

function renderAt(path: '/unauthorized' | '/shared-only') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/unauthorized" element={<UnauthorizedPage />} />
        <Route path="/shared-only" element={<SharedOnlyPage />} />
        <Route path="/login" element={<div data-testid="login-page">Login</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.isAuthenticated = true;
  auth.signOut.mockResolvedValue(undefined);
});

describe('UnauthorizedPage', () => {
  it('keeps its heading and says who the app is for', () => {
    renderAt('/unauthorized');
    expect(screen.getByRole('heading', { name: 'Access denied' })).toBeInTheDocument();
    expect(
      screen.getByText(
        'This app is only for Interview Kickstart and Dexity Google Workspace accounts that have been given access.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Return to sign-in' })).toBeInTheDocument();
  });

  it('lets a signed-in account sign out and land on the sign-in page', async () => {
    renderAt('/unauthorized');
    await userEvent.click(screen.getByRole('button', { name: 'Sign out and use another account' }));
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('login-page')).toBeInTheDocument();
  });

  it('offers no sign-out to someone who is not signed in', () => {
    auth.isAuthenticated = false;
    renderAt('/unauthorized');
    expect(screen.queryByRole('button', { name: 'Sign out and use another account' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Return to sign-in' })).toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    const { container } = renderAt('/unauthorized');
    await expect(container).toHaveNoViolations();
  });
});

describe('SharedOnlyPage', () => {
  it('says only shared links are open to this account, with Sign out and no link', async () => {
    const { container } = renderAt('/shared-only');
    expect(
      screen.getByText('You only have access to shared candidate links. Open the link you were sent.'),
    ).toBeInTheDocument();
    expect(container.querySelectorAll('a')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('login-page')).toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    const { container } = renderAt('/shared-only');
    await expect(container).toHaveNoViolations();
  });
});
