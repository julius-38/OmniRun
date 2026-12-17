'use client';

import { Activity } from 'lucide-react';
import type { TelemetryEntry } from '@/lib/types';

interface TelemetryLogProps {
  entries: TelemetryEntry[];
}

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '--:--:--';
  }
}

export function TelemetryLog({ entries }: TelemetryLogProps) {
  return (
    <section className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">
          Routing Telemetry Log
        </h2>
        <span className="font-mono text-xs text-[var(--text-muted)] tabular-nums">
          Last {entries.length} / 50
        </span>
      </div>

      {entries.length === 0 ? (
        <div className="flex flex-col items-center justify-center px-5 py-9 text-center">
          <Activity className="h-4 w-4 text-[var(--text-muted)]" />
          <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
            No routed requests recorded yet.
          </p>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            Send a prompt in the Chat Studio or call POST /v1/chat/completions.
          </p>
        </div>
      ) : (
        <div className="max-h-[340px] divide-y divide-[var(--border-subtle)] overflow-y-auto">
          {entries.map((entry) => {
            const isLocal = entry.engine === 'local';
            return (
              <div
                key={entry.id}
                className="flex items-start justify-between gap-3 px-5 py-3 hover:bg-[var(--bg-hover)]/50 transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span
                      className="inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap shrink-0"
                      style={{
                        backgroundColor: isLocal
                          ? 'var(--status-local-bg)'
                          : 'var(--status-cloud-bg)',
                        borderColor: isLocal
                          ? 'var(--status-local-border)'
                          : 'var(--status-cloud-border)',
                        color: isLocal
                          ? 'var(--status-local-text)'
                          : 'var(--status-cloud-text)',
                      }}
                    >
                      {isLocal ? 'LOCAL' : 'CLOUD'}
                    </span>
                    <span className="font-mono text-xs font-medium text-[var(--text-primary)] truncate">
                      {entry.model}
                    </span>
                    {entry.status === 'error' && (
                      <span
                        className="font-mono text-[10px] font-semibold shrink-0"
                        style={{ color: 'var(--status-err-text)' }}
                      >
                        ERR
                      </span>
                    )}
                  </div>
                  <div className="mt-1 truncate text-xs text-[var(--text-secondary)]">
                    {entry.status === 'error' && entry.errorMessage
                      ? entry.errorMessage
                      : entry.reason}
                  </div>
                </div>

                <div className="shrink-0 text-right font-mono text-[11px] tabular-nums">
                  <div className="text-[var(--text-primary)]">
                    {entry.tokens_per_sec.toFixed(1)} tok/s · {entry.latency_ms} ms
                  </div>
                  <div className="mt-0.5 text-[var(--text-muted)]">
                    {formatTime(entry.timestamp)}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
