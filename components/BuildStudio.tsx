'use client';

import {
  Activity,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  FileCode2,
  FileText,
  FolderOpen,
  GitMerge,
  Hammer,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Sliders,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { authFetch, subscribeAuthSse } from '@/lib/authClient';
import type {
  HardwareProfile,
  MergeMethod,
  MergeModelEntry,
  MergeStatusPayload,
  RuntimeMode,
  ScratchCorpusInfo,
  ScratchMetricPoint,
  ScratchPresetId,
  ScratchStatusPayload,
  TrainLogEntry,
} from '@/lib/types';

interface BuildStudioProps {
  runtimeMode: RuntimeMode;
  hardwareProfile?: HardwareProfile | null;
  onModelRegistered?: () => void;
}

type BuildSubTab = 'merge' | 'scratch';

const MERGE_METHODS: Array<{
  id: MergeMethod;
  label: string;
  description: string;
}> = [
  {
    id: 'slerp',
    label: 'SLERP',
    description:
      'Spherical linear interpolation smoothly blends two compatible models layer-by-layer.',
  },
  {
    id: 'ties',
    label: 'TIES',
    description:
      'Trims redundant task vectors and resolves sign conflicts across multiple models anchored to a base.',
  },
  {
    id: 'dare_ties',
    label: 'DARE-TIES',
    description:
      'Randomly drops and rescales delta weights before TIES consensus to minimize interference.',
  },
];

const SCRATCH_PRESETS: Array<{
  id: Exclude<ScratchPresetId, 'custom'>;
  label: string;
  approx: string;
  hiddenSize: number;
  numHiddenLayers: number;
  numAttentionHeads: number;
  vocabSize: number;
  contextLength: number;
}> = [
  {
    id: 'nano',
    label: 'Nano',
    approx: '~15M params',
    hiddenSize: 256,
    numHiddenLayers: 6,
    numAttentionHeads: 4,
    vocabSize: 8192,
    contextLength: 256,
  },
  {
    id: 'micro',
    label: 'Micro',
    approx: '~50M params',
    hiddenSize: 512,
    numHiddenLayers: 8,
    numAttentionHeads: 8,
    vocabSize: 16384,
    contextLength: 512,
  },
  {
    id: 'small',
    label: 'Small',
    approx: '~125M params',
    hiddenSize: 768,
    numHiddenLayers: 12,
    numAttentionHeads: 12,
    vocabSize: 32000,
    contextLength: 512,
  },
  {
    id: 'medium',
    label: 'Medium',
    approx: '~340M · ~8GB GPU',
    hiddenSize: 1024,
    numHiddenLayers: 24,
    numAttentionHeads: 16,
    vocabSize: 32768,
    contextLength: 1024,
  },
  {
    id: 'large',
    label: 'Large',
    approx: '~500M · ~8GB GPU',
    hiddenSize: 1280,
    numHiddenLayers: 24,
    numAttentionHeads: 20,
    vocabSize: 32768,
    contextLength: 1024,
  },
  {
    id: 'xl',
    label: 'XL',
    approx: '~1.1B · 12GB+ GPU',
    hiddenSize: 2048,
    numHiddenLayers: 20,
    numAttentionHeads: 16,
    vocabSize: 32768,
    contextLength: 1024,
  },
];

const SAMPLE_CORPUS_TEXT = [
  'In a quiet workshop overlooking the valley, engineers assembled local compute nodes from salvaged server racks and tuned copper heatpipes for silent operation.',
  'Each morning the control plane verified available memory, mapped tensor shards across fast solid-state storage, and logged throughput metrics to the local journal.',
  'Over hundreds of training steps, small attention heads began recognizing syntax patterns, pairing subjects with verbs, and predicting punctuation across paragraphs.',
  'When the afternoon breeze cooled the intake manifolds, the system ran verification prompts to check perplexity, token speed, and coherent continuation.',
  'Knowledge stored on private local disks remained fast, inspectable, and resilient without relying on distant cloud servers.',
].join('\n\n');

function estimateScratchParams(hiddenSize: number, layers: number, vocabSize: number): number {
  const inter = Math.ceil((hiddenSize * 8) / 3 / 64) * 64;
  const embed = vocabSize * hiddenSize;
  const attn = 4 * hiddenSize * hiddenSize;
  const mlp = 3 * hiddenSize * inter;
  const norms = 2 * hiddenSize;
  return embed + layers * (attn + mlp + norms) + hiddenSize;
}

function generateMergePreviewYaml(params: {
  method: MergeMethod;
  baseModel: string;
  models: MergeModelEntry[];
  slerpT: number;
  useLayerGradient: boolean;
  dtype: 'bfloat16' | 'float16';
}): string {
  const cleanModels = params.models.filter((m) => m.model.trim().length > 0);
  if (params.method === 'slerp') {
    const m0 = cleanModels[0]?.model.trim() || params.baseModel.trim() || 'Qwen/Qwen2.5-7B-Instruct';
    const m1 = cleanModels[1]?.model.trim() || 'Qwen/Qwen2.5-Coder-7B-Instruct';
    const base = params.baseModel.trim() || m0;
    const tBlock = params.useLayerGradient
      ? [
          '  t:',
          '    - filter: self_attn',
          '      value: [0, 0.5, 0.3, 0.7, 1]',
          '    - filter: mlp',
          '      value: [1, 0.5, 0.7, 0.3, 0]',
          `    - value: ${params.slerpT.toFixed(2)}`,
        ].join('\n')
      : `  t: ${params.slerpT.toFixed(2)}`;
    return [
      'models:',
      `  - model: ${m0}`,
      `  - model: ${m1}`,
      'merge_method: slerp',
      `base_model: ${base}`,
      'parameters:',
      tBlock,
      `dtype: ${params.dtype}`,
      '',
    ].join('\n');
  }

  const modelLines = cleanModels.flatMap((m) => [
    `  - model: ${m.model.trim()}`,
    '    parameters:',
    `      density: ${m.density.toFixed(2)}`,
    `      weight: ${m.weight.toFixed(2)}`,
  ]);

  const extraParams =
    params.method === 'ties'
      ? ['  normalize: true', '  int8_mask: true']
      : ['  normalize: true'];

  return [
    'models:',
    ...modelLines,
    `merge_method: ${params.method}`,
    `base_model: ${params.baseModel.trim() || cleanModels[0]?.model.trim() || ''}`,
    'parameters:',
    ...extraParams,
    `dtype: ${params.dtype}`,
    '',
  ].join('\n');
}

function isGt14BModel(name: string): boolean {
  return /\b(1[5-9]|[2-9]\d+)b\b/i.test(name);
}

function statusPillStyle(status: string) {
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
}

function ScratchCharts({ metrics }: { metrics: ScratchMetricPoint[] }) {
  const width = 640;
  const height = 220;
  const padLeft = 46;
  const padRight = 52;
  const padTop = 20;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  if (metrics.length === 0) {
    return (
      <div className="flex h-[220px] flex-col items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-center px-4">
        <Activity className="h-5 w-5 text-[var(--text-muted)] mb-2" />
        <p className="text-xs font-medium text-[var(--text-secondary)]">
          Loss &amp; Perplexity curves will stream here
        </p>
        <p className="text-[11px] text-[var(--text-muted)] mt-1">
          Upload a .txt corpus and start training to watch random weights learn language structure.
        </p>
      </div>
    );
  }

  const losses = metrics.map((m) => m.loss);
  const ppls = metrics.map((m) => m.perplexity);
  const minLoss = Math.max(0, Math.min(...losses) - 0.3);
  const maxLoss = Math.max(minLoss + 0.5, Math.max(...losses) + 0.3);
  const minPpl = Math.max(1, Math.min(...ppls) * 0.9);
  const maxPpl = Math.max(minPpl + 5, Math.max(...ppls) * 1.05);
  const totalSteps = Math.max(
    metrics[metrics.length - 1]?.totalSteps ?? 1,
    metrics[metrics.length - 1]?.step ?? 1,
    2
  );

  const lossCoords = metrics.map((m) => {
    const xRatio = metrics.length === 1 ? 0.5 : m.step / totalSteps;
    const yRatio = (m.loss - minLoss) / Math.max(1e-6, maxLoss - minLoss);
    return {
      x: padLeft + Math.min(1, Math.max(0, xRatio)) * plotW,
      y: padTop + (1 - Math.min(1, Math.max(0, yRatio))) * plotH,
    };
  });

  const pplCoords = metrics.map((m) => {
    const xRatio = metrics.length === 1 ? 0.5 : m.step / totalSteps;
    const yRatio = (m.perplexity - minPpl) / Math.max(1e-6, maxPpl - minPpl);
    return {
      x: padLeft + Math.min(1, Math.max(0, xRatio)) * plotW,
      y: padTop + (1 - Math.min(1, Math.max(0, yRatio))) * plotH,
    };
  });

  const lossLine = lossCoords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const pplLine = pplCoords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');

  return (
    <div className="w-full overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5 space-y-1.5">
      <div className="flex items-center justify-between px-2 text-[11px] text-[var(--text-muted)]">
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />
            Loss
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: 'var(--status-cloud-text)' }}
            />
            Perplexity
          </span>
        </div>
        <span className="font-mono tabular-nums">
          Step {metrics[metrics.length - 1]?.step} / {totalSteps}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-[200px] select-none"
        role="img"
        aria-label="Scratch training loss and perplexity chart"
      >
        {[0, 0.5, 1].map((frac, idx) => {
          const y = padTop + frac * plotH;
          const lossTick = maxLoss - frac * (maxLoss - minLoss);
          const pplTick = maxPpl - frac * (maxPpl - minPpl);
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
                x={padLeft - 6}
                y={y + 4}
                textAnchor="end"
                fontSize="10"
                fill="var(--text-muted)"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {lossTick.toFixed(2)}
              </text>
              <text
                x={width - padRight + 6}
                y={y + 4}
                textAnchor="start"
                fontSize="10"
                fill="var(--status-cloud-text)"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {pplTick >= 100 ? Math.round(pplTick) : pplTick.toFixed(1)}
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

        {pplCoords.length >= 2 && (
          <polyline
            fill="none"
            stroke="var(--status-cloud-text)"
            strokeWidth="1.75"
            strokeDasharray="4 3"
            strokeLinejoin="round"
            points={pplLine}
          />
        )}

        {lossCoords.length >= 2 && (
          <polyline
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2.25"
            strokeLinejoin="round"
            strokeLinecap="round"
            points={lossLine}
          />
        )}
      </svg>
    </div>
  );
}

export function BuildStudio({
  runtimeMode,
  hardwareProfile,
  onModelRegistered,
}: BuildStudioProps) {
  const [subTab, setSubTab] = useState<BuildSubTab>('merge');

  // --- Sub-Tab A: MergeKit State ---
  const [mergeState, setMergeState] = useState<MergeStatusPayload | null>(null);
  const [mergeLogs, setMergeLogs] = useState<TrainLogEntry[]>([]);
  const [mergeMethod, setMergeMethod] = useState<MergeMethod>('slerp');
  const [mergeJobName, setMergeJobName] = useState('qwen25-7b-slerp-merge');
  const [mergeBaseModel, setMergeBaseModel] = useState('Qwen/Qwen2.5-7B-Instruct');
  const [mergeModels, setMergeModels] = useState<MergeModelEntry[]>([
    { model: 'Qwen/Qwen2.5-7B-Instruct', weight: 0.5, density: 0.5 },
    { model: 'Qwen/Qwen2.5-Coder-7B-Instruct', weight: 0.5, density: 0.5 },
  ]);
  const [slerpT, setSlerpT] = useState(0.5);
  const [useLayerGradient, setUseLayerGradient] = useState(true);
  const [mergeDtype, setMergeDtype] = useState<'bfloat16' | 'float16'>('bfloat16');
  const [mergeCuda, setMergeCuda] = useState(false);
  const [mergeConvertGguf, setMergeConvertGguf] = useState(true);
  const [mergeRegisterConfig, setMergeRegisterConfig] = useState(true);
  const [customYamlOverride, setCustomYamlOverride] = useState<string | null>(null);
  const [mergeStarting, setMergeStarting] = useState(false);
  const [mergeStopping, setMergeStopping] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);

  // --- Sub-Tab B: Scratch Trainer State ---
  const [scratchState, setScratchState] = useState<ScratchStatusPayload | null>(null);
  const [scratchMetrics, setScratchMetrics] = useState<ScratchMetricPoint[]>([]);
  const [scratchLogs, setScratchLogs] = useState<TrainLogEntry[]>([]);
  const [corpus, setCorpus] = useState<ScratchCorpusInfo | null>(null);
  const [scratchJobName, setScratchJobName] = useState('tiny-llama-nano');
  const [scratchPreset, setScratchPreset] = useState<ScratchPresetId>('nano');
  const [hiddenSize, setHiddenSize] = useState(256);
  const [numHiddenLayers, setNumHiddenLayers] = useState(6);
  const [numAttentionHeads, setNumAttentionHeads] = useState(4);
  const [vocabSize, setVocabSize] = useState(8192);
  const [contextLength, setContextLength] = useState(256);
  const [scratchSteps, setScratchSteps] = useState(1000);
  const [scratchBatchSize, setScratchBatchSize] = useState(8);
  const [scratchLr, setScratchLr] = useState('0.0005');
  const [corpusDragActive, setCorpusDragActive] = useState(false);
  const [corpusUploading, setCorpusUploading] = useState(false);
  const [corpusImportOpen, setCorpusImportOpen] = useState(false);
  const [corpusImportLoading, setCorpusImportLoading] = useState(false);
  const [corpusImportingPath, setCorpusImportingPath] = useState<string | null>(null);
  const [corpusImportQuery, setCorpusImportQuery] = useState('');
  const [corpusImportFiles, setCorpusImportFiles] = useState<
    Array<{ path: string; name: string; folder: string; sizeBytes: number }>
  >([]);
  const [corpusImportRoot, setCorpusImportRoot] = useState('');
  const [scratchStarting, setScratchStarting] = useState(false);
  const [scratchStopping, setScratchStopping] = useState(false);
  const [scratchError, setScratchError] = useState<string | null>(null);

  const corpusFileInputRef = useRef<HTMLInputElement>(null);
  const mergeLogRef = useRef<HTMLDivElement>(null);
  const scratchLogRef = useRef<HTMLDivElement>(null);
  const prevMergeStatusRef = useRef<string>('idle');
  const onModelRegisteredRef = useRef(onModelRegistered);
  useEffect(() => {
    onModelRegisteredRef.current = onModelRegistered;
  }, [onModelRegistered]);

  const generatedYaml = useMemo(
    () =>
      generateMergePreviewYaml({
        method: mergeMethod,
        baseModel: mergeBaseModel,
        models: mergeModels,
        slerpT,
        useLayerGradient,
        dtype: mergeDtype,
      }),
    [mergeMethod, mergeBaseModel, mergeModels, slerpT, useLayerGradient, mergeDtype]
  );

  const activeYaml = customYamlOverride ?? generatedYaml;

  const applyMergeSnapshot = useCallback((payload: MergeStatusPayload) => {
    const prev = prevMergeStatusRef.current;
    prevMergeStatusRef.current = payload.status;
    setMergeState(payload);
    setMergeLogs(payload.logs);
    if (prev === 'running' && payload.status === 'completed' && payload.registeredModelId) {
      onModelRegisteredRef.current?.();
    }
  }, []);

  const applyScratchSnapshot = useCallback((payload: ScratchStatusPayload) => {
    setScratchState(payload);
    setScratchMetrics(payload.metrics);
    setScratchLogs(payload.logs);
    if (payload.corpus) {
      setCorpus(payload.corpus);
    }
  }, []);

  // MergeKit SSE + initial hydration
  useEffect(() => {
    let active = true;
    const hydrate = async () => {
      try {
        const res = await authFetch('/api/build/merge/status', { cache: 'no-store' });
        if (!res.ok || !active) return;
        const payload = (await res.json()) as MergeStatusPayload;
        if (active) applyMergeSnapshot(payload);
      } catch {
        // ignore transient error
      }
    };
    void hydrate();

    const unsubscribe = subscribeAuthSse('/api/build/merge/stream', {
      onEvent: (eventName, rawData) => {
        if (!active) return;
        try {
          if (eventName === 'snapshot' || eventName === 'status') {
            applyMergeSnapshot(JSON.parse(rawData) as MergeStatusPayload);
          } else if (eventName === 'log') {
            const entry = JSON.parse(rawData) as TrainLogEntry;
            setMergeLogs((prev) =>
              prev.some((l) => l.id === entry.id) ? prev : [...prev.slice(-299), entry]
            );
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
  }, [applyMergeSnapshot]);

  // Scratch SSE + initial hydration
  useEffect(() => {
    let active = true;
    const hydrate = async () => {
      try {
        const res = await authFetch('/api/build/scratch/status', { cache: 'no-store' });
        if (!res.ok || !active) return;
        const payload = (await res.json()) as ScratchStatusPayload;
        if (active) applyScratchSnapshot(payload);
      } catch {
        // ignore transient error
      }
    };
    void hydrate();

    const unsubscribe = subscribeAuthSse('/api/build/scratch/stream', {
      onEvent: (eventName, rawData) => {
        if (!active) return;
        try {
          if (eventName === 'snapshot' || eventName === 'status') {
            applyScratchSnapshot(JSON.parse(rawData) as ScratchStatusPayload);
          } else if (eventName === 'metric') {
            const point = JSON.parse(rawData) as ScratchMetricPoint;
            setScratchMetrics((prev) =>
              prev.some((p) => p.step === point.step && p.timestamp === point.timestamp)
                ? prev
                : [...prev, point]
            );
          } else if (eventName === 'log') {
            const entry = JSON.parse(rawData) as TrainLogEntry;
            setScratchLogs((prev) =>
              prev.some((l) => l.id === entry.id) ? prev : [...prev.slice(-299), entry]
            );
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
  }, [applyScratchSnapshot]);

  useEffect(() => {
    if (mergeLogRef.current) mergeLogRef.current.scrollTop = mergeLogRef.current.scrollHeight;
  }, [mergeLogs]);

  useEffect(() => {
    if (scratchLogRef.current) scratchLogRef.current.scrollTop = scratchLogRef.current.scrollHeight;
  }, [scratchLogs]);

  // --- MergeKit Handlers ---
  const handleStartMerge = async () => {
    setMergeError(null);
    setMergeStarting(true);
    try {
      const res = await authFetch('/api/build/merge/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobName: mergeJobName.trim() || 'omnirun-merge',
          method: mergeMethod,
          baseModel: mergeBaseModel.trim(),
          models: mergeModels,
          slerpT,
          useLayerGradient,
          dtype: mergeDtype,
          cuda: mergeCuda,
          convertToGguf: mergeConvertGguf,
          registerInConfig: mergeRegisterConfig,
          ...(customYamlOverride !== null ? { customYaml: customYamlOverride } : {}),
        }),
      });
      const data = (await res.json()) as MergeStatusPayload & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to start MergeKit job.');
      applyMergeSnapshot(data);
    } catch (err) {
      setMergeError(err instanceof Error ? err.message : 'Failed to start MergeKit.');
    } finally {
      setMergeStarting(false);
    }
  };

  const handleStopMerge = async () => {
    setMergeError(null);
    setMergeStopping(true);
    try {
      const res = await authFetch('/api/build/merge/stop', { method: 'POST' });
      const data = (await res.json()) as MergeStatusPayload & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to stop MergeKit job.');
      applyMergeSnapshot(data);
    } catch (err) {
      setMergeError(err instanceof Error ? err.message : 'Failed to stop MergeKit.');
    } finally {
      setMergeStopping(false);
    }
  };

  // --- Scratch Handlers ---
  const selectScratchPreset = (presetId: Exclude<ScratchPresetId, 'custom'>) => {
    const preset = SCRATCH_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setScratchPreset(preset.id);
    setHiddenSize(preset.hiddenSize);
    setNumHiddenLayers(preset.numHiddenLayers);
    setNumAttentionHeads(preset.numAttentionHeads);
    setVocabSize(preset.vocabSize);
    setContextLength(preset.contextLength);
    setScratchJobName(`tiny-llama-${preset.id}`);
  };

  const handleOpenCorpusImporter = async () => {
    setScratchError(null);
    if (corpusImportOpen) {
      setCorpusImportOpen(false);
      return;
    }
    setCorpusImportLoading(true);
    try {
      const res = await authFetch('/api/build/scratch/corpora/import/list', {
        cache: 'no-store',
      });
      const data = (await res.json()) as {
        root?: string;
        files?: typeof corpusImportFiles;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Failed to list local datasets.');
      setCorpusImportFiles(data.files ?? []);
      setCorpusImportRoot(data.root ?? '');
      setCorpusImportQuery('');
      setCorpusImportOpen(true);
    } catch (err) {
      setScratchError(err instanceof Error ? err.message : 'Failed to list local datasets.');
    } finally {
      setCorpusImportLoading(false);
    }
  };

  const handleCorpusImportPick = async (filePath: string) => {
    setScratchError(null);
    setCorpusImportingPath(filePath);
    try {
      const res = await authFetch('/api/build/scratch/corpora/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath }),
      });
      const data = (await res.json()) as { corpus?: ScratchCorpusInfo; error?: string };
      if (!res.ok || !data.corpus) {
        throw new Error(data.error || 'Failed to import corpus.');
      }
      setCorpus(data.corpus);
      setCorpusImportOpen(false);
    } catch (err) {
      setScratchError(err instanceof Error ? err.message : 'Failed to import corpus.');
    } finally {
      setCorpusImportingPath(null);
    }
  };

  const uploadCorpusFile = async (file: File) => {
    setScratchError(null);
    setCorpusUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file, file.name);
      const res = await authFetch('/api/build/scratch/upload', { method: 'POST', body: fd });
      const data = (await res.json()) as { corpus?: ScratchCorpusInfo; error?: string };
      if (!res.ok || !data.corpus) {
        throw new Error(data.error || 'Failed to upload .txt corpus.');
      }
      setCorpus(data.corpus);
    } catch (err) {
      setScratchError(err instanceof Error ? err.message : 'Corpus upload failed.');
    } finally {
      setCorpusUploading(false);
    }
  };

  const loadSampleCorpus = async () => {
    setScratchError(null);
    setCorpusUploading(true);
    try {
      const res = await authFetch('/api/build/scratch/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: 'omnirun-sample-corpus.txt',
          content: SAMPLE_CORPUS_TEXT,
        }),
      });
      const data = (await res.json()) as { corpus?: ScratchCorpusInfo; error?: string };
      if (!res.ok || !data.corpus) {
        throw new Error(data.error || 'Failed to load sample corpus.');
      }
      setCorpus(data.corpus);
    } catch (err) {
      setScratchError(err instanceof Error ? err.message : 'Failed to load sample corpus.');
    } finally {
      setCorpusUploading(false);
    }
  };

  const handleStartScratch = async () => {
    setScratchError(null);
    setScratchStarting(true);
    try {
      const parsedLr = Number(scratchLr);
      const res = await authFetch('/api/build/scratch/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobName: scratchJobName.trim() || 'tiny-llama-scratch',
          preset: scratchPreset,
          corpusId: corpus?.corpusId,
          hiddenSize,
          numHiddenLayers,
          numAttentionHeads,
          vocabSize,
          contextLength,
          steps: scratchSteps,
          batchSize: scratchBatchSize,
          learningRate: Number.isFinite(parsedLr) && parsedLr > 0 ? parsedLr : 5e-4,
        }),
      });
      const data = (await res.json()) as ScratchStatusPayload & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to start scratch training.');
      applyScratchSnapshot(data);
    } catch (err) {
      setScratchError(err instanceof Error ? err.message : 'Failed to start scratch training.');
    } finally {
      setScratchStarting(false);
    }
  };

  const handleStopScratch = async () => {
    setScratchError(null);
    setScratchStopping(true);
    try {
      const res = await authFetch('/api/build/scratch/stop', { method: 'POST' });
      const data = (await res.json()) as ScratchStatusPayload & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to stop scratch training.');
      applyScratchSnapshot(data);
    } catch (err) {
      setScratchError(err instanceof Error ? err.message : 'Failed to stop scratch training.');
    } finally {
      setScratchStopping(false);
    }
  };

  const mergeStatus = mergeState?.status ?? 'idle';
  const mergeRunning = mergeStatus === 'running';
  const systemRamGB = hardwareProfile?.ramGB ?? 0;
  const hasLargeMergeModel =
    isGt14BModel(mergeBaseModel) || mergeModels.some((m) => isGt14BModel(m.model));
  const ramWarning = hasLargeMergeModel && systemRamGB < 64;

  const scratchStatus = scratchState?.status ?? 'idle';
  const scratchRunning = scratchStatus === 'running';
  const estimatedParams = useMemo(
    () => estimateScratchParams(hiddenSize, numHiddenLayers, vocabSize),
    [hiddenSize, numHiddenLayers, vocabSize]
  );
  const latestScratchMetric =
    scratchMetrics.length > 0 ? scratchMetrics[scratchMetrics.length - 1] : null;
  const sampleSnapshots = useMemo(
    () => scratchMetrics.filter((m) => Boolean(m.sampleText)),
    [scratchMetrics]
  );

  return (
    <div className="space-y-6">
      {/* Top Build Studio Header & Sub-Tab Switcher */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-5">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--accent)]">
                <Hammer className="h-4 w-4" />
              </div>
              <h1 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
                Build Studio
              </h1>
              <span className="text-xs text-[var(--text-muted)]">
                {runtimeMode === 'local' ? 'Local Workstation' : 'Cloud Sandbox Preview'}
              </span>
            </div>
            <p className="text-xs text-[var(--text-muted)]">
              Merge checkpoints with MergeKit or pre-train tiny Llama transformers from scratch.
            </p>
          </div>

          <div
            role="tablist"
            aria-label="Build Studio sub-tabs"
            className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1 self-start md:self-auto"
          >
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'merge'}
              onClick={() => setSubTab('merge')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                subTab === 'merge'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                  : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <GitMerge className="h-3.5 w-3.5 text-[var(--accent)]" />
              Model Merger (MergeKit)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'scratch'}
              onClick={() => setSubTab('scratch')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                subTab === 'scratch'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                  : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
              Train From Scratch (Tiny LLM)
            </button>
          </div>
        </div>
      </section>

      {subTab === 'merge' ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
          {/* Left: MergeKit Configuration */}
          <div className="lg:col-span-6 space-y-6">
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <GitMerge className="h-4 w-4 text-[var(--accent)]" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Merge Method
                  </h2>
                </div>
                <span
                  className="rounded-md border px-2 py-0.5 text-[11px] font-medium capitalize"
                  style={statusPillStyle(mergeStatus)}
                >
                  {mergeStatus}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {MERGE_METHODS.map((m) => {
                  const active = mergeMethod === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      disabled={mergeRunning}
                      onClick={() => {
                        setMergeMethod(m.id);
                        setCustomYamlOverride(null);
                      }}
                      className={`rounded-xl border p-3 text-left transition-colors ${
                        active
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <div className="text-xs font-semibold text-[var(--text-primary)]">
                        {m.label}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                        {m.description}
                      </p>
                    </button>
                  );
                })}
              </div>

              {/* RAM Safety Indicator */}
              <div
                className="flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs"
                style={
                  ramWarning
                    ? {
                        backgroundColor: 'var(--status-warn-bg)',
                        borderColor: 'var(--status-warn-border)',
                        color: 'var(--status-warn-text)',
                      }
                    : {
                        backgroundColor: 'var(--status-local-bg)',
                        borderColor: 'var(--status-local-border)',
                        color: 'var(--status-local-text)',
                      }
                }
              >
                {ramWarning ? (
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                ) : (
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                )}
                <span>
                  {ramWarning
                    ? `RAM Warning: Merging >14B models detected on ${systemRamGB.toFixed(1)} GB RAM (< 64 GB). Expect heavy swap or OOM even with --low-cpu-memory.`
                    : `RAM Check: ${systemRamGB.toFixed(1)} GB system RAM detected · running with --lazy-unpickle --low-cpu-memory.`}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1">
                    Merge Job Name
                  </label>
                  <input
                    type="text"
                    value={mergeJobName}
                    onChange={(e) => setMergeJobName(e.target.value)}
                    disabled={mergeRunning}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1">
                    Base Model (HF Repo or Local Path)
                  </label>
                  <input
                    type="text"
                    value={mergeBaseModel}
                    onChange={(e) => {
                      setMergeBaseModel(e.target.value);
                      setCustomYamlOverride(null);
                    }}
                    disabled={mergeRunning}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
              </div>

              {/* Dynamic Model List */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-[var(--text-secondary)]">
                    Source Models ({mergeModels.length})
                  </span>
                  {mergeMethod !== 'slerp' && (
                    <button
                      type="button"
                      disabled={mergeRunning}
                      onClick={() => {
                        setMergeModels((prev) => [
                          ...prev,
                          { model: '', weight: 0.5, density: 0.5 },
                        ]);
                        setCustomYamlOverride(null);
                      }}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                    >
                      <Plus className="h-3 w-3" />
                      Add Model
                    </button>
                  )}
                </div>

                <div className="space-y-2.5">
                  {mergeModels.map((entry, idx) => (
                    <div
                      key={idx}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 space-y-2.5"
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={entry.model}
                          disabled={mergeRunning}
                          placeholder={`Model ${idx + 1} (HF repo ID or local path)`}
                          onChange={(e) => {
                            const val = e.target.value;
                            setMergeModels((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, model: val } : item))
                            );
                            setCustomYamlOverride(null);
                          }}
                          className="flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                        {mergeMethod !== 'slerp' && mergeModels.length > 2 && (
                          <button
                            type="button"
                            disabled={mergeRunning}
                            onClick={() => {
                              setMergeModels((prev) => prev.filter((_, i) => i !== idx));
                              setCustomYamlOverride(null);
                            }}
                            aria-label="Remove model"
                            className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-muted)] hover:text-[var(--status-err-text)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>

                      {mergeMethod !== 'slerp' && (
                        <div className="grid grid-cols-2 gap-3 text-[11px]">
                          <label className="space-y-1">
                            <div className="flex justify-between text-[var(--text-muted)] tabular-nums">
                              <span>Weight</span>
                              <span>{entry.weight.toFixed(2)}</span>
                            </div>
                            <input
                              type="range"
                              min={0}
                              max={1}
                              step={0.05}
                              value={entry.weight}
                              disabled={mergeRunning}
                              onChange={(e) => {
                                const weight = Number(e.target.value);
                                setMergeModels((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, weight } : item))
                                );
                                setCustomYamlOverride(null);
                              }}
                              className="w-full accent-[var(--accent)]"
                            />
                          </label>
                          <label className="space-y-1">
                            <div className="flex justify-between text-[var(--text-muted)] tabular-nums">
                              <span>Density</span>
                              <span>{entry.density.toFixed(2)}</span>
                            </div>
                            <input
                              type="range"
                              min={0.1}
                              max={1}
                              step={0.05}
                              value={entry.density}
                              disabled={mergeRunning}
                              onChange={(e) => {
                                const density = Number(e.target.value);
                                setMergeModels((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, density } : item))
                                );
                                setCustomYamlOverride(null);
                              }}
                              className="w-full accent-[var(--accent)]"
                            />
                          </label>
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {mergeMethod === 'slerp' && (
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-[var(--text-secondary)]">
                        SLERP Interpolation (t)
                      </span>
                      <span className="font-mono text-[var(--text-primary)] tabular-nums">
                        {slerpT.toFixed(2)}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={slerpT}
                      disabled={mergeRunning}
                      onChange={(e) => {
                        setSlerpT(Number(e.target.value));
                        setCustomYamlOverride(null);
                      }}
                      className="w-full accent-[var(--accent)]"
                    />
                    <label className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={useLayerGradient}
                        disabled={mergeRunning}
                        onChange={(e) => {
                          setUseLayerGradient(e.target.checked);
                          setCustomYamlOverride(null);
                        }}
                        className="h-3.5 w-3.5 accent-[var(--accent)]"
                      />
                      Use self_attn / mlp layer gradient schedule
                    </label>
                  </div>
                )}
              </div>

              {/* Execution Flags */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 text-xs">
                <label className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 cursor-pointer">
                  <span className="text-[var(--text-secondary)]">dtype</span>
                  <select
                    value={mergeDtype}
                    disabled={mergeRunning}
                    onChange={(e) => {
                      setMergeDtype(e.target.value as 'bfloat16' | 'float16');
                      setCustomYamlOverride(null);
                    }}
                    className="bg-transparent font-mono text-xs text-[var(--text-primary)] focus:outline-none"
                  >
                    <option value="bfloat16">bfloat16</option>
                    <option value="float16">float16</option>
                  </select>
                </label>

                <label className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={mergeCuda}
                    disabled={mergeRunning}
                    onChange={(e) => setMergeCuda(e.target.checked)}
                    className="h-3.5 w-3.5 accent-[var(--accent)]"
                  />
                  <span className="text-[var(--text-secondary)]">Use --cuda acceleration</span>
                </label>

                <label className="sm:col-span-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5 cursor-pointer">
                  <div>
                    <div className="font-medium text-[var(--text-primary)]">
                      Convert to GGUF &amp; Register in OmniRun
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Runs convert_hf_to_gguf.py if found and registers output in omnirun.yaml
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={mergeConvertGguf}
                    disabled={mergeRunning}
                    onChange={(e) => {
                      setMergeConvertGguf(e.target.checked);
                      setMergeRegisterConfig(e.target.checked);
                    }}
                    className="h-4 w-4 accent-[var(--accent)]"
                  />
                </label>
              </div>

              {(mergeError || mergeState?.error) && (
                <div
                  className="flex items-start gap-2 rounded-lg border px-3 py-2 text-xs"
                  style={{
                    backgroundColor: 'var(--status-err-bg)',
                    borderColor: 'var(--status-err-border)',
                    color: 'var(--status-err-text)',
                  }}
                >
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{mergeError || mergeState?.error}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-1">
                {mergeRunning ? (
                  <button
                    type="button"
                    onClick={handleStopMerge}
                    disabled={mergeStopping}
                    className="inline-flex h-9 items-center gap-2 rounded-lg border px-4 text-xs font-semibold"
                    style={{
                      backgroundColor: 'var(--status-err-bg)',
                      borderColor: 'var(--status-err-border)',
                      color: 'var(--status-err-text)',
                    }}
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    {mergeStopping ? 'Stopping...' : 'Stop Merge'}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleStartMerge}
                    disabled={mergeStarting}
                    className="inline-flex h-9 items-center gap-2 rounded-lg bg-[var(--accent)] px-4 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    {mergeStarting ? 'Starting...' : 'Run MergeKit'}
                  </button>
                )}
              </div>
            </section>
          </div>

          {/* Right: Editable Live YAML Preview + Terminal Logs */}
          <div className="lg:col-span-6 space-y-6">
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <FileCode2 className="h-4 w-4 text-[var(--accent)]" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Live merge.yaml Preview
                  </h2>
                </div>
                {customYamlOverride !== null && (
                  <button
                    type="button"
                    onClick={() => setCustomYamlOverride(null)}
                    disabled={mergeRunning}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Sync from Form
                  </button>
                )}
              </div>

              <textarea
                value={activeYaml}
                onChange={(e) => setCustomYamlOverride(e.target.value)}
                disabled={mergeRunning}
                spellCheck={false}
                rows={13}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3.5 font-mono text-xs leading-relaxed text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </section>

            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Terminal className="h-4 w-4 text-[var(--accent)]" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    MergeKit Stream
                  </h2>
                </div>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {mergeState?.stage ?? 'Idle'}
                </span>
              </div>

              <div
                ref={mergeLogRef}
                className="h-60 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono text-[11px] leading-relaxed space-y-1"
              >
                {mergeLogs.length === 0 ? (
                  <div className="text-[var(--text-muted)]">
                    MergeKit progress logs will stream here...
                  </div>
                ) : (
                  mergeLogs.map((entry) => (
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

              {mergeState?.outputDir && (
                <div className="text-[11px] font-mono text-[var(--text-muted)] break-all">
                  Output: {mergeState.outputDir}
                  {mergeState.ggufPath ? ` · GGUF: ${mergeState.ggufPath}` : ''}
                </div>
              )}
            </section>
          </div>
        </div>
      ) : (
        /* Sub-Tab B: Tiny Transformer-From-Scratch Trainer */
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
          {/* Left: Corpus Uploader + Architecture Presets + Custom Sliders */}
          <div className="lg:col-span-5 space-y-6">
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <FileText className="h-4 w-4 text-[var(--accent)]" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Text Corpus (.txt)
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={loadSampleCorpus}
                  disabled={corpusUploading || scratchRunning}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <Sparkles className="h-3 w-3 text-[var(--accent)]" />
                  Load Sample (.txt)
                </button>
                <button
                  type="button"
                  onClick={() => void handleOpenCorpusImporter()}
                  disabled={corpusImportLoading || scratchRunning}
                  title="Pick a dataset from your eyght-sandbox folder"
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <FolderOpen className="h-3 w-3 text-[var(--accent)]" />
                  {corpusImportLoading ? 'Scanning...' : 'Pick Dataset'}
                </button>
              </div>

              {corpusImportOpen && (
                <div className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-subtle)] p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[10px] text-[var(--text-muted)] truncate">
                      {corpusImportRoot} · {corpusImportFiles.length} datasets
                    </span>
                    <input
                      type="text"
                      value={corpusImportQuery}
                      onChange={(e) => setCorpusImportQuery(e.target.value)}
                      placeholder="filter..."
                      className="w-40 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                  <div className="max-h-56 divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
                    {corpusImportFiles.length === 0 ? (
                      <div className="p-3 text-xs text-[var(--text-muted)]">
                        No .jsonl / .json / .csv datasets found in {corpusImportRoot}
                      </div>
                    ) : (
                      corpusImportFiles
                        .filter(
                          (f) =>
                            !corpusImportQuery.trim() ||
                            `${f.name} ${f.folder}`
                              .toLowerCase()
                              .includes(corpusImportQuery.toLowerCase())
                        )
                        .map((f) => {
                          const isPicking = corpusImportingPath === f.path;
                          return (
                            <button
                              key={f.path}
                              type="button"
                              onClick={() => void handleCorpusImportPick(f.path)}
                              disabled={Boolean(corpusImportingPath)}
                              className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors disabled:opacity-50 ${
                                corpus?.path?.includes(f.name)
                                  ? 'bg-[var(--accent-soft)]'
                                  : 'hover:bg-[var(--bg-hover)]/60'
                              }`}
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
                                {isPicking && (
                                  <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
                                )}
                                <span className="font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                                  {(f.sizeBytes / 1024 / 1024).toFixed(1)} MB
                                </span>
                              </span>
                            </button>
                          );
                        })
                    )}
                  </div>
                  <p className="text-[10px] text-[var(--text-muted)]">
                    Click one to convert it into the training corpus (chat rows, instruction
                    rows and plain text all work). Reopen any time to pick another.
                  </p>
                </div>
              )}

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setCorpusDragActive(true);
                }}
                onDragLeave={() => setCorpusDragActive(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setCorpusDragActive(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) void uploadCorpusFile(f);
                }}
                onClick={() => corpusFileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    corpusFileInputRef.current?.click();
                  }
                }}
                className={`cursor-pointer rounded-xl border border-dashed p-4 text-center transition-colors ${
                  corpusDragActive
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                    : 'border-[var(--border-strong)] bg-[var(--bg-subtle)] hover:border-[var(--accent-border)]'
                }`}
              >
                <input
                  ref={corpusFileInputRef}
                  type="file"
                  accept=".txt,.md,text/plain"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void uploadCorpusFile(f);
                    e.target.value = '';
                  }}
                />
                <Upload className="mx-auto h-5 w-5 text-[var(--accent)] mb-1.5" />
                <p className="text-xs font-medium text-[var(--text-primary)]">
                  {corpusUploading
                    ? 'Uploading .txt corpus...'
                    : 'Drop a plain-text .txt corpus here or click to browse'}
                </p>
                <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                  Trains a custom BPE tokenizer + LlamaForCausalLM from random weights
                </p>
              </div>

              {corpus && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-xs">
                    <span className="font-medium text-[var(--text-primary)] truncate">
                      {corpus.filename}
                    </span>
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums whitespace-nowrap">
                      {corpus.charCount.toLocaleString()} chars · {corpus.lineCount} lines
                    </span>
                  </div>
                  <div className="max-h-24 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                    {corpus.previewText}
                  </div>
                </div>
              )}
            </section>

            {/* Architecture Presets & Sliders */}
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Sliders className="h-4 w-4 text-[var(--accent)]" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Transformer Architecture
                  </h2>
                </div>
                <span
                  className="rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    borderColor: 'var(--accent-border)',
                    color: 'var(--accent)',
                  }}
                >
                  ~{(estimatedParams / 1e6).toFixed(1)}M params
                </span>
              </div>

              <div className="grid grid-cols-3 gap-2">
                {SCRATCH_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    disabled={scratchRunning}
                    onClick={() => selectScratchPreset(p.id)}
                    className={`rounded-lg border p-2.5 text-left transition-colors ${
                      scratchPreset === p.id
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <div className="text-xs font-semibold text-[var(--text-primary)]">{p.label}</div>
                    <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                      {p.approx}
                    </div>
                  </button>
                ))}
              </div>

              <div>
                <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1">
                  Output Model Name
                </label>
                <input
                  type="text"
                  value={scratchJobName}
                  onChange={(e) => setScratchJobName(e.target.value)}
                  disabled={scratchRunning}
                  className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>

              <div className="space-y-3 text-xs">
                <label className="block space-y-1">
                  <div className="flex justify-between text-[var(--text-secondary)] tabular-nums">
                    <span>Transformer Layers</span>
                    <span className="font-mono">{numHiddenLayers}</span>
                  </div>
                  <input
                    type="range"
                    min={2}
                    max={16}
                    step={1}
                    value={numHiddenLayers}
                    disabled={scratchRunning}
                    onChange={(e) => {
                      setScratchPreset('custom');
                      setNumHiddenLayers(Number(e.target.value));
                    }}
                    className="w-full accent-[var(--accent)]"
                  />
                </label>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[var(--text-secondary)] tabular-nums">
                    <span>Hidden Size (d_model)</span>
                    <span className="font-mono">{hiddenSize}</span>
                  </div>
                  <input
                    type="range"
                    min={128}
                    max={1024}
                    step={64}
                    value={hiddenSize}
                    disabled={scratchRunning}
                    onChange={(e) => {
                      setScratchPreset('custom');
                      const h = Number(e.target.value);
                      setHiddenSize(h);
                      setNumAttentionHeads(Math.max(4, Math.min(16, Math.floor(h / 64))));
                    }}
                    className="w-full accent-[var(--accent)]"
                  />
                </label>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[var(--text-secondary)] tabular-nums">
                    <span>Context Length</span>
                    <span className="font-mono">{contextLength} tokens</span>
                  </div>
                  <input
                    type="range"
                    min={64}
                    max={1024}
                    step={64}
                    value={contextLength}
                    disabled={scratchRunning}
                    onChange={(e) => setContextLength(Number(e.target.value))}
                    className="w-full accent-[var(--accent)]"
                  />
                </label>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[var(--text-secondary)] tabular-nums">
                    <span>Training Steps</span>
                    <span className="font-mono">{scratchSteps}</span>
                  </div>
                  <input
                    type="range"
                    min={100}
                    max={5000}
                    step={100}
                    value={scratchSteps}
                    disabled={scratchRunning}
                    onChange={(e) => setScratchSteps(Number(e.target.value))}
                    className="w-full accent-[var(--accent)]"
                  />
                </label>

                <div className="grid grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-[11px] text-[var(--text-muted)] mb-1">
                      Vocab Size
                    </label>
                    <select
                      value={vocabSize}
                      disabled={scratchRunning}
                      onChange={(e) => {
                        setScratchPreset('custom');
                        setVocabSize(Number(e.target.value));
                      }}
                      className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                    >
                      <option value={8192}>8,192</option>
                      <option value={16384}>16,384</option>
                      <option value={32000}>32,000</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] text-[var(--text-muted)] mb-1">
                      Batch Size
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={64}
                      value={scratchBatchSize}
                      disabled={scratchRunning}
                      onChange={(e) =>
                        setScratchBatchSize(Math.max(1, Math.round(Number(e.target.value) || 1)))
                      }
                      className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)] tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-[var(--text-muted)] mb-1">
                      Learning Rate
                    </label>
                    <input
                      type="text"
                      value={scratchLr}
                      disabled={scratchRunning}
                      onChange={(e) => setScratchLr(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)] tabular-nums"
                    />
                  </div>
                </div>
              </div>

              {(scratchError || scratchState?.error) && (
                <div
                  className="flex items-start gap-2 rounded-lg border px-3 py-2 text-xs"
                  style={{
                    backgroundColor: 'var(--status-err-bg)',
                    borderColor: 'var(--status-err-border)',
                    color: 'var(--status-err-text)',
                  }}
                >
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{scratchError || scratchState?.error}</span>
                </div>
              )}

              <div className="flex items-center justify-between gap-2 pt-1">
                <span
                  className="rounded-md border px-2 py-0.5 text-[11px] font-medium capitalize"
                  style={statusPillStyle(scratchStatus)}
                >
                  {scratchStatus}
                </span>

                {scratchRunning ? (
                  <button
                    type="button"
                    onClick={handleStopScratch}
                    disabled={scratchStopping}
                    className="inline-flex h-9 items-center gap-2 rounded-lg border px-4 text-xs font-semibold"
                    style={{
                      backgroundColor: 'var(--status-err-bg)',
                      borderColor: 'var(--status-err-border)',
                      color: 'var(--status-err-text)',
                    }}
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    {scratchStopping ? 'Stopping...' : 'Stop Training'}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleStartScratch}
                    disabled={scratchStarting || !corpus}
                    className="inline-flex h-9 items-center gap-2 rounded-lg bg-[var(--accent)] px-4 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    {scratchStarting ? 'Starting...' : 'Train From Scratch'}
                  </button>
                )}
              </div>
            </section>
          </div>

          {/* Right: Loss & Perplexity Chart + Live Generation Preview + Logs */}
          <div className="lg:col-span-7 space-y-6">
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Loss &amp; Perplexity Monitor
                  </h2>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {scratchState?.stage ?? 'Idle'}
                  </p>
                </div>
                {scratchState?.outputDir && (
                  <span className="font-mono text-[11px] text-[var(--text-muted)] truncate max-w-xs">
                    {scratchState.outputDir}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2">
                  <div className="text-[11px] text-[var(--text-muted)]">Step</div>
                  <div className="mt-0.5 text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                    {latestScratchMetric
                      ? `${latestScratchMetric.step} / ${latestScratchMetric.totalSteps}`
                      : `0 / ${scratchSteps}`}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2">
                  <div className="text-[11px] text-[var(--text-muted)]">Loss</div>
                  <div className="mt-0.5 text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                    {latestScratchMetric ? latestScratchMetric.loss.toFixed(4) : '—'}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2">
                  <div className="text-[11px] text-[var(--text-muted)]">Perplexity</div>
                  <div className="mt-0.5 text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                    {latestScratchMetric ? latestScratchMetric.perplexity.toFixed(1) : '—'}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2">
                  <div className="text-[11px] text-[var(--text-muted)]">Throughput</div>
                  <div className="mt-0.5 text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                    {latestScratchMetric
                      ? `${latestScratchMetric.tokPerSec.toLocaleString()} tok/s`
                      : '—'}
                  </div>
                </div>
              </div>

              <ScratchCharts metrics={scratchMetrics} />
            </section>

            {/* Live Generation Preview Box */}
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Live Generation Preview
                  </h2>
                </div>
                <span className="text-[11px] text-[var(--text-muted)]">
                  Updated every 100 steps
                </span>
              </div>

              {sampleSnapshots.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-4 text-xs text-[var(--text-muted)]">
                  Sample completions will appear here as the randomly initialized weights learn
                  token structure.
                </div>
              ) : (
                <div className="space-y-2.5 max-h-56 overflow-y-auto pr-1">
                  {[...sampleSnapshots].reverse().map((snap) => (
                    <div
                      key={snap.step}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 space-y-1"
                    >
                      <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] tabular-nums">
                        <span className="font-semibold text-[var(--accent)]">
                          Step {snap.step}
                        </span>
                        <span>
                          loss {snap.loss.toFixed(3)} · ppl {snap.perplexity.toFixed(1)}
                        </span>
                      </div>
                      <p className="font-mono text-xs leading-relaxed text-[var(--text-primary)] break-words">
                        {snap.sampleText}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Terminal className="h-4 w-4 text-[var(--accent)]" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Scratch Worker Stream
                  </h2>
                </div>
                <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                  {scratchLogs.length} lines
                </span>
              </div>

              <div
                ref={scratchLogRef}
                className="h-44 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono text-[11px] leading-relaxed space-y-1"
              >
                {scratchLogs.length === 0 ? (
                  <div className="text-[var(--text-muted)]">
                    Waiting for scratch_train.py progress stream...
                  </div>
                ) : (
                  scratchLogs.map((entry) => (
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
          </div>
        </div>
      )}
    </div>
  );
}
