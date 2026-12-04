/**
 * 403 Forbidden / Unauthorized page.
 *
 * Shown when a recruiter does not have permission to access a resource.
 * Stable UI — does not reveal account details or attempt recovery.
 *
 * M039: a signed-in account the app does not accept (an outside Google account,
 * or an organisation account with no access) used to be stuck here: the sign-in
 * page sends any signed-in session back into the app, which sends it here. So a
 * signed-in visitor is also offered "Sign out and use another account".
 */
import { useNavigate } from 'react-router-dom';
import { Brand } from '../components/navigation';
import { Button, GlassPanel } from '../components/design';
import { useAuth } from '../lib/auth';

export function UnauthorizedPage() {
  const { isAuthenticated, signOut } = useAuth();
  const navigate = useNavigate();

  const signOutAndSwitch = async () => {
    await signOut();
    navigate('/login', { replace: true });
  };

  return (
    <div className="app-ground flex min-h-screen items-center justify-center px-4 py-10">
      <main className="w-full max-w-md">
        <GlassPanel level="strong" padding="lg" className="text-center">
          <div className="flex justify-center">
            <Brand />
          </div>
          <p className="mt-6 text-stat text-ink-tertiary">403</p>
          <h1 className="mt-1 text-section text-ink">
            Access denied
          </h1>
          <p className="mt-1.5 text-label leading-5 text-ink-tertiary">
            You do not have permission to access this resource.
          </p>
          <p className="mt-1.5 text-label leading-5 text-ink-tertiary">
            This app is only for Interview Kickstart and Dexity Google Workspace accounts that have been given access.
          </p>
          {isAuthenticated && (
            <Button
              variant="primary"
              size="lg"
              className="mt-6 w-full"
              onClick={() => void signOutAndSwitch()}
            >
              Sign out and use another account
            </Button>
          )}
          <Button
            variant={isAuthenticated ? 'secondary' : 'primary'}
            size="lg"
            className={isAuthenticated ? 'mt-3 w-full' : 'mt-6 w-full'}
            onClick={() => (window.location.href = '/login')}
          >
            Return to sign-in
          </Button>
        </GlassPanel>
      </main>
    </div>
  );
}
