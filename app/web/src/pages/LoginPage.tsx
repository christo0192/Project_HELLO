/**
 * Login page — Google Workspace SSO only.
 *
 * Google is the only way in (owner, 2026-12-13: "remove the email and
 * password text box and keep only the google login as only that is
 * allowed"). The email/password form, its submit button and the "or continue
 * with" divider are gone; `signIn` stays in lib/auth.tsx, unused here.
 *
 * Public signup is NOT supported — only existing recruiter accounts, and
 * only with an allowlisted company account.
 *
 * Access model (enforced server-side by the API allowlist resolver):
 *   - The verified Supabase email must be an exact @interviewkickstart.com or
 *     @dexity.com address (both accepted during the domain switch, 0133)
 *     present (and active) in the email_allowlist table.
 *   - Google Workspace (OAuth) is the sign-in when VITE_SSO_PROVIDERS
 *     includes google. `hd` is never trusted client-side; the server
 *     re-checks the verified email on every request.
 *   - Errors are deliberately generic — they never distinguish "wrong
 *     domain" from "not allowlisted" from "no such account".
 *
 * The OAuth button does not fake a production setup: it only renders when
 * the environment actually configures the provider, and it redirects
 * through the normal Supabase flow. Without it the page says plainly that
 * Google sign-in is not configured here, so it is never blank.
 */

import { useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth, COMPANY_EMAIL_DOMAINS_LABEL } from '../lib/auth';
import { rememberReturnTo, sanitizeReturnTo } from '../lib/return-to';
import { Brand } from '../components/navigation';
import { Button, InlineNotice } from '../components/design';

function getSsoProviders(): string[] {
  const raw = import.meta.env.VITE_SSO_PROVIDERS;
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/** Inline Google "G" mark — no external assets, safe for tests/offline. */
function GoogleMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5">
      <path
        fill="#4285F4"
        d="M23.52 12.27c0-.85-.08-1.66-.22-2.45H12v4.64h6.46a5.53 5.53 0 0 1-2.4 3.63v3h3.87c2.27-2.09 3.59-5.17 3.59-8.82Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.96-1.07 7.94-2.91l-3.87-3c-1.08.72-2.45 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.29v3.1A12 12 0 0 0 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.27 14.28A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.37-2.28V6.62H1.29a12 12 0 0 0 0 10.76l3.98-3.1Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.76c1.76 0 3.34.6 4.58 1.79l3.44-3.44A11.98 11.98 0 0 0 12 0 12 12 0 0 0 1.29 6.62l3.98 3.1C6.22 6.87 8.87 4.76 12 4.76Z"
      />
    </svg>
  );
}

export function LoginPage() {
  const { signInWithSSO, isAuthenticated } = useAuth();
  const location = useLocation();
  const [error, setError] = useState<string | null>(null);

  const ssoProviders = getSsoProviders();

  // A deep link that bounced through the guard carries its destination in
  // router state. Re-validated here against the same exact path allowlist —
  // state is not a trust boundary, and there is no `?next=` to honour — so an
  // unrecognized value simply falls back to the normal landing route.
  const returnTo = sanitizeReturnTo(
    (location.state as { returnTo?: unknown } | null)?.returnTo,
  );

  // If already authenticated, redirect to the validated return-to (or the
  // normal landing route).
  if (isAuthenticated) {
    return <Navigate to={returnTo ?? '/candidates'} replace />;
  }

  async function handleSSO(provider: string) {
    setError(null);
    try {
      // SSO leaves the SPA entirely, so the validated deep link is parked for
      // the round trip AND handed to the provider as the return URL. Both
      // paths re-run `sanitizeReturnTo`; an absent/rejected value simply
      // lands on the normal route.
      rememberReturnTo(returnTo);
      await signInWithSSO(provider, returnTo ?? undefined);
    } catch {
      // Generic message — never leaks OAuth/allowlist configuration details.
      setError('Sign-in with Google is unavailable right now. Please try again later.');
    }
  }

  return (
    <div className="app-ground flex min-h-screen items-center justify-center px-4 py-10">
      <main className="w-full max-w-sm">
        {/* One sheet on the desk, like the app behind it. */}
        <div className="sheet p-6 sm:p-8">
          <Brand />
          <h1 className="mt-6 border-t border-line-strong pt-5 text-section text-ink">
            Recruiter sign-in
          </h1>

          <div className="mt-4 space-y-4">
            {error && (
              <InlineNotice tone="danger" role="alert">
                {error}
              </InlineNotice>
            )}

            {ssoProviders.includes('google') ? (
              <Button
                type="button"
                variant="secondary"
                size="lg"
                onClick={() => handleSSO('google')}
                className="w-full"
              >
                <GoogleMark />
                <span>Continue with Google Workspace</span>
              </Button>
            ) : (
              <InlineNotice>Google sign-in is not configured for this environment.</InlineNotice>
            )}
          </div>

          <div className="mt-6 space-y-1.5 border-t border-line-strong pt-4">
            <p className="text-xs leading-5 text-ink-tertiary">
              Company-only access: sign in with your{' '}
              <span className="font-medium text-ink-secondary">
                {COMPANY_EMAIL_DOMAINS_LABEL}
              </span>{' '}
              Google Workspace account.
            </p>
            <p className="text-xs leading-5 text-ink-tertiary">
              Access is limited to authorised team members. Sign-up is not
              available.
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}
