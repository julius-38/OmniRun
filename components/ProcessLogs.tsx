'use client';

import { ChevronDown, ChevronUp, Pause, Play, Terminal, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { authFetch } from '@/lib/authClient';
import type { ProcessLogEntry, RuntimeMode } from '@/lib/types';

interface ProcessLogsProps {
  runtimeMode: RuntimeMode;
  modelIds: string[];
}

function formatLogTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '--:--:--';
  }
}

export function ProcessLogs({ runtimeMode, modelIds }: ProcessLogsProps) {
  const [expanded, setExpanded] = useState(false);
  const [paused, setPaused] = useState(false);
  const [filterModel, setFilterModel] = useState('all');
  const [logs, setLogs] = useState<ProcessLogEntry[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!expanded || paused) return;

    let active = true;
    const load = () => {
      authFetch(`/api/logs?modelId=${encodeURIComponent(filterModel)}`, {
        cache: 'no-store',
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { logs?: ProcessLogEntry[] } | null) => {
          if (active && data?.logs) {
            setLogs(data.logs);
          }
        })
        .catch(() => {
          // ignore transient poll failure
        });
    };

    load();
    const timer = setInterval(load, 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [expanded, paused, filterModel]);

  useEffect(() => {
    if (!expanded || paused) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logs, expanded, paused]);

  const handleClear = async () => {
    try {
      await authFetch('/api/logs', { method: 'DELETE' });
      setLogs([]);
    } catch {
      // ignore
    }
  };

  return (
    <section className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <div className="flex items-center justify-between gap-2 px-5 py-3.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex flex-1 items-center justify-between gap-2 text-left"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
            <h2 className="text-sm font-semibold text-[var(--text-primary)] truncate">
              llama-server Process Logs
            </h2>
            {logs.length > 0 && (
              <span className="font-mono text-xs text-[var(--text-muted)] tabular-nums">
                {logs.length} lines
              </span>
            )}
          </div>
          {expanded ? (
            <ChevronUp className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          ) : (
            <ChevronDown className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          )}
        </button>
      </div>

      {expanded && (
        <div className="border-t border-[var(--border-subtle)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5">
            <select
              aria-label="Filter process logs by model"
              value={filterModel}
              onChange={(e) => setFilterModel(e.target.value)}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            >
              <option value="all">All processes</option>
              {modelIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPaused((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
              >
                {paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
                {paused ? 'Resume' : 'Pause'}
              </button>
              <button
                type="button"
                onClick={handleClear}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
              >
                <Trash2 className="h-3 w-3" />
                Clear
              </button>
            </div>
          </div>

          <div
            ref={scrollRef}
            className="h-52 overflow-y-auto bg-[var(--bg-code)] p-3.5 font-mono text-[11px] leading-5"
          >
            {logs.length === 0 ? (
              <div className="flex h-full items-center justify-center text-center text-[var(--text-muted)]">
                {runtimeMode === 'cloud-sandbox'
                  ? 'Process logs stream stdout/stderr here when llama-server runs locally.'
                  : 'No llama-server output yet. Load a local model to inspect startup and runtime logs.'}
              </div>
            ) : (
              logs.map((entry) => (
                <div key={entry.id} className="flex gap-2 break-all">
                  <span className="text-[var(--text-muted)] shrink-0 tabular-nums">
                    {formatLogTime(entry.timestamp)}
                  </span>
                  <span className="text-[var(--accent-ink)] shrink-0">[{entry.modelId}]</span>
                  <span
                    style={{
                      color:
                        entry.stream === 'stderr'
                          ? 'var(--status-warn-text)'
                          : entry.stream === 'system'
                            ? 'var(--status-cloud-text)'
                            : 'var(--text-primary)',
                    }}
                  >
                    {entry.line}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </section>
  );
}
