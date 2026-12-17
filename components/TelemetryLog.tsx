'use client';

import { Activity } from 'lucide-react';
import type { TelemetryEntry } from '@/lib/types';

interface TelemetryLogProps {
  entries: TelemetryEntry[];
}

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '--:--:--';
  }
}

export function TelemetryLog({ entries }: TelemetryLogProps) {
  return (
    <section className="rounded-lg border border-[#1E1E24] bg-[#111114]">
      <div className="flex items-center justify-between gap-2 border-b border-[#1E1E24] px-4 py-3">
        <h2 className="text-sm font-semibold text-[#FAFAFA]">
          Routing Telemetry Log
        </h2>
        <span className="font-mono text-xs text-[#71717A] tabular-nums">
          Last {entries.length} / 50
        </span>
      </div>

      {entries.length === 0 ? (
        <div className="flex flex-col items-center justify-center px-4 py-8 text-center">
          <Activity className="h-4 w-4 text-[#52525B]" />
          <p className="mt-2 text-xs text-[#A1A1AA]">No routed requests recorded yet.</p>
          <p className="mt-0.5 text-[11px] text-[#71717A]">
            Send a prompt in the Chat Tester or call POST /v1/chat/completions.
          </p>
        </div>
      ) : (
        <div className="max-h-[340px] divide-y divide-[#1E1E24] overflow-y-auto">
          {entries.map((entry) => {
            const isLocal = entry.engine === 'local';
            return (
              <div
                key={entry.id}
                className="flex items-start justify-between gap-3 px-4 py-2.5 hover:bg-[#16161B] transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap shrink-0 ${
                        isLocal
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                          : 'border-sky-500/30 bg-sky-500/10 text-sky-400'
                      }`}
                    >
                      {isLocal ? 'LOCAL' : 'CLOUD'}
                    </span>
                    <span className="font-mono text-xs font-medium text-[#FAFAFA] truncate">
                      {entry.model}
                    </span>
                    {entry.status === 'error' && (
                      <span className="font-mono text-[10px] text-red-400 shrink-0">
                        ERR
                      </span>
                    )}
                  </div>
                  <div className="mt-1 truncate text-xs text-[#A1A1AA]">
                    {entry.status === 'error' && entry.errorMessage
                      ? entry.errorMessage
                      : entry.reason}
                  </div>
                </div>

                <div className="shrink-0 text-right font-mono text-[11px] tabular-nums">
                  <div className="text-[#FAFAFA]">
                    {entry.tokens_per_sec.toFixed(1)} tok/s · {entry.latency_ms} ms
                  </div>
                  <div className="mt-0.5 text-[#71717A]">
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
