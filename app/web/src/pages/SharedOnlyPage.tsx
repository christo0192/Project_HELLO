/**
 * M039: where a shared viewer lands on any address that is not a shared
 * candidate link (`ProtectedRoute` sends them here). No app shell, no link:
 * a plain sentence and Sign out.
 */
import { useNavigate } from 'react-router-dom';
import { Brand } from '../components/navigation';
import { Button, GlassPanel } from '../components/design';
import { useAuth } from '../lib/auth';

export function SharedOnlyPage() {
  const { isAuthenticated, signOut } = useAuth();
  const navigate = useNavigate();

  const signOutAndLeave = async () => {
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
          <h1 className="mt-6 text-section text-ink">Shared candidate links only</h1>
          <p className="mt-1.5 text-label leading-5 text-ink-tertiary">
            You only have access to shared candidate links. Open the link you were sent.
          </p>
          {isAuthenticated && (
            <Button variant="secondary" size="lg" className="mt-6 w-full" onClick={() => void signOutAndLeave()}>
              Sign out
            </Button>
          )}
        </GlassPanel>
      </main>
    </div>
  );
}
