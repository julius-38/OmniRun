'use client';

import {
  Activity,
  AlertCircle,
  Clock,
  Cpu,
  FileJson,
  FileSpreadsheet,
  Gauge,
  Play,
  Search,
  Square,
  Trash2,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { authFetch, subscribeAuthSse } from '@/lib/authClient';
import type {
  BenchmarkHistoryEntry,
  BenchmarkIterationResult,
  BenchmarkLiveSample,
  BenchmarkPromptPresetId,
  BenchmarkStatusPayload,
  ConfiguredModelState,
  HardwareProfile,
  OllamaModelInfo,
  RuntimeMode,
} from '@/lib/types';

interface BenchmarkStudioProps {
  runtimeMode: RuntimeMode;
  configuredModels: ConfiguredModelState[];
  ollamaModels: OllamaModelInfo[];
  hardwareProfile?: HardwareProfile | null;
  onBenchmarkFinished?: () => void;
}

const PROMPT_PRESET_OPTIONS: Array<{
  id: BenchmarkPromptPresetId;
  label: string;
  hint: string;
}> = [
  { id: 'short-qa', label: 'Short Q&A', hint: '~28 prompt tokens · isolates pure decode tok/s' },
  { id: 'code-gen', label: 'Code Gen', hint: '~56 prompt tokens · sustained TypeScript synthesis' },
  { id: 'reasoning', label: 'Reasoning', hint: '~96 prompt tokens · roofline analysis & math' },
  { id: 'long-context', label: 'Long Context', hint: '~1,150 prompt tokens · stresses cold TTFT & prefill' },
  { id: 'custom', label: 'Custom', hint: 'Benchmark any custom prompt text' },
];

function csvCell(val: string | number | boolean): string {
  const s = String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function triggerDownload(filename: string, mimeType: string, content: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms.toFixed(1)} ms`;
}

function formatRate(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val) || val <= 0) return '—';
  return `${val.toFixed(1)} tok/s`;
}

function ThroughputChart({ samples }: { samples: BenchmarkLiveSample[] }) {
  const width = 680;
  const height = 224;
  const padLeft = 50;
  const padRight = 18;
  const padTop = 18;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  if (samples.length === 0) {
    return (
      <div className="flex h-[224px] flex-col items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 text-center">
        <Activity className="mb-2 h-5 w-5 text-[var(--text-muted)]" />
        <p className="text-xs font-medium text-[var(--text-secondary)]">
          Live decode throughput waveform
        </p>
        <p className="mt-1 text-[11px] text-[var(--text-muted)]">
          Start a benchmark to stream real-time instantaneous and rolling average tokens/sec.
        </p>
      </div>
    );
  }

  const allValues = samples.flatMap((s) => [s.instantTokPerSec, s.cumulativeTokPerSec]);
  const maxVal = Math.max(10, Math.ceil(Math.max(...allValues) * 1.12));
  const minVal = 0;

  const toCoords = (selector: (s: BenchmarkLiveSample) => number) =>
    samples.map((s, idx) => {
      const xRatio = samples.length === 1 ? 0.5 : idx / (samples.length - 1);
      const yRatio = (selector(s) - minVal) / Math.max(1e-6, maxVal - minVal);
      return {
        x: padLeft + Math.min(1, Math.max(0, xRatio)) * plotW,
        y: padTop + (1 - Math.min(1, Math.max(0, yRatio))) * plotH,
      };
    });

  const instantCoords = toCoords((s) => s.instantTokPerSec);
  const avgCoords = toCoords((s) => s.cumulativeTokPerSec);

  const instantLine = instantCoords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const avgLine = avgCoords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaPoints =
    instantCoords.length >= 2
      ? `${instantCoords[0].x.toFixed(1)},${(padTop + plotH).toFixed(1)} ${instantLine} ${instantCoords[
          instantCoords.length - 1
        ].x.toFixed(1)},${(padTop + plotH).toFixed(1)}`
      : '';

  const latest = samples[samples.length - 1];
  const latestAvgPt = avgCoords[avgCoords.length - 1];
  const yTicks = [maxVal, maxVal / 2, 0];

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3.5 bg-[var(--accent)]" />
            Instant tok/s
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              className="h-0.5 w-3.5 border-t border-dashed"
              style={{ borderColor: 'var(--status-local-text)' }}
            />
            Rolling Avg tok/s
          </span>
        </div>
        <span className="font-mono tabular-nums text-[var(--text-secondary)]">
          Iter #{latest.iteration} · Token {latest.tokenIndex} · ITL {latest.itlMs.toFixed(1)} ms
        </span>
      </div>

      <div className="w-full overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-[208px] w-full select-none"
          role="img"
          aria-label="Real-time tokens per second benchmark chart"
        >
          <defs>
            <linearGradient id="omnirun-bench-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.24" />
              <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {yTicks.map((tickVal, idx) => {
            const y = padTop + (idx / 2) * plotH;
            return (
              <g key={idx}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  stroke="var(--border-subtle)"
                  strokeDasharray="3 3"
                />
                <text
                  x={padLeft - 8}
                  y={y + 4}
                  textAnchor="end"
                  fontSize="10"
                  fill="var(--text-muted)"
                  style={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {Math.round(tickVal)}
                </text>
              </g>
            );
          })}

          <line
            x1={padLeft}
            y1={padTop + plotH}
            x2={width - padRight}
            y2={padTop + plotH}
            stroke="var(--border-strong)"
          />

          {areaPoints && <polygon points={areaPoints} fill="url(#omnirun-bench-fill)" />}

          {instantCoords.length >= 2 && (
            <polyline
              fill="none"
              stroke="var(--accent)"
              strokeWidth="1.9"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={instantLine}
            />
          )}

          {avgCoords.length >= 2 && (
            <polyline
              fill="none"
              stroke="var(--status-local-text)"
              strokeWidth="1.75"
              strokeDasharray="4 3"
              strokeLinejoin="round"
              points={avgLine}
            />
          )}

          {latestAvgPt && (
            <circle
              cx={latestAvgPt.x}
              cy={latestAvgPt.y}
              r="3.5"
              fill="var(--status-local-text)"
            />
          )}

          <text
            x={padLeft}
            y={height - 8}
            textAnchor="start"
            fontSize="10"
            fill="var(--text-muted)"
          >
            Sample 1
          </text>
          <text
            x={width - padRight}
            y={height - 8}
            textAnchor="end"
            fontSize="10"
            fill="var(--text-muted)"
            style={{ fontVariantNumeric: 'tabular-nums' }}
          >
            {samples.length} samples · {formatMs(latest.elapsedMs)}
          </text>
        </svg>
      </div>
    </div>
  );
}

export function BenchmarkStudio({
  runtimeMode,
  configuredModels,
  ollamaModels,
  hardwareProfile,
  onBenchmarkFinished,
}: BenchmarkStudioProps) {
  const [benchState, setBenchState] = useState<BenchmarkStatusPayload | null>(null);
  const [samples, setSamples] = useState<BenchmarkLiveSample[]>([]);
  const [liveOutputText, setLiveOutputText] = useState('');
  const [liveTtftMs, setLiveTtftMs] = useState<number | null>(null);
  const [liveGenTokPerSec, setLiveGenTokPerSec] = useState(0);
  const [livePeakTokPerSec, setLivePeakTokPerSec] = useState(0);
  const [livePromptTokPerSec, setLivePromptTokPerSec] = useState<number | null>(null);
  const [liveTokensGenerated, setLiveTokensGenerated] = useState(0);
  const [liveElapsedMs, setLiveElapsedMs] = useState(0);

  const [selectedModelOverride, setSelectedModelOverride] = useState<string | null>(null);
  const [promptPreset, setPromptPreset] = useState<BenchmarkPromptPresetId>('short-qa');
  const [customPrompt, setCustomPrompt] = useState(
    'Summarize the key differences between Q4_K_M, Q5_K_M, and Q8_0 GGUF quantization formats for local LLM inference.'
  );
  const [maxTokens, setMaxTokens] = useState(128);
  const [iterations, setIterations] = useState(3);
  const [warmupRuns, setWarmupRuns] = useState(1);
  const [temperature, setTemperature] = useState(0.2);
  const [cachePrompt, setCachePrompt] = useState(false);

  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [historySearch, setHistorySearch] = useState('');

  const outputRef = useRef<HTMLDivElement>(null);
  const prevStatusRef = useRef<string>('idle');
  const onFinishedRef = useRef(onBenchmarkFinished);
  useEffect(() => {
    onFinishedRef.current = onBenchmarkFinished;
  }, [onBenchmarkFinished]);

  const selectableModels = useMemo(() => {
    const items: Array<{ id: string; label: string; detail: string; ready: boolean }> = [];
    for (const m of configuredModels) {
      if (m.embeddings) continue;
      items.push({
        id: m.id,
        label: m.id,
        detail: `${m.file} · ${m.status === 'loaded' ? 'Loaded' : m.downloaded ? 'Downloaded' : 'Config'}`,
        ready: m.downloaded || m.status === 'loaded',
      });
    }
    for (const o of ollamaModels) {
      items.push({
        id: o.id,
        label: o.id,
        detail: `Ollama blob · ${o.status === 'loaded' ? 'Loaded' : 'On disk'}`,
        ready: true,
      });
    }
    return items;
  }, [configuredModels, ollamaModels]);

  const selectedModelId = useMemo(() => {
    if (selectedModelOverride && selectableModels.some((m) => m.id === selectedModelOverride)) {
      return selectedModelOverride;
    }
    const readyFirst = selectableModels.find((m) => m.ready);
    return readyFirst?.id ?? selectableModels[0]?.id ?? '';
  }, [selectedModelOverride, selectableModels]);

  const applySnapshot = useCallback((payload: BenchmarkStatusPayload) => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = payload.status;
    setBenchState(payload);
    setSamples(payload.samples);
    setLiveOutputText(payload.liveOutputText);
    setLiveTtftMs(payload.liveTtftMs);
    setLiveGenTokPerSec(payload.liveGenTokPerSec);
    setLivePeakTokPerSec(payload.livePeakTokPerSec);
    setLivePromptTokPerSec(payload.livePromptTokPerSec);
    setLiveTokensGenerated(payload.liveTokensGenerated);
    setLiveElapsedMs(payload.liveElapsedMs);

    if (
      (prev === 'running' || prev === 'warmup' || prev === 'loading') &&
      payload.status === 'completed'
    ) {
      onFinishedRef.current?.();
    }
  }, []);

  useEffect(() => {
    let active = true;
    const hydrate = async () => {
      try {
        const res = await authFetch('/api/benchmark/status', { cache: 'no-store' });
        if (!res.ok || !active) return;
        const data = (await res.json()) as BenchmarkStatusPayload;
        if (active) applySnapshot(data);
      } catch {
        // ignore transient poll error
      }
    };
    void hydrate();

    const unsubscribe = subscribeAuthSse('/api/benchmark/stream', {
      onEvent: (eventName, rawData) => {
        if (!active) return;
        try {
          if (eventName === 'snapshot' || eventName === 'status') {
            applySnapshot(JSON.parse(rawData) as BenchmarkStatusPayload);
          } else if (eventName === 'ttft') {
            const data = JSON.parse(rawData) as {
              ttftMs: number;
              promptTokPerSec: number | null;
            };
            setLiveTtftMs(data.ttftMs);
            if (data.promptTokPerSec !== null) {
              setLivePromptTokPerSec(data.promptTokPerSec);
            }
          } else if (eventName === 'sample') {
            const data = JSON.parse(rawData) as {
              sample: BenchmarkLiveSample;
              liveTokensGenerated: number;
              liveGenTokPerSec: number;
              livePeakTokPerSec: number;
              liveElapsedMs: number;
              delta?: string;
            };
            setSamples((prev) =>
              prev.some((s) => s.seq === data.sample.seq)
                ? prev
                : [...prev.slice(-599), data.sample]
            );
            setLiveTokensGenerated(data.liveTokensGenerated);
            setLiveGenTokPerSec(data.liveGenTokPerSec);
            setLivePeakTokPerSec(data.livePeakTokPerSec);
            setLiveElapsedMs(data.liveElapsedMs);
            if (data.delta) {
              setLiveOutputText((prev) => (prev + data.delta).slice(-1600));
            }
          } else if (eventName === 'iteration') {
            const run = JSON.parse(rawData) as BenchmarkIterationResult;
            setBenchState((prev) => {
              if (!prev) return prev;
              if (prev.completedRuns.some((r) => r.iteration === run.iteration)) return prev;
              return { ...prev, completedRuns: [...prev.completedRuns, run] };
            });
          }
        } catch {
          // ignore
        }
      },
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [applySnapshot]);

  useEffect(() => {
    if (outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [liveOutputText]);

  const status = benchState?.status ?? 'idle';
  const isActive = status === 'loading' || status === 'warmup' || status === 'running';
  const summary = benchState?.summary ?? null;
  const completedRuns = benchState?.completedRuns ?? [];
  const history = useMemo(() => benchState?.history ?? [], [benchState]);

  const filteredHistory = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    if (!q) return history;
    return history.filter(
      (h) =>
        h.modelId.toLowerCase().includes(q) ||
        h.modelLabel.toLowerCase().includes(q) ||
        h.promptPreset.toLowerCase().includes(q) ||
        h.hardwareLabel.toLowerCase().includes(q)
    );
  }, [history, historySearch]);

  const maxHistoryTps = useMemo(() => {
    if (filteredHistory.length === 0) return 1;
    return Math.max(1, ...filteredHistory.map((h) => h.summary.avgGenTokPerSec));
  }, [filteredHistory]);

  const handleStart = async () => {
    if (!selectedModelId) {
      setActionError('Add or scan at least one local GGUF or Ollama model first.');
      return;
    }
    setActionError(null);
    setStarting(true);
    try {
      const res = await authFetch('/api/benchmark/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: selectedModelId,
          promptPreset,
          ...(promptPreset === 'custom' ? { customPrompt } : {}),
          maxTokens,
          iterations,
          warmupRuns,
          temperature,
          cachePrompt,
        }),
      });
      const data = (await res.json()) as BenchmarkStatusPayload & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to start benchmark.');
      applySnapshot(data);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to start benchmark.');
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    setActionError(null);
    setStopping(true);
    try {
      const res = await authFetch('/api/benchmark/stop', { method: 'POST' });
      const data = (await res.json()) as BenchmarkStatusPayload & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to stop benchmark.');
      applySnapshot(data);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to stop benchmark.');
    } finally {
      setStopping(false);
    }
  };

  const handleDeleteHistory = async (id?: string) => {
    setActionError(null);
    try {
      const url = id ? `/api/benchmark/history?id=${encodeURIComponent(id)}` : '/api/benchmark/history';
      const res = await authFetch(url, { method: 'DELETE' });
      const data = (await res.json()) as BenchmarkStatusPayload & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to delete benchmark history.');
      applySnapshot(data);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to update benchmark history.');
    }
  };

  const handleExportCsv = () => {
    const rows: string[] = [
      [
        'timestamp',
        'model_id',
        'mode',
        'preset',
        'max_tokens',
        'iterations',
        'cache_prompt',
        'avg_ttft_ms',
        'avg_gen_tok_per_sec',
        'peak_gen_tok_per_sec',
        'avg_prompt_tok_per_sec',
        'mean_itl_ms',
        'p95_itl_ms',
        'hardware',
      ].join(','),
    ];
    for (const h of history) {
      rows.push(
        [
          csvCell(h.timestamp),
          csvCell(h.modelId),
          csvCell(h.mode),
          csvCell(h.promptPreset),
          csvCell(h.maxTokens),
          csvCell(h.iterations),
          csvCell(h.cachePrompt),
          csvCell(h.summary.avgTtftMs),
          csvCell(h.summary.avgGenTokPerSec),
          csvCell(h.summary.peakGenTokPerSec),
          csvCell(h.summary.avgPromptTokPerSec),
          csvCell(h.summary.meanItlMs),
          csvCell(h.summary.p95ItlMs),
          csvCell(h.hardwareLabel),
        ].join(',')
      );
    }
    triggerDownload(`omnirun-benchmarks-${Date.now()}.csv`, 'text/csv;charset=utf-8', rows.join('\n'));
  };

  const handleExportJson = () => {
    triggerDownload(
      `omnirun-benchmarks-${Date.now()}.json`,
      'application/json',
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          hardwareProfile: hardwareProfile ?? null,
          latestRun: {
            config: benchState?.currentConfig ?? null,
            summary,
            runs: completedRuns,
          },
          history,
        },
        null,
        2
      )
    );
  };

  const displayTokPerSec = isActive ? liveGenTokPerSec : summary?.avgGenTokPerSec ?? liveGenTokPerSec;
  const displayPeakTps = isActive
    ? livePeakTokPerSec
    : Math.max(summary?.peakGenTokPerSec ?? 0, livePeakTokPerSec);
  const displayTtft = isActive ? liveTtftMs : summary?.avgTtftMs ?? liveTtftMs;
  const displayPrefill = isActive
    ? livePromptTokPerSec
    : summary?.avgPromptTokPerSec ?? livePromptTokPerSec;
  const latestSampleItl = samples.length > 0 ? samples[samples.length - 1].itlMs : null;
  const displayItl = isActive ? latestSampleItl : summary?.meanItlMs ?? latestSampleItl;
  const displayP95Itl = summary?.p95ItlMs ?? null;

  const activePresetMeta = PROMPT_PRESET_OPTIONS.find((p) => p.id === promptPreset);

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-5">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--accent)]">
                <Gauge className="h-4 w-4" />
              </div>
              <h1 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
                Local llama.cpp Benchmark Runner
              </h1>
            </div>
            <p className="text-xs text-[var(--text-muted)]">
              Measure real-time decode throughput (tok/s), time-to-first-token (TTFT), prompt prefill speed, and inter-token latency directly against local llama-server models.
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-[var(--text-muted)]">
              <span>
                {runtimeMode === 'local'
                  ? 'Direct local llama-server SSE timings'
                  : 'Cloud Sandbox live simulation (install llama-server for real hardware timings)'}
              </span>
              {hardwareProfile && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {hardwareProfile.gpuAvailable
                      ? `${hardwareProfile.gpuName} (${hardwareProfile.vramGB} GB VRAM)`
                      : `CPU / ${hardwareProfile.ramGB} GB RAM`}
                  </span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span className="font-medium text-[var(--text-secondary)]">
                {benchState?.stage ?? 'Ready'}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 self-start md:self-auto shrink-0">
            <button
              type="button"
              disabled={history.length === 0}
              onClick={handleExportCsv}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <FileSpreadsheet className="h-3.5 w-3.5 text-[var(--accent)]" />
              Export CSV
            </button>
            <button
              type="button"
              disabled={history.length === 0 && completedRuns.length === 0}
              onClick={handleExportJson}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <FileJson className="h-3.5 w-3.5 text-[var(--accent)]" />
              Export JSON
            </button>
          </div>
        </div>
      </section>

      {/* 4-Column Real-Time KPI Strip */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Decode Throughput</span>
            <Zap className="h-3.5 w-3.5 text-[var(--accent)]" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-[var(--text-primary)] tabular-nums">
            {displayTokPerSec > 0 ? displayTokPerSec.toFixed(1) : '—'}
            <span className="ml-1 text-xs font-normal text-[var(--text-muted)]">tok/s</span>
          </div>
          <div className="mt-1 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
            Peak {displayPeakTps > 0 ? `${displayPeakTps.toFixed(1)} tok/s` : '—'} ·{' '}
            {liveTokensGenerated} tok
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Time to First Token</span>
            <Clock className="h-3.5 w-3.5 text-[var(--accent)]" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-[var(--text-primary)] tabular-nums">
            {displayTtft !== null ? displayTtft.toFixed(1) : '—'}
            <span className="ml-1 text-xs font-normal text-[var(--text-muted)]">ms</span>
          </div>
          <div className="mt-1 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
            {summary
              ? `Min ${summary.minTtftMs.toFixed(1)} ms · Max ${summary.maxTtftMs.toFixed(1)} ms`
              : cachePrompt
                ? 'KV cache enabled'
                : 'Cold prefill mode'}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Prompt Prefill</span>
            <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-[var(--text-primary)] tabular-nums">
            {displayPrefill !== null && displayPrefill > 0 ? displayPrefill.toFixed(0) : '—'}
            <span className="ml-1 text-xs font-normal text-[var(--text-muted)]">pp tok/s</span>
          </div>
          <div className="mt-1 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
            {summary
              ? `${summary.totalPromptTokens} total prompt tokens`
              : `Elapsed ${formatMs(liveElapsedMs)}`}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Inter-Token Latency</span>
            <Activity className="h-3.5 w-3.5 text-[var(--accent)]" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-[var(--text-primary)] tabular-nums">
            {displayItl !== null && displayItl > 0 ? displayItl.toFixed(1) : '—'}
            <span className="ml-1 text-xs font-normal text-[var(--text-muted)]">ms/tok</span>
          </div>
          <div className="mt-1 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
            {displayP95Itl !== null
              ? `p95 ${displayP95Itl.toFixed(1)} ms · Iter ${benchState?.currentIteration ?? 0}/${benchState?.totalIterations ?? iterations}`
              : `Iter ${benchState?.currentIteration ?? 0}/${benchState?.totalIterations ?? iterations}`}
          </div>
        </div>
      </section>

      {(actionError || benchState?.error) && (
        <div
          className="flex items-center gap-2 rounded-xl border px-4 py-3 text-xs font-medium"
          style={{
            backgroundColor: 'var(--status-err-bg)',
            borderColor: 'var(--status-err-border)',
            color: 'var(--status-err-text)',
          }}
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{actionError || benchState?.error}</span>
        </div>
      )}

      {/* Main 2-Column Split: Configuration (left) + Real-Time Telemetry (right) */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
        {/* Left: Benchmark Controls */}
        <section className="lg:col-span-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-5">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-3">
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                Benchmark Configuration
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                Select target GGUF model, workload, and sampling depth
              </p>
            </div>
          </div>

          <div className="space-y-4">
            {/* Target Model */}
            <div className="space-y-1.5">
              <label
                htmlFor="benchmark-model-select"
                className="block text-xs font-medium text-[var(--text-secondary)]"
              >
                Target Model
              </label>
              <select
                id="benchmark-model-select"
                value={selectedModelId}
                disabled={isActive || selectableModels.length === 0}
                onChange={(e) => setSelectedModelOverride(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
              >
                {selectableModels.length === 0 ? (
                  <option value="">No local models configured</option>
                ) : (
                  selectableModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} — {m.detail}
                    </option>
                  ))
                )}
              </select>
            </div>

            {/* Prompt Workload Preset */}
            <div className="space-y-2">
              <span className="block text-xs font-medium text-[var(--text-secondary)]">
                Prompt Workload
              </span>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-2">
                {PROMPT_PRESET_OPTIONS.map((preset) => {
                  const active = promptPreset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={isActive}
                      onClick={() => setPromptPreset(preset.id)}
                      className={`rounded-lg border px-2.5 py-2 text-left text-xs font-medium transition-colors whitespace-nowrap truncate ${
                        active
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
              {activePresetMeta && (
                <p className="text-[11px] text-[var(--text-muted)]">{activePresetMeta.hint}</p>
              )}
            </div>

            {promptPreset === 'custom' && (
              <div className="space-y-1.5">
                <label
                  htmlFor="benchmark-custom-prompt"
                  className="block text-xs font-medium text-[var(--text-secondary)]"
                >
                  Custom Prompt
                </label>
                <textarea
                  id="benchmark-custom-prompt"
                  rows={4}
                  disabled={isActive}
                  value={customPrompt}
                  onChange={(e) => setCustomPrompt(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
            )}

            {/* Numeric Parameters */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label
                  htmlFor="bench-max-tokens"
                  className="flex items-center justify-between text-xs text-[var(--text-secondary)]"
                >
                  <span>Max Tokens</span>
                  <span className="font-mono tabular-nums text-[var(--text-primary)]">
                    {maxTokens}
                  </span>
                </label>
                <input
                  id="bench-max-tokens"
                  type="range"
                  min={32}
                  max={1024}
                  step={32}
                  disabled={isActive}
                  value={maxTokens}
                  onChange={(e) => setMaxTokens(Number(e.target.value))}
                  className="w-full accent-[var(--accent)]"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="bench-iterations"
                  className="flex items-center justify-between text-xs text-[var(--text-secondary)]"
                >
                  <span>Iterations</span>
                  <span className="font-mono tabular-nums text-[var(--text-primary)]">
                    {iterations}
                  </span>
                </label>
                <input
                  id="bench-iterations"
                  type="range"
                  min={1}
                  max={10}
                  step={1}
                  disabled={isActive}
                  value={iterations}
                  onChange={(e) => setIterations(Number(e.target.value))}
                  className="w-full accent-[var(--accent)]"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="bench-warmup"
                  className="flex items-center justify-between text-xs text-[var(--text-secondary)]"
                >
                  <span>Warmup Runs</span>
                  <span className="font-mono tabular-nums text-[var(--text-primary)]">
                    {warmupRuns}
                  </span>
                </label>
                <input
                  id="bench-warmup"
                  type="range"
                  min={0}
                  max={3}
                  step={1}
                  disabled={isActive}
                  value={warmupRuns}
                  onChange={(e) => setWarmupRuns(Number(e.target.value))}
                  className="w-full accent-[var(--accent)]"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="bench-temp"
                  className="flex items-center justify-between text-xs text-[var(--text-secondary)]"
                >
                  <span>Temperature</span>
                  <span className="font-mono tabular-nums text-[var(--text-primary)]">
                    {temperature.toFixed(2)}
                  </span>
                </label>
                <input
                  id="bench-temp"
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.05}
                  disabled={isActive}
                  value={temperature}
                  onChange={(e) => setTemperature(Number(e.target.value))}
                  className="w-full accent-[var(--accent)]"
                />
              </div>
            </div>

            {/* Prompt Cache Toggle */}
            <label className="flex cursor-pointer items-start justify-between gap-3 border-t border-[var(--border-subtle)] pt-3.5 text-xs">
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  Reuse KV Prompt Cache
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  Keep disabled to force full prompt prefill and measure true cold TTFT each run.
                </div>
              </div>
              <input
                type="checkbox"
                checked={cachePrompt}
                disabled={isActive}
                onChange={(e) => setCachePrompt(e.target.checked)}
                className="mt-1 h-4 w-4 accent-[var(--accent)]"
              />
            </label>

            {/* Primary Start / Stop CTA */}
            <div className="flex items-center gap-2 pt-1">
              {!isActive ? (
                <button
                  type="button"
                  disabled={starting || !selectedModelId}
                  onClick={() => void handleStart()}
                  className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-lg bg-[var(--accent)] px-4 text-xs font-semibold text-white transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50 whitespace-nowrap"
                >
                  <Play className="h-3.5 w-3.5" />
                  {starting ? 'Starting Benchmark...' : 'Run Benchmark'}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={stopping}
                  onClick={() => void handleStop()}
                  className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-lg border px-4 text-xs font-semibold transition-colors whitespace-nowrap"
                  style={{
                    backgroundColor: 'var(--status-err-bg)',
                    borderColor: 'var(--status-err-border)',
                    color: 'var(--status-err-text)',
                  }}
                >
                  <Square className="h-3.5 w-3.5" />
                  {stopping ? 'Stopping...' : 'Stop Benchmark'}
                </button>
              )}
            </div>
          </div>
        </section>

        {/* Right: Live Waveform, Output Stream & Per-Iteration Table */}
        <section className="lg:col-span-8 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-6">
          {/* Live Waveform */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                Real-Time Token Throughput
              </h2>
              <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                Status: {status}
              </span>
            </div>
            <ThroughputChart samples={samples} />
          </div>

          {/* Live Token Output Stream */}
          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[var(--text-primary)]">
                Live Generation Stream
              </span>
              <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                {liveTokensGenerated} tokens · {formatMs(liveElapsedMs)}
              </span>
            </div>
            <div
              ref={outputRef}
              className="h-28 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 font-mono text-xs leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap"
            >
              {liveOutputText ? (
                liveOutputText
              ) : (
                <span className="text-[var(--text-muted)]">
                  Generated tokens stream here while llama-server decodes each benchmark pass.
                </span>
              )}
            </div>
          </div>

          {/* Per-Iteration Metrics Table */}
          <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                Iteration Breakdown
              </h3>
              <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                {completedRuns.length} / {benchState?.totalIterations ?? iterations} completed
              </span>
            </div>

            {completedRuns.length === 0 ? (
              <p className="py-4 text-center text-xs text-[var(--text-muted)]">
                Completed iteration timings will appear here as each pass finishes.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
                      <th className="py-2 pr-3 font-medium">Pass</th>
                      <th className="py-2 px-3 text-right font-medium">TTFT</th>
                      <th className="py-2 px-3 text-right font-medium">Decode</th>
                      <th className="py-2 px-3 text-right font-medium">Prefill</th>
                      <th className="py-2 px-3 text-right font-medium">Mean ITL</th>
                      <th className="py-2 px-3 text-right font-medium">p95 ITL</th>
                      <th className="py-2 px-3 text-right font-medium">Tokens</th>
                      <th className="py-2 pl-3 text-right font-medium">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)] font-mono tabular-nums">
                    {completedRuns.map((run) => (
                      <tr key={run.iteration} className="hover:bg-[var(--bg-hover)]/40">
                        <td className="py-2 pr-3 text-[var(--text-primary)]">#{run.iteration}</td>
                        <td className="py-2 px-3 text-right text-[var(--text-primary)]">
                          {formatMs(run.ttftMs)}
                        </td>
                        <td
                          className="py-2 px-3 text-right font-semibold"
                          style={{ color: 'var(--status-local-text)' }}
                        >
                          {formatRate(run.genTokPerSec)}
                        </td>
                        <td className="py-2 px-3 text-right text-[var(--text-secondary)]">
                          {formatRate(run.promptTokPerSec)}
                        </td>
                        <td className="py-2 px-3 text-right text-[var(--text-secondary)]">
                          {run.meanItlMs.toFixed(1)} ms
                        </td>
                        <td className="py-2 px-3 text-right text-[var(--text-secondary)]">
                          {run.p95ItlMs.toFixed(1)} ms
                        </td>
                        <td className="py-2 px-3 text-right text-[var(--text-secondary)]">
                          {run.completionTokens}
                        </td>
                        <td className="py-2 pl-3 text-right text-[var(--text-muted)]">
                          {formatMs(run.totalMs)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  {summary && (
                    <tfoot>
                      <tr className="border-t border-[var(--border-strong)] bg-[var(--bg-subtle)] font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                        <td className="py-2.5 pr-3">Average</td>
                        <td className="py-2.5 px-3 text-right">{formatMs(summary.avgTtftMs)}</td>
                        <td
                          className="py-2.5 px-3 text-right"
                          style={{ color: 'var(--accent)' }}
                        >
                          {formatRate(summary.avgGenTokPerSec)}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          {formatRate(summary.avgPromptTokPerSec)}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          {summary.meanItlMs.toFixed(1)} ms
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          {summary.p95ItlMs.toFixed(1)} ms
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          {summary.totalCompletionTokens}
                        </td>
                        <td className="py-2.5 pl-3 text-right text-[var(--text-muted)]">—</td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Saved Benchmark Comparison History */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              Saved Benchmark Comparison
            </h2>
            <p className="text-xs text-[var(--text-muted)]">
              Persisted in ~/.omnirun/benchmarks/history.json to compare models, quantizations, and context loads side by side.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                type="text"
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
                placeholder="Filter by model or preset..."
                className="h-8 w-52 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] pl-8 pr-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            {history.length > 0 && (
              <button
                type="button"
                onClick={() => void handleDeleteHistory()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] whitespace-nowrap shrink-0"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear History
              </button>
            )}
          </div>
        </div>

        {filteredHistory.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-8 text-center">
            <p className="text-xs font-medium text-[var(--text-secondary)]">
              {history.length === 0
                ? 'No saved benchmark runs yet'
                : `No runs match "${historySearch}"`}
            </p>
            <p className="mt-1 text-[11px] text-[var(--text-muted)]">
              {history.length === 0
                ? 'Run a benchmark above to record TTFT and tokens/sec across your local models.'
                : 'Clear the filter input to view all saved benchmark runs.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
                  <th className="py-2 pr-3 font-medium">Model &amp; Workload</th>
                  <th className="py-2 px-3 font-medium">Relative Speed</th>
                  <th className="py-2 px-3 text-right font-medium">Decode Avg</th>
                  <th className="py-2 px-3 text-right font-medium">TTFT Avg</th>
                  <th className="py-2 px-3 text-right font-medium">Prefill</th>
                  <th className="py-2 px-3 text-right font-medium">p95 ITL</th>
                  <th className="py-2 px-3 font-medium">Hardware</th>
                  <th className="py-2 pl-3 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {filteredHistory.map((entry: BenchmarkHistoryEntry) => {
                  const pct = Math.min(
                    100,
                    Math.max(4, (entry.summary.avgGenTokPerSec / maxHistoryTps) * 100)
                  );
                  return (
                    <tr key={entry.id} className="hover:bg-[var(--bg-hover)]/40">
                      <td className="py-2.5 pr-3">
                        <div className="font-mono font-semibold text-[var(--text-primary)]">
                          {entry.modelId}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          {entry.promptPreset} · {entry.iterations}×{entry.maxTokens} tok ·{' '}
                          {entry.cachePrompt ? 'cached KV' : 'cold prefill'} ·{' '}
                          {entry.mode === 'local-llama' ? 'llama-server' : 'sim'}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 min-w-[140px]">
                        <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                          <div
                            className="h-full rounded-full bg-[var(--accent)]"
                            style={{ width: `${pct.toFixed(1)}%` }}
                          />
                        </div>
                      </td>
                      <td
                        className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums"
                        style={{ color: 'var(--status-local-text)' }}
                      >
                        {entry.summary.avgGenTokPerSec.toFixed(1)} tok/s
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[var(--text-primary)]">
                        {formatMs(entry.summary.avgTtftMs)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                        {entry.summary.avgPromptTokPerSec > 0
                          ? `${entry.summary.avgPromptTokPerSec.toFixed(0)} tok/s`
                          : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                        {entry.summary.p95ItlMs.toFixed(1)} ms
                      </td>
                      <td className="py-2.5 px-3 text-[11px] text-[var(--text-muted)]">
                        <div>{entry.hardwareLabel}</div>
                        <div className="font-mono tabular-nums">
                          {new Date(entry.timestamp).toLocaleTimeString()}
                        </div>
                      </td>
                      <td className="py-2.5 pl-3 text-right">
                        <button
                          type="button"
                          onClick={() => void handleDeleteHistory(entry.id)}
                          aria-label={`Delete benchmark ${entry.modelId}`}
                          className="rounded-md p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
