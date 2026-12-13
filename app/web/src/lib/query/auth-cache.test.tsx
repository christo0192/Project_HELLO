/**
 * M045 S14 (design 4f, 4d): the sign-in provider owns the data cache's life. It is cancelled and cleared
 * BEFORE the Supabase sign-out, cleared when the session's user is not the one it was filled for, and a
 * 401 from the API (the existing `auth:unauthorized` path) clears it through the same sign-out. A sign-in
 * check that ends in "denied" (401 or 403 from GET /api/me) drops it too, so nothing held under the old
 * prefix can reappear if the person is let in again within the 10-minute memory window.
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueryClient } from '@tanstack/react-query';
import { AuthProvider, useAuth } from '../auth';
import { AUTH_UNAUTHORIZED_EVENT } from '../api-client';
import { createAppQueryClient } from './client';

type AuthCallback = (event: string, session: unknown) => void;

let mockAuth: Record<string, unknown> & { authCallback?: AuthCallback };

vi.mock('../supabase', () => ({
  supabase: new Proxy({}, { get: (_t, prop) => (prop === 'auth' ? mockAuth : undefined) }),
}));

const { getMe } = vi.hoisted(() => ({ getMe: vi.fn() }));
vi.mock('../../api', () => ({ api: { getMe } }));

function sessionFor(userId: string) {
  return { access_token: `at-${userId}`, user: { id: userId, email: `${userId}@example.com` } };
}

function setup(initialUser: string | null) {
  const calls: string[] = [];
  mockAuth = {
    getSession: vi.fn().mockResolvedValue({ data: { session: initialUser ? sessionFor(initialUser) : null }, error: null }),
    onAuthStateChange: vi.fn((callback: AuthCallback) => {
      mockAuth.authCallback = callback;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    }),
    signOut: vi.fn(async () => {
      calls.push('supabase.signOut');
      return { error: null };
    }),
    mfa: { getAuthenticatorAssuranceLevel: vi.fn().mockResolvedValue({ data: { currentLevel: 'aal1' }, error: null }) },
  };
  return calls;
}

function Consumer() {
  const { isLoading, user, signOut } = useAuth();
  if (isLoading) return <p>loading</p>;
  return (
    <div>
      <p>user: {user?.id ?? 'none'}</p>
      <button type="button" onClick={() => void signOut()}>
        Sign out
      </button>
    </div>
  );
}

const KEY = ['u', 'user-1', 'admin', 'candidate', 'c1'];
let client: QueryClient;

beforeEach(() => {
  client = createAppQueryClient();
  getMe.mockResolvedValue({ userId: 'user-1', email: 'user-1@example.com', role: 'admin', active: true });
});
afterEach(() => {
  cleanup();
  client.clear();
});

async function renderSignedIn(user: string | null) {
  render(
    <AuthProvider queryClient={client}>
      <Consumer />
    </AuthProvider>,
  );
  await screen.findByText(`user: ${user ?? 'none'}`);
}

describe('the data cache and the sign-in', () => {
  it('is cancelled and cleared before the Supabase sign-out', async () => {
    const calls = setup('user-1');
    await renderSignedIn('user-1');
    client.setQueryData(KEY, { name: 'Someone' });
    const cancel = vi.spyOn(client, 'cancelQueries').mockImplementation(async () => {
      calls.push('cancel');
    });
    const clear = vi.spyOn(client, 'clear').mockImplementation(() => {
      calls.push('clear');
    });
    await act(async () => {
      screen.getByRole('button', { name: 'Sign out' }).click();
    });
    expect(calls).toEqual(['cancel', 'clear', 'supabase.signOut']);
    cancel.mockRestore();
    clear.mockRestore();
  });

  it('really forgets every answer on sign-out', async () => {
    setup('user-1');
    await renderSignedIn('user-1');
    client.setQueryData(KEY, { name: 'Someone' });
    await act(async () => {
      screen.getByRole('button', { name: 'Sign out' }).click();
    });
    expect(client.getQueryData(KEY)).toBeUndefined();
  });

  it('is cleared when another user signs in in this tab, and kept for the same user', async () => {
    setup('user-1');
    await renderSignedIn('user-1');
    client.setQueryData(KEY, { name: 'Someone' });
    // The same user re-announced (tab focus): nothing is dropped.
    act(() => mockAuth.authCallback?.('SIGNED_IN', sessionFor('user-1')));
    expect(client.getQueryData(KEY)).toEqual({ name: 'Someone' });
    act(() => mockAuth.authCallback?.('TOKEN_REFRESHED', sessionFor('user-1')));
    expect(client.getQueryData(KEY)).toEqual({ name: 'Someone' });
    // Another user: dropped before anything renders for them.
    getMe.mockResolvedValue({ userId: 'user-2', email: 'user-2@example.com', role: 'viewer', active: true });
    act(() => mockAuth.authCallback?.('SIGNED_IN', sessionFor('user-2')));
    expect(client.getQueryData(KEY)).toBeUndefined();
    await screen.findByText('user: user-2');
  });

  it('is cleared when the session ends in another tab', async () => {
    setup('user-1');
    await renderSignedIn('user-1');
    client.setQueryData(KEY, { name: 'Someone' });
    act(() => mockAuth.authCallback?.('SIGNED_OUT', null));
    expect(client.getQueryData(KEY)).toBeUndefined();
  });

  it('is cleared by a 401 from the API, through the existing sign-out', async () => {
    setup('user-1');
    await renderSignedIn('user-1');
    client.setQueryData(KEY, { name: 'Someone' });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(AUTH_UNAUTHORIZED_EVENT));
    });
    expect(client.getQueryData(KEY)).toBeUndefined();
    await waitFor(() => expect(mockAuth.signOut).toHaveBeenCalled());
  });

  it('is dropped when a quiet re-check says the person is no longer allowed (403)', async () => {
    setup('user-1');
    await renderSignedIn('user-1');
    const base = getMe.mock.calls.length;
    client.setQueryData(KEY, { name: 'Someone' });
    // A transport failure keeps what was resolved, and the cache with it.
    getMe.mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 503 }));
    await act(async () => {
      mockAuth.authCallback?.('TOKEN_REFRESHED', sessionFor('user-1'));
    });
    await waitFor(() => expect(getMe.mock.calls.length).toBe(base + 1));
    expect(client.getQueryData(KEY)).toEqual({ name: 'Someone' });
    // The allowlist entry was revoked: denied, and the cache is dropped.
    getMe.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }));
    await act(async () => {
      mockAuth.authCallback?.('TOKEN_REFRESHED', sessionFor('user-1'));
    });
    await waitFor(() => expect(client.getQueryData(KEY)).toBeUndefined());
  });

  it('is dropped when a gated check ends denied, so a later allowed check finds nothing held', async () => {
    setup('user-1');
    await renderSignedIn('user-1');
    const base = getMe.mock.calls.length;
    // Denied by a quiet re-check first, so the next SIGNED_IN for this user takes the gated path.
    getMe.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }));
    await act(async () => {
      mockAuth.authCallback?.('TOKEN_REFRESHED', sessionFor('user-1'));
    });
    await waitFor(() => expect(getMe.mock.calls.length).toBe(base + 1));
    // An answer held under the old prefix (as a page still mounted could have put back).
    client.setQueryData(KEY, { name: 'Someone' });
    getMe.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }));
    await act(async () => {
      mockAuth.authCallback?.('SIGNED_IN', sessionFor('user-1'));
    });
    await waitFor(() => expect(getMe.mock.calls.length).toBe(base + 2));
    await waitFor(() => expect(client.getQueryData(KEY)).toBeUndefined());
    // Let in again inside the memory window: nothing of before is there to paint.
    await act(async () => {
      mockAuth.authCallback?.('SIGNED_IN', sessionFor('user-1'));
    });
    await waitFor(() => expect(getMe.mock.calls.length).toBe(base + 3));
    expect(client.getQueryData(KEY)).toBeUndefined();
  });

  it('provides the client to the pages below it', async () => {
    setup(null);
    const { useQueryClient } = await import('@tanstack/react-query');
    let seen: QueryClient | null = null;
    function Probe() {
      seen = useQueryClient();
      return null;
    }
    render(
      <AuthProvider queryClient={client}>
        <Probe />
      </AuthProvider>,
    );
    expect(seen).toBe(client);
  });
});
