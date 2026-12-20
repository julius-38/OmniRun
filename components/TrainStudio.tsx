'use client';

import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Database,
  Download,
  FileJson,
  FileSpreadsheet,
  FileText,
  FlaskConical,
  FolderOpen,
  FolderOutput,
  HardDrive,
  Layers,
  Loader2,
  Play,
  RotateCcw,
  Sliders,
  Sparkles,
  Square,
  Terminal,
  Upload,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { authFetch, subscribeAuthSse } from '@/lib/authClient';
import type {
  HardwareProfile,
  HardwareTelemetry,
  RuntimeMode,
  TrainDatasetInfo,
  TrainLogEntry,
  TrainMetricPoint,
  TrainStatusPayload,
} from '@/lib/types';

interface TrainStudioProps {
  runtimeMode: RuntimeMode;
  hardware: HardwareTelemetry | null;
  hardwareProfile?: HardwareProfile | null;
  onModelTrained?: () => void;
}

function isLargeParamModel(modelId: string): boolean {
  return /\b(1[0-9]|[2-9]\d+)b\b/i.test(modelId);
}

function csvCell(val: string | number): string {
  const s = String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function triggerFileDownload(filename: string, mimeType: string, content: string): void {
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

const BASE_MODEL_PRESETS: Array<{ repo: string; label: string; tier: string }> = [
  // --- Small / any PC (CPU or ~6GB GPU) ---
  { repo: 'HuggingFaceTB/SmolLM2-360M-Instruct', label: 'SmolLM2-360M', tier: 'any PC' },
  { repo: 'HuggingFaceTB/SmolLM2-1.7B-Instruct', label: 'SmolLM2-1.7B', tier: 'any PC' },
  { repo: 'Qwen/Qwen2.5-0.5B-Instruct', label: 'Qwen2.5-0.5B', tier: 'any PC' },
  { repo: 'meta-llama/Llama-3.2-1B-Instruct', label: 'Llama-3.2-1B', tier: 'any PC' },
  // --- ~8GB GPU ---
  { repo: 'Qwen/Qwen2.5-1.5B-Instruct', label: 'Qwen2.5-1.5B', tier: '~8GB GPU' },
  { repo: 'Qwen/Qwen2.5-3B-Instruct', label: 'Qwen2.5-3B', tier: '~8GB GPU' },
  { repo: 'meta-llama/Llama-3.2-3B-Instruct', label: 'Llama-3.2-3B', tier: '~8GB GPU' },
  // --- ~12GB GPU ---
  { repo: 'Qwen/Qwen2.5-Coder-7B-Instruct', label: 'Qwen2.5-Coder-7B', tier: '~12GB GPU' },
  { repo: 'mistralai/Mistral-7B-Instruct-v0.3', label: 'Mistral-7B', tier: '~12GB GPU' },
  // --- ~16-24GB GPU ---
  { repo: 'Qwen/Qwen2.5-7B-Instruct', label: 'Qwen2.5-7B', tier: '~16GB GPU' },
  { repo: 'Qwen/Qwen2.5-14B-Instruct', label: 'Qwen2.5-14B', tier: '~24GB GPU' },
  // --- 24GB+ / heavy CPU-offload ---
  { repo: 'Qwen/Qwen2.5-32B-Instruct', label: 'Qwen2.5-32B', tier: '24GB+ GPU' },
  { repo: 'google/gemma-2-27b-it', label: 'Gemma-2-27B', tier: '24GB+ GPU' },
];

const SAMPLE_JSONL_CONTENT = [
  JSON.stringify({
    messages: [
      { role: 'system', content: 'You are a concise systems engineering assistant.' },
      { role: 'user', content: 'Explain why 4-bit NF4 quantization preserves model accuracy.' },
      {
        role: 'assistant',
        content:
          'NF4 (NormalFloat4) aligns quantization bins to the normal distribution of pretrained weights and uses double quantization on scale constants, keeping perplexity nearly intact at ~0.5 bytes/param.',
      },
    ],
  }),
  JSON.stringify({
    messages: [
      { role: 'user', content: 'What does Liger Kernel optimize during LLM fine-tuning?' },
      {
        role: 'assistant',
        content:
          'Liger Kernel replaces PyTorch RMSNorm, RoPE, SwiGLU, and CrossEntropy ops with fused Triton kernels, cutting activation memory by avoiding full-vocab logit materialization.',
      },
    ],
  }),
  JSON.stringify({
    messages: [
      { role: 'user', content: 'When should CPU activation offloading be enabled?' },
      {
        role: 'assistant',
        content:
          'Enable CPU activation offloading on GPUs with 12 GB VRAM or less to move saved autograd tensors into pinned host RAM during the backward pass.',
      },
    ],
  }),
  JSON.stringify({
    messages: [
      { role: 'user', content: 'Which linear projections are typically targeted by LoRA?' },
      {
        role: 'assistant',
        content:
          'Targeting all attention and MLP projections (q_proj, k_proj, v_proj, o_proj, gate_proj, up_proj, down_proj) yields stronger domain adaptation than attention-only adapters.',
      },
    ],
  }),
].join('\n');

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function LossCurveChart({ metrics }: { metrics: TrainMetricPoint[] }) {
  const width = 640;
  const height = 220;
  const padLeft = 46;
  const padRight = 18;
  const padTop = 18;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  if (metrics.length === 0) {
    return (
      <div className="flex h-[220px] flex-col items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-center px-4">
        <Activity className="h-5 w-5 text-[var(--text-muted)] mb-2" />
        <p className="text-xs font-medium text-[var(--text-secondary)]">
          Loss curve will stream here in real time
        </p>
        <p className="text-[11px] text-[var(--text-muted)] mt-1">
          Upload a .jsonl dataset and start a job to observe step loss and VRAM metrics.
        </p>
      </div>
    );
  }

  const losses = metrics.map((m) => m.loss);
  const rawMin = Math.min(...losses);
  const rawMax = Math.max(...losses);
  const span = Math.max(0.15, rawMax - rawMin);
  const minLoss = Math.max(0, rawMin - span * 0.12);
  const maxLoss = rawMax + span * 0.12;
  const totalSteps = Math.max(
    metrics[metrics.length - 1]?.totalSteps ?? 1,
    metrics[metrics.length - 1]?.step ?? 1,
    2
  );

  const coords = metrics.map((m) => {
    const xRatio = metrics.length === 1 ? 0.5 : (m.step - 1) / Math.max(1, totalSteps - 1);
    const yRatio = (m.loss - minLoss) / Math.max(1e-6, maxLoss - minLoss);
    const x = padLeft + Math.min(1, Math.max(0, xRatio)) * plotW;
    const y = padTop + (1 - Math.min(1, Math.max(0, yRatio))) * plotH;
    return { x, y, point: m };
  });

  const linePoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaPoints =
    coords.length >= 2
      ? `${coords[0].x.toFixed(1)},${(padTop + plotH).toFixed(1)} ${linePoints} ${coords[
          coords.length - 1
        ].x.toFixed(1)},${(padTop + plotH).toFixed(1)}`
      : '';

  const yTicks = [maxLoss, (maxLoss + minLoss) / 2, minLoss];
  const latest = coords[coords.length - 1];

  return (
    <div className="w-full overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-[210px] select-none"
        role="img"
        aria-label="Training loss curve chart"
      >
        <defs>
          <linearGradient id="omnirun-loss-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.28" />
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
                {tickVal.toFixed(2)}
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

        <text x={padLeft} y={height - 8} fontSize="10" fill="var(--text-muted)">
          Step 1
        </text>
        <text
          x={width - padRight}
          y={height - 8}
          textAnchor="end"
          fontSize="10"
          fill="var(--text-muted)"
          style={{ fontVariantNumeric: 'tabular-nums' }}
        >
          Step {totalSteps}
        </text>

        {areaPoints && <polygon points={areaPoints} fill="url(#omnirun-loss-fill)" />}

        {coords.length >= 2 && (
          <polyline
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2.25"
            strokeLinejoin="round"
            strokeLinecap="round"
            points={linePoints}
          />
        )}

        {latest && (
          <g>
            <circle cx={latest.x} cy={latest.y} r="6" fill="var(--accent)" opacity="0.22" />
            <circle cx={latest.x} cy={latest.y} r="3.5" fill="var(--accent)" />
          </g>
        )}
      </svg>
    </div>
  );
}

export function TrainStudio({
  runtimeMode,
  hardware,
  hardwareProfile,
  onModelTrained,
}: TrainStudioProps) {
  const [trainState, setTrainState] = useState<TrainStatusPayload | null>(null);
  const [metrics, setMetrics] = useState<TrainMetricPoint[]>([]);
  const [logs, setLogs] = useState<TrainLogEntry[]>([]);
  const [dataset, setDataset] = useState<TrainDatasetInfo | null>(null);

  const [jobName, setJobName] = useState('qwen25-3b-custom-lora');
  const [baseModel, setBaseModel] = useState('Qwen/Qwen2.5-3B-Instruct');
  const [loraR, setLoraR] = useState(16);
  const [learningRate, setLearningRate] = useState('0.0002');
  const [epochs, setEpochs] = useState(1);
  const [batchSizeOverride, setBatchSizeOverride] = useState<number | null>(null);
  const [maxSeqLengthOverride, setMaxSeqLengthOverride] = useState<number | null>(null);
  const [useLiger, setUseLiger] = useState(true);
  const [cpuOffloadOverride, setCpuOffloadOverride] = useState<boolean | null>(null);
  const [allowFullMergeOverride, setAllowFullMergeOverride] = useState<boolean | null>(null);
  const [convertToGguf, setConvertToGguf] = useState(true);

  const [trainMode, setTrainMode] = useState<'sft' | 'grpo'>('sft');
  const [localModels, setLocalModels] = useState<
    Array<{ id: string; path: string; paramsApprox: string | null }>
  >([]);
  const [dragActive, setDragActive] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importLoading, setImportLoading] = useState(false);
  const [importingPath, setImportingPath] = useState<string | null>(null);
  const [importQuery, setImportQuery] = useState('');
  const [importChecked, setImportChecked] = useState<Set<string>>(new Set());
  const [importFiles, setImportFiles] = useState<
    Array<{ path: string; name: string; folder: string; sizeBytes: number }>
  >([]);
  const [importRoot, setImportRoot] = useState('');
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const logContainerRef = useRef<HTMLDivElement>(null);
  const prevStatusRef = useRef<string>('idle');

  const gpuAvailable = hardwareProfile?.gpuAvailable ?? hardware?.gpu.available ?? false;
  const gpuVramMb = hardware?.gpu.memoryTotalMB ?? 0;
  const largeModelDetected = isLargeParamModel(baseModel);
  const recommendedBatchSize = hardwareProfile?.batch_size ?? 2;
  const recommendedMaxSeq = hardwareProfile?.max_seq_length ?? 2048;
  const recommendedCpuOffload =
    hardwareProfile?.tier === 'mid-vram' && largeModelDetected
      ? true
      : (hardwareProfile?.cpu_offload ?? (!gpuAvailable || gpuVramMb <= 12288));
  const recommendedAllowFullMerge = hardwareProfile?.allow_full_merge ?? false;

  const batchSize = batchSizeOverride ?? recommendedBatchSize;
  const maxSeqLength = maxSeqLengthOverride ?? recommendedMaxSeq;
  const cpuOffload = cpuOffloadOverride ?? recommendedCpuOffload;
  const allowFullMerge = allowFullMergeOverride ?? recommendedAllowFullMerge;

  const hasAutoTuneOverrides =
    batchSizeOverride !== null ||
    maxSeqLengthOverride !== null ||
    cpuOffloadOverride !== null ||
    allowFullMergeOverride !== null;

  const resetAutoTuneOverrides = () => {
    setBatchSizeOverride(null);
    setMaxSeqLengthOverride(null);
    setCpuOffloadOverride(null);
    setAllowFullMergeOverride(null);
  };

  const cpuOffloadReason =
    hardwareProfile?.tier === 'mid-vram' && largeModelDetected
      ? `Auto-enabled (>9B model on ${hardwareProfile.vramGB} GB VRAM)`
      : !gpuAvailable
        ? 'Auto-enabled (<= 8 GB / CPU profile)'
        : hardwareProfile?.tier === 'low-vram'
          ? `Auto-enabled (${hardwareProfile.vramGB} GB VRAM <= 8 GB)`
          : `Optional (${hardwareProfile?.vramGB ?? (gpuVramMb / 1024).toFixed(1)} GB VRAM)`;

  const onModelTrainedRef = useRef(onModelTrained);
  useEffect(() => {
    onModelTrainedRef.current = onModelTrained;
  }, [onModelTrained]);

  // local scratch-trained models (from the Build tab) as base-model options
  useEffect(() => {
    void (async () => {
      try {
        const res = await authFetch('/api/train/local-models', { cache: 'no-store' });
        const data = (await res.json()) as {
          models?: Array<{ id: string; path: string; paramsApprox: string | null }>;
        };
        if (res.ok) setLocalModels(data.models ?? []);
      } catch {
        // ignore
      }
    })();
  }, []);

  const applySnapshot = useCallback((payload: TrainStatusPayload) => {
    const previous = prevStatusRef.current;
    prevStatusRef.current = payload.status;
    setTrainState(payload);
    setMetrics(payload.metrics);
    setLogs(payload.logs);
    if (payload.dataset) {
      setDataset(payload.dataset);
    }
    if (previous === 'running' && payload.status === 'completed') {
      onModelTrainedRef.current?.();
    }
  }, []);

  // Hydrate initial training status + live SSE stream
  useEffect(() => {
    let active = true;

    const hydrate = async () => {
      try {
        const res = await authFetch('/api/train/status', { cache: 'no-store' });
        if (!res.ok || !active) return;
        const payload = (await res.json()) as TrainStatusPayload;
        if (active) {
          applySnapshot(payload);
        }
      } catch {
        // ignore transient startup poll error
      }
    };
    void hydrate();

    const unsubscribe = subscribeAuthSse('/api/train/stream', {
      onEvent: (eventName, rawData) => {
        if (!active) return;
        try {
          if (eventName === 'snapshot' || eventName === 'status') {
            applySnapshot(JSON.parse(rawData) as TrainStatusPayload);
          } else if (eventName === 'metric') {
            const point = JSON.parse(rawData) as TrainMetricPoint;
            setMetrics((prev) => {
              const exists = prev.some(
                (p) => p.step === point.step && p.timestamp === point.timestamp
              );
              return exists ? prev : [...prev, point];
            });
          } else if (eventName === 'log') {
            const entry = JSON.parse(rawData) as TrainLogEntry;
            setLogs((prev) => {
              if (prev.some((l) => l.id === entry.id)) return prev;
              return [...prev.slice(-299), entry];
            });
          }
        } catch {
          // ignore parse error
        }
      },
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [applySnapshot]);

  useEffect(() => {
    const el = logContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logs]);

  const uploadJsonlFile = async (file: File) => {
    setActionError(null);
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('file', file, file.name);
      const res = await authFetch('/api/train/upload', {
        method: 'POST',
        body: formData,
      });
      const data = (await res.json()) as { dataset?: TrainDatasetInfo; error?: string };
      if (!res.ok || !data.dataset) {
        throw new Error(data.error || 'Failed to upload .jsonl dataset.');
      }
      setDataset(data.dataset);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Dataset upload failed.');
    } finally {
      setUploading(false);
    }
  };

  const handleOpenImporter = async () => {
    setActionError(null);
    if (importOpen) {
      setImportOpen(false);
      return;
    }
    setImportLoading(true);
    try {
      const res = await authFetch('/api/train/datasets/import/list', { cache: 'no-store' });
      const data = (await res.json()) as {
        root?: string;
        files?: typeof importFiles;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Failed to list local datasets.');
      setImportFiles(data.files ?? []);
      setImportRoot(data.root ?? '');
      setImportQuery('');
      setImportOpen(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to list local datasets.');
    } finally {
      setImportLoading(false);
    }
  };

  const handleImportPick = async (paths: string[]) => {
    setActionError(null);
    setImportingPath(paths[0] ?? null);
    try {
      const res = await authFetch('/api/train/datasets/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          paths.length === 1 ? { path: paths[0] } : { paths }
        ),
      });
      const data = (await res.json()) as { dataset?: TrainDatasetInfo; error?: string };
      if (!res.ok || !data.dataset) {
        throw new Error(data.error || 'Failed to import dataset.');
      }
      setDataset(data.dataset);
      setImportOpen(false);
      setImportChecked(new Set());
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to import dataset.');
    } finally {
      setImportingPath(null);
    }
  };

  const handleLoadSampleDataset = async () => {
    setActionError(null);
    setUploading(true);
    try {
      const res = await authFetch('/api/train/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: 'omnirun-sample-sft.jsonl',
          content: SAMPLE_JSONL_CONTENT,
        }),
      });
      const data = (await res.json()) as { dataset?: TrainDatasetInfo; error?: string };
      if (!res.ok || !data.dataset) {
        throw new Error(data.error || 'Failed to load sample dataset.');
      }
      setDataset(data.dataset);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to load sample dataset.');
    } finally {
      setUploading(false);
    }
  };

  const handleStartTraining = async () => {
    setActionError(null);
    setStarting(true);
    try {
      const parsedLr = Number(learningRate);
      const res = await authFetch('/api/train/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobName: jobName.trim() || 'omnirun-lora',
          baseModel: baseModel.trim(),
          datasetId: dataset?.datasetId,
          mode: trainMode,
          steps: trainMode === 'grpo' ? 300 : undefined,
          loraR,
          loraAlpha: loraR * 2,
          learningRate: Number.isFinite(parsedLr) && parsedLr > 0 ? parsedLr : 2e-4,
          epochs,
          batchSize,
          maxSeqLength,
          useLiger,
          cpuOffload,
          allowFullMerge,
          convertToGguf,
        }),
      });
      const data = (await res.json()) as TrainStatusPayload & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to start training job.');
      }
      applySnapshot(data);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to start training.');
    } finally {
      setStarting(false);
    }
  };

  const handleStopTraining = async () => {
    setActionError(null);
    setStopping(true);
    try {
      const res = await authFetch('/api/train/stop', { method: 'POST' });
      const data = (await res.json()) as TrainStatusPayload & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to stop training job.');
      }
      applySnapshot(data);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to stop training.');
    } finally {
      setStopping(false);
    }
  };

  const copyCommand = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current));
      }, 1800);
    } catch {
      // ignore clipboard unavailable
    }
  };

  const handleExportCsv = () => {
    if (metrics.length === 0) return;
    const header = ['step', 'total_steps', 'loss', 'lr', 'vram_gb', 'timestamp'].join(',');
    const rows = metrics.map((m) =>
      [m.step, m.totalSteps, m.loss, m.lr, m.vramGb, csvCell(m.timestamp)].join(',')
    );
    const slug = (trainState?.currentJob?.jobName || jobName || 'omnirun-training')
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '-');
    triggerFileDownload(`${slug}-metrics.csv`, 'text/csv;charset=utf-8', `${header}\n${rows.join('\n')}\n`);
  };

  const handleExportJson = () => {
    if (metrics.length === 0) return;
    const losses = metrics.map((m) => m.loss);
    const report = {
      exportedAt: new Date().toISOString(),
      jobName: trainState?.currentJob?.jobName || jobName,
      baseModel: trainState?.currentJob?.baseModel || baseModel,
      status: trainState?.status ?? 'idle',
      mode: trainState?.mode ?? 'cloud-sandbox-sim',
      stage: trainState?.stage ?? 'Idle',
      startedAt: trainState?.startedAt ?? null,
      finishedAt: trainState?.finishedAt ?? null,
      hyperparameters: trainState?.currentJob ?? {
        jobName,
        baseModel,
        loraR,
        loraAlpha: loraR * 2,
        learningRate: Number(learningRate) || 2e-4,
        epochs,
        batchSize,
        maxSeqLength,
        useLiger,
        cpuOffload,
        allowFullMerge,
        convertToGguf,
      },
      hardwareProfile: hardwareProfile ?? null,
      summary: {
        stepsRecorded: metrics.length,
        latestStep: metrics[metrics.length - 1]?.step ?? 0,
        totalSteps: metrics[metrics.length - 1]?.totalSteps ?? 0,
        initialLoss: metrics[0]?.loss ?? null,
        finalLoss: metrics[metrics.length - 1]?.loss ?? null,
        minLoss: Math.min(...losses),
        peakVramGb: Math.max(...metrics.map((m) => m.vramGb)),
      },
      metrics,
    };
    const slug = (trainState?.currentJob?.jobName || jobName || 'omnirun-training')
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '-');
    triggerFileDownload(
      `${slug}-report.json`,
      'application/json;charset=utf-8',
      `${JSON.stringify(report, null, 2)}\n`
    );
  };

  const status = trainState?.status ?? 'idle';
  const isRunning = status === 'running';
  const latestMetric = metrics.length > 0 ? metrics[metrics.length - 1] : null;
  const progressPct = useMemo(() => {
    if (status === 'completed') return 100;
    if (!latestMetric || latestMetric.totalSteps <= 0) return 0;
    return Math.min(100, Math.round((latestMetric.step / latestMetric.totalSteps) * 100));
  }, [latestMetric, status]);

  const installCmd = 'pip install -r trainer/requirements.txt';
  const runLocalCmd =
    trainState?.cliCommand ??
    `python3 trainer/train.py --config ~/.omnirun/train-jobs/<job_id>/job.json`;

  const statusBadgeStyle = (() => {
    if (status === 'running') {
      return {
        backgroundColor: 'var(--accent-soft)',
        borderColor: 'var(--accent-border)',
        color: 'var(--accent)',
      };
    }
    if (status === 'completed') {
      return {
        backgroundColor: 'var(--status-local-bg)',
        borderColor: 'var(--status-local-border)',
        color: 'var(--status-local-text)',
      };
    }
    if (status === 'error') {
      return {
        backgroundColor: 'var(--status-err-bg)',
        borderColor: 'var(--status-err-border)',
        color: 'var(--status-err-text)',
      };
    }
    if (status === 'stopped') {
      return {
        backgroundColor: 'var(--status-warn-bg)',
        borderColor: 'var(--status-warn-border)',
        color: 'var(--status-warn-text)',
      };
    }
    return {
      backgroundColor: 'var(--bg-subtle)',
      borderColor: 'var(--border-subtle)',
      color: 'var(--text-secondary)',
    };
  })();

  return (
    <div className="space-y-6">
      {/* Top Studio Header Card */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-5">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--accent)]">
                <FlaskConical className="h-4 w-4" />
              </div>
              <h1 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
                Independent Training Studio
              </h1>
              <span
                className="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium capitalize whitespace-nowrap"
                style={statusBadgeStyle}
              >
                {status}
              </span>
            </div>
            <p className="text-xs text-[var(--text-muted)]">
              Liger Kernel · TRL SFTTrainer · PEFT LoRA · bitsandbytes 4-bit NF4 · Zero Unsloth
              dependency
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-xs text-[var(--text-muted)] whitespace-nowrap">
              {trainState?.mode === 'local-python' || (runtimeMode === 'local' && gpuAvailable)
                ? 'Local CUDA Worker'
                : 'Sandbox Preview + Local Export'}
            </span>

            {isRunning ? (
              <button
                type="button"
                onClick={handleStopTraining}
                disabled={stopping}
                className="inline-flex h-9 items-center gap-2 rounded-lg border px-4 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                style={{
                  backgroundColor: 'var(--status-err-bg)',
                  borderColor: 'var(--status-err-border)',
                  color: 'var(--status-err-text)',
                }}
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                {stopping ? 'Stopping...' : 'Stop Training'}
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStartTraining}
                disabled={starting || !dataset}
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-[var(--accent)] px-4 text-xs font-semibold text-white transition-opacity hover:opacity-90 whitespace-nowrap shrink-0 disabled:opacity-45"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                {starting ? 'Starting...' : 'Start Fine-Tuning'}
              </button>
            )}
          </div>
        </div>

        {(actionError || trainState?.error) && (
          <div
            className="mt-4 flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs"
            style={{
              backgroundColor: 'var(--status-err-bg)',
              borderColor: 'var(--status-err-border)',
              color: 'var(--status-err-text)',
            }}
          >
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{actionError || trainState?.error}</span>
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
        {/* Left Column: Dataset Uploader + Hyperparameter Form */}
        <div className="lg:col-span-5 space-y-6">
          {/* 1. Dataset Uploader */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Database className="h-4 w-4 text-[var(--accent)]" />
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Training Dataset (.jsonl)
                </h2>
              </div>
              <button
                type="button"
                onClick={handleLoadSampleDataset}
                disabled={uploading || isRunning}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors whitespace-nowrap disabled:opacity-50"
              >
                <Sparkles className="h-3 w-3 text-[var(--accent)]" />
                Load Sample (.jsonl)
              </button>
              <button
                type="button"
                onClick={() => void handleOpenImporter()}
                disabled={importLoading || isRunning}
                title="Pick a dataset from your eyght-sandbox folder"
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors whitespace-nowrap disabled:opacity-50"
              >
                <FolderOpen className="h-3 w-3 text-[var(--accent)]" />
                {importLoading ? 'Scanning...' : 'Pick from eyght-sandbox'}
              </button>
            </div>

            {importOpen && (
              <div className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-subtle)] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[10px] text-[var(--text-muted)] truncate">
                    {importRoot} · {importFiles.length} datasets
                    {importChecked.size > 0 && ` · ${importChecked.size} selected`}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {importChecked.size > 1 && (
                      <button
                        type="button"
                        onClick={() => void handleImportPick(Array.from(importChecked))}
                        disabled={Boolean(importingPath)}
                        className="inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[11px] font-semibold text-white disabled:opacity-50"
                        style={{ backgroundColor: 'var(--accent)' }}
                      >
                        Import {importChecked.size} combined
                      </button>
                    )}
                    <input
                      type="text"
                      value={importQuery}
                      onChange={(e) => setImportQuery(e.target.value)}
                      placeholder="filter..."
                      className="w-40 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                </div>
                <div className="max-h-56 divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
                  {importFiles.length === 0 ? (
                    <div className="p-3 text-xs text-[var(--text-muted)]">
                      No .jsonl / .json / .csv datasets found in {importRoot}
                    </div>
                  ) : (
                    importFiles
                      .filter(
                        (f) =>
                          !importQuery.trim() ||
                          `${f.name} ${f.folder}`
                            .toLowerCase()
                            .includes(importQuery.toLowerCase())
                      )
                      .map((f) => {
                        const isPicking = importingPath === f.path;
                        return (
                          <div
                            key={f.path}
                            className={`flex items-center gap-2 px-3 py-1.5 transition-colors ${
                              dataset?.path === f.path
                                ? 'bg-[var(--accent-soft)]'
                                : 'hover:bg-[var(--bg-hover)]/60'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={importChecked.has(f.path)}
                              disabled={Boolean(importingPath)}
                              onChange={(e) => {
                                setImportChecked((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(f.path);
                                  else next.delete(f.path);
                                  return next;
                                });
                              }}
                              className="shrink-0 accent-[var(--accent)]"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                void handleImportPick(
                                  importChecked.has(f.path)
                                    ? Array.from(importChecked)
                                    : [f.path]
                                )
                              }
                              disabled={Boolean(importingPath)}
                              className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left disabled:opacity-50"
                            >
                            <span className="flex min-w-0 items-center gap-2">
                              <FileText className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                              <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                                {f.name}
                              </span>
                              <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                {f.folder}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-2">
                              {isPicking && <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />}
                              <span className="font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                                {(f.sizeBytes / 1024 / 1024).toFixed(1)} MB
                              </span>
                            </span>
                            </button>
                          </div>
                        );
                      })
                  )}
                </div>
                <p className="text-[10px] text-[var(--text-muted)]">
                  Click a checkbox on several datasets + &quot;Import N combined&quot; to merge them into one training set. Click a name to use just that one (no
                  copy, no size limit).
                </p>
              </div>
            )}

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) {
                  void uploadJsonlFile(dropped);
                }
              }}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              className={`cursor-pointer rounded-xl border border-dashed p-5 text-center transition-colors ${
                dragActive
                  ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-subtle)] hover:border-[var(--accent-border)]'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".jsonl,.json,text/plain"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    void uploadJsonlFile(file);
                  }
                  e.target.value = '';
                }}
              />
              <Upload className="mx-auto h-5 w-5 text-[var(--accent)] mb-2" />
              <p className="text-xs font-medium text-[var(--text-primary)]">
                {uploading ? 'Validating & storing dataset...' : 'Drop a .jsonl file here or click to browse'}
              </p>
              <p className="text-[11px] text-[var(--text-muted)] mt-1">
                Format: {'{"messages": [{"role": "user", "content": "..."}]}'}
              </p>
            </div>

            {dataset && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <FileText className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />
                    <span className="font-medium text-[var(--text-primary)] truncate">
                      {dataset.filename}
                    </span>
                  </div>
                  <span className="text-[11px] text-[var(--text-muted)] tabular-nums whitespace-nowrap">
                    {dataset.rowCount} rows · {formatBytes(dataset.sizeBytes)}
                  </span>
                </div>

                <div className="space-y-2">
                  <div className="text-[11px] font-medium text-[var(--text-muted)]">
                    Dataset Preview (First {dataset.previewRows.length} rows)
                  </div>
                  <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                    {dataset.previewRows.map((row) => (
                      <div
                        key={row.index}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 space-y-1.5"
                      >
                        <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] tabular-nums">
                          <span>Row #{row.index}</span>
                          <span>{row.messageCount} messages</span>
                        </div>
                        {row.messages.map((msg, mIdx) => (
                          <div key={mIdx} className="text-[11px] leading-relaxed">
                            <span className="font-semibold text-[var(--accent)] uppercase mr-1.5">
                              {msg.role}:
                            </span>
                            <span className="text-[var(--text-secondary)] break-words">
                              {msg.content}
                            </span>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* 2. Hyperparameter Form */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sliders className="h-4 w-4 text-[var(--accent)]" />
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Hyperparameters &amp; Memory Kernels
                </h2>
              </div>

              {hasAutoTuneOverrides && (
                <button
                  type="button"
                  onClick={resetAutoTuneOverrides}
                  disabled={isRunning}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors disabled:opacity-50"
                >
                  <RotateCcw className="h-3 w-3" />
                  Reset Auto-Tune
                </button>
              )}
            </div>

            {hardwareProfile && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[11px]"
                style={{
                  backgroundColor: 'var(--status-local-bg)',
                  borderColor: 'var(--status-local-border)',
                  color: 'var(--status-local-text)',
                }}
              >
                <span className="font-semibold">
                  {hardwareProfile.badgeLabel}
                </span>
                <span className="font-mono tabular-nums opacity-90">
                  {hardwareProfile.freeDiskGB.toFixed(1)} GB free disk
                </span>
              </div>
            )}

            <div className="space-y-3.5">
              <div>
                <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                  Training Mode
                </label>
                <div className="flex gap-1.5">
                  {([
                    { id: 'sft', label: 'SFT (LoRA fine-tune)' },
                    { id: 'grpo', label: 'RL / GRPO (reward)' },
                  ] as const).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      disabled={isRunning}
                      onClick={() => setTrainMode(m.id)}
                      className={`flex-1 rounded-lg border px-3 py-2 text-[11px] font-semibold transition-colors disabled:opacity-50 ${
                        trainMode === m.id
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                {trainMode === 'grpo' && (
                  <p className="mt-1.5 text-[10px] text-[var(--text-muted)]">
                    RL reward: the model earns +1 when its generated answer matches the
                    dataset answer (math verifier), +0.1 for correct format.
                  </p>
                )}
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                  Base Model (Hugging Face Repo ID / ★ local scratch model)
                </label>
                <input
                  type="text"
                  value={baseModel}
                  onChange={(e) => setBaseModel(e.target.value)}
                  disabled={isRunning}
                  placeholder="Qwen/Qwen2.5-3B-Instruct"
                  className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {localModels.map((lm) => (
                    <button
                      key={lm.id}
                      type="button"
                      disabled={isRunning}
                      onClick={() => setBaseModel(lm.path)}
                      title={`Scratch-trained model: ${lm.path}`}
                      className="rounded-md border px-2 py-1 font-mono text-[10px] font-medium transition-colors whitespace-nowrap"
                      style={{
                        backgroundColor: 'var(--status-local-bg)',
                        borderColor: 'var(--status-local-border)',
                        color: 'var(--status-local-text)',
                      }}
                    >
                      ★ {lm.id}
                    </button>
                  ))}
                  {BASE_MODEL_PRESETS.map((preset) => (
                    <button
                      key={preset.repo}
                      type="button"
                      disabled={isRunning}
                      title={`${preset.repo} — ${preset.tier}`}
                      onClick={() => setBaseModel(preset.repo)}
                      className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                        baseModel === preset.repo
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {preset.label} <span className="opacity-50">· {preset.tier}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                  Output Job Name
                </label>
                <input
                  type="text"
                  value={jobName}
                  onChange={(e) => setJobName(e.target.value)}
                  disabled={isRunning}
                  placeholder="qwen25-3b-custom-lora"
                  className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                    LoRA Rank (r)
                  </label>
                  <select
                    value={loraR}
                    onChange={(e) => setLoraR(Number(e.target.value))}
                    disabled={isRunning}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] tabular-nums focus:border-[var(--accent)] focus:outline-none"
                  >
                    {[8, 16, 32, 64, 128].map((r) => (
                      <option key={r} value={r}>
                        r={r} (alpha={r * 2})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                    Learning Rate
                  </label>
                  <input
                    type="text"
                    value={learningRate}
                    onChange={(e) => setLearningRate(e.target.value)}
                    disabled={isRunning}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] tabular-nums focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                    Epochs
                  </label>
                  <input
                    type="number"
                    min={0.5}
                    max={50}
                    step={0.5}
                    value={epochs}
                    onChange={(e) => setEpochs(Math.max(0.5, Number(e.target.value) || 1))}
                    disabled={isRunning}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] tabular-nums focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                    Batch Size
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={64}
                    step={1}
                    value={batchSize}
                    onChange={(e) =>
                      setBatchSizeOverride(Math.max(1, Math.round(Number(e.target.value) || 1)))
                    }
                    disabled={isRunning}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] tabular-nums focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                  Max Sequence Length
                </label>
                <select
                  value={maxSeqLength}
                  onChange={(e) => setMaxSeqLengthOverride(Number(e.target.value))}
                  disabled={isRunning}
                  className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] tabular-nums focus:border-[var(--accent)] focus:outline-none"
                >
                  {[512, 1024, 2048, 4096, 8192].map((seq) => (
                    <option key={seq} value={seq}>
                      {seq.toLocaleString()} tokens
                    </option>
                  ))}
                </select>
              </div>

              {/* Optimization Toggles */}
              <div className="space-y-2.5 pt-1">
                <label className="flex items-start justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 cursor-pointer">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Zap className="h-3.5 w-3.5 text-[var(--accent)]" />
                      Liger Fused Kernels
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Fused Triton RMSNorm, RoPE, SwiGLU &amp; FusedLinearCrossEntropy
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={useLiger}
                    onChange={(e) => setUseLiger(e.target.checked)}
                    disabled={isRunning}
                    className="mt-1 h-4 w-4 accent-[var(--accent)]"
                  />
                </label>

                <label className="flex items-start justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 cursor-pointer">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
                      CPU Activation Offloading
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Wraps step in <code className="font-mono">save_on_cpu(pin_memory=True)</code> ·{' '}
                      {cpuOffloadReason}
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={cpuOffload}
                    onChange={(e) => setCpuOffloadOverride(e.target.checked)}
                    disabled={isRunning}
                    className="mt-1 h-4 w-4 accent-[var(--accent)]"
                  />
                </label>

                <label className="flex items-start justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 cursor-pointer">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                      Full CPU Merge &amp; GGUF Export
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      {allowFullMerge
                        ? 'Merges LoRA weights into base model (~/.omnirun/trained)'
                        : 'Skipped by default under 32 GB RAM to prevent host OOM; saves LoRA adapter'}
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={allowFullMerge}
                    onChange={(e) => setAllowFullMergeOverride(e.target.checked)}
                    disabled={isRunning}
                    className="mt-1 h-4 w-4 accent-[var(--accent)]"
                  />
                </label>

                {allowFullMerge && (
                  <label className="flex items-start justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 cursor-pointer">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                        <Download className="h-3.5 w-3.5 text-[var(--accent)]" />
                        Auto-Convert Merged Weights to GGUF
                      </div>
                      <p className="text-[11px] text-[var(--text-muted)]">
                        Runs convert_hf_to_gguf.py if present to produce a ready-to-run .gguf
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      checked={convertToGguf}
                      onChange={(e) => setConvertToGguf(e.target.checked)}
                      disabled={isRunning}
                      className="mt-1 h-4 w-4 accent-[var(--accent)]"
                    />
                  </label>
                )}
              </div>
            </div>
          </section>
        </div>

        {/* Right Column: Live Training Monitor + Loss Chart + Local Export Runner */}
        <div className="lg:col-span-7 space-y-6">
          {/* Live Telemetry & Loss Chart */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Live Training Monitor
                </h2>
                <p className="text-[11px] text-[var(--text-muted)]">
                  {trainState?.stage ?? 'Idle · Ready to configure dataset and start'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportCsv}
                  disabled={metrics.length === 0}
                  title="Download training metrics & loss curve history as CSV"
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40 transition-colors whitespace-nowrap"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5 text-[var(--accent)]" />
                  Export CSV
                </button>
                <button
                  type="button"
                  onClick={handleExportJson}
                  disabled={metrics.length === 0}
                  title="Download full training report & loss history as JSON"
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40 transition-colors whitespace-nowrap"
                >
                  <FileJson className="h-3.5 w-3.5 text-[var(--accent)]" />
                  Export JSON
                </button>
                <span className="ml-1 text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                  {progressPct}%
                </span>
              </div>
            </div>

            {/* Progress Bar */}
            <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
              <div
                className="h-full bg-[var(--accent)] transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>

            {/* 4 Metric Tiles */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">Step</div>
                <div className="mt-0.5 text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                  {latestMetric ? `${latestMetric.step} / ${latestMetric.totalSteps}` : '0 / 0'}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">Training Loss</div>
                <div className="mt-0.5 text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                  {latestMetric ? latestMetric.loss.toFixed(4) : '—'}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">Learning Rate</div>
                <div className="mt-0.5 text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                  {latestMetric ? latestMetric.lr.toExponential(2) : learningRate}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5">
                <div className="flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                  <HardDrive className="h-3 w-3" />
                  Peak VRAM
                </div>
                <div className="mt-0.5 text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                  {latestMetric ? `${latestMetric.vramGb.toFixed(2)} GB` : '—'}
                </div>
              </div>
            </div>

            <LossCurveChart metrics={metrics} />

            {/* Output Artifact Readout */}
            {(trainState?.outputDir || trainState?.ggufPath) && (
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5 space-y-1.5 text-xs">
                <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                  {status === 'completed' ? (
                    <CheckCircle2 className="h-4 w-4 text-[var(--status-local-text)]" />
                  ) : (
                    <FolderOutput className="h-4 w-4 text-[var(--accent)]" />
                  )}
                  <span>Output Artifact Paths</span>
                </div>
                {trainState.outputDir && (
                  <div className="text-[11px] text-[var(--text-secondary)] font-mono break-all">
                    Merged Model: {trainState.outputDir}
                  </div>
                )}
                {trainState.ggufPath && (
                  <div className="text-[11px] text-[var(--text-secondary)] font-mono break-all">
                    GGUF Export: {trainState.ggufPath}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Live Worker Logs */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-[var(--accent)]" />
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Trainer Worker Stream
                </h2>
              </div>
              <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                {logs.length} lines
              </span>
            </div>

            <div
              ref={logContainerRef}
              className="h-52 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono text-[11px] leading-relaxed space-y-1"
            >
              {logs.length === 0 ? (
                <div className="text-[var(--text-muted)]">
                  Waiting for worker stdout/stderr JSON progress stream...
                </div>
              ) : (
                logs.map((entry) => (
                  <div
                    key={entry.id}
                    className={
                      entry.stream === 'stderr'
                        ? 'text-[var(--status-err-text)] break-words'
                        : entry.stream === 'system'
                          ? 'text-[var(--accent)] break-words'
                          : 'text-[var(--text-secondary)] break-words'
                    }
                  >
                    {entry.line}
                  </div>
                ))
              )}
            </div>
          </section>

          {/* Running the Trainer Locally After Export */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3.5">
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                Running the Trainer Locally After Export
              </h2>
              <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                Install the standalone Python worker dependencies on your GPU workstation and pass
                the generated <code className="font-mono">job.json</code> directly to{' '}
                <code className="font-mono">trainer/train.py</code>.
              </p>
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] px-3 py-2">
                <code className="text-[11px] font-mono text-[var(--text-primary)] truncate">
                  {installCmd}
                </code>
                <button
                  type="button"
                  onClick={() => void copyCommand('install', installCmd)}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] shrink-0"
                >
                  {copiedId === 'install' ? (
                    <Check className="h-3 w-3 text-[var(--status-local-text)]" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {copiedId === 'install' ? 'Copied' : 'Copy'}
                </button>
              </div>

              <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] px-3 py-2">
                <code className="text-[11px] font-mono text-[var(--text-primary)] truncate">
                  {runLocalCmd}
                </code>
                <button
                  type="button"
                  onClick={() => void copyCommand('run', runLocalCmd)}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] shrink-0"
                >
                  {copiedId === 'run' ? (
                    <Check className="h-3 w-3 text-[var(--status-local-text)]" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {copiedId === 'run' ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
