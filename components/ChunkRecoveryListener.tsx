'use client';

import { useEffect } from 'react';

const RECOVERY_STORAGE_KEY = 'omnirun_chunk_reload_ts';
const COOLDOWN_MS = 15_000;

function isChunkLoadMessage(text: string): boolean {
  return (
    text.includes('ChunkLoadError') ||
    text.includes('Loading chunk') ||
    text.includes('Failed to fetch dynamically imported module')
  );
}

function attemptSingleReload(): void {
  try {
    const lastTs = Number(window.sessionStorage.getItem(RECOVERY_STORAGE_KEY) || '0');
    const now = Date.now();
    if (Number.isFinite(lastTs) && now - lastTs < COOLDOWN_MS) {
      return;
    }
    window.sessionStorage.setItem(RECOVERY_STORAGE_KEY, String(now));
    window.location.reload();
  } catch {
    // ignore storage restrictions
  }
}

export function ChunkRecoveryListener() {
  useEffect(() => {
    const onError = (event: ErrorEvent) => {
      const msg = `${event.message || ''} ${event.error?.name || ''} ${event.error?.message || ''}`;
      if (isChunkLoadMessage(msg)) {
        attemptSingleReload();
      }
    };

    const onRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason as { name?: unknown; message?: unknown } | string | undefined;
      const msg =
        typeof reason === 'string'
          ? reason
          : `${String(reason?.name ?? '')} ${String(reason?.message ?? '')}`;
      if (isChunkLoadMessage(msg)) {
        attemptSingleReload();
      }
    };

    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, []);

  return null;
}
