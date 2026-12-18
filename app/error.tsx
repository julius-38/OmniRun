'use client';

import { AlertTriangle, RotateCcw } from 'lucide-react';
import { useEffect } from 'react';

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const isChunkError =
    error.name === 'ChunkLoadError' ||
    error.message.includes('ChunkLoadError') ||
    error.message.includes('Loading chunk');

  useEffect(() => {
    if (!isChunkError) return;
    try {
      const key = 'omnirun_chunk_reload_ts';
      const last = Number(window.sessionStorage.getItem(key) || '0');
      const now = Date.now();
      if (!Number.isFinite(last) || now - last >= 15_000) {
        window.sessionStorage.setItem(key, String(now));
        window.location.reload();
      }
    } catch {
      // ignore
    }
  }, [isChunkError]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] px-6 text-[var(--text-primary)]">
      <div className="w-full max-w-md rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4">
        <div className="flex items-center gap-2.5 text-sm font-semibold">
          <AlertTriangle className="h-4 w-4 text-[var(--accent)]" />
          <span>{isChunkError ? 'Refreshing updated workspace chunks' : 'Workspace interrupted'}</span>
        </div>
        <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
          {isChunkError
            ? 'A client script bundle timed out or updated while loading. Reload the page to fetch the fresh bundle.'
            : error.message || 'An unexpected error occurred in the workspace.'}
        </p>
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 text-xs font-semibold text-white"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reload App
          </button>
          <button
            type="button"
            onClick={() => reset()}
            className="inline-flex h-9 items-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3.5 text-xs font-medium text-[var(--text-primary)]"
          >
            Retry Render
          </button>
        </div>
      </div>
    </div>
  );
}
