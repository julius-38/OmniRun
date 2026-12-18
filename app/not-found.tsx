import { ArrowLeft, Terminal } from 'lucide-react';
import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] px-6 text-[var(--text-primary)]">
      <div className="w-full max-w-md rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--accent)]">
            <Terminal className="h-4 w-4" />
          </div>
          <div>
            <h1 className="text-sm font-semibold">Route Not Found</h1>
            <p className="text-[11px] font-mono text-[var(--text-muted)]">HTTP 404</p>
          </div>
        </div>
        <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
          The requested page does not exist in OmniRun. Return to the main control plane workspace.
        </p>
        <Link
          href="/"
          className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 text-xs font-semibold text-white transition-colors hover:bg-[var(--accent-hover)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Workspace
        </Link>
      </div>
    </div>
  );
}
