/**
 * Shown in place of a page whose file could not be loaded (lib/lazy-page.ts). Staff and candidates can both
 * see it, so it names nobody to ask. The look is ErrorBoundary's.
 */
export function PageLoadFailed() {
  return (
    <div className="p-4">
      <div role="alert" className="rounded-xl border border-error/30 bg-error-soft p-8 text-center">
        <p className="text-sm font-semibold text-error">This page could not be loaded.</p>
        <p className="mx-auto mt-2 max-w-md text-xs text-ink-tertiary">
          There may be a newer version of it. Reload to open it. If this keeps happening, check your
          connection and try again in a few minutes.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-4 inline-flex items-center rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-surface-tertiary"
        >
          Reload
        </button>
      </div>
    </div>
  );
}
