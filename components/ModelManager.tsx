'use client';

import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Eye,
  HardDrive,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type {
  ConfiguredModelState,
  OllamaModelInfo,
  QuantizationStatus,
  QuantizeFormat,
  RuntimeMode,
  StorageBreakdown,
} from '@/lib/types';

interface ModelManagerProps {
  runtimeMode: RuntimeMode;
  configuredModels: ConfiguredModelState[];
  ollamaModels: OllamaModelInfo[];
  storage: StorageBreakdown | null;
  llamaQuantizePath?: string | null;
  quantizationStatus?: QuantizationStatus | null;
  onBrowseHf: () => void;
  onDownloadModel: (id: string) => Promise<void>;
  onCancelDownload: (id: string) => Promise<void>;
  onDeleteCache: (id: string) => Promise<void>;
  onLoadModel: (id: string) => Promise<void>;
  onUnloadModel: (id: string) => Promise<void>;
  onRescanOllama: () => Promise<void>;
  onQuantizeModel: (params: {
    filename: string;
    targetFormat: QuantizeFormat;
    registerInConfig: boolean;
  }) => Promise<{ outputFile: string; registeredModelId: string | null }>;
}

function formatSize(bytes: number | null): string {
  if (!bytes || bytes <= 0) return '—';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

export function ModelManager({
  runtimeMode,
  configuredModels,
  ollamaModels,
  storage,
  llamaQuantizePath,
  quantizationStatus,
  onBrowseHf,
  onDownloadModel,
  onCancelDownload,
  onDeleteCache,
  onLoadModel,
  onUnloadModel,
  onRescanOllama,
  onQuantizeModel,
}: ModelManagerProps) {
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [startingDownloadIds, setStartingDownloadIds] = useState<Record<string, boolean>>({});
  const [cancellingIds, setCancellingIds] = useState<Record<string, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showSetupGuide, setShowSetupGuide] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const [quantPanelOpen, setQuantPanelOpen] = useState(false);
  const [selectedGgufOverride, setSelectedGgufOverride] = useState<string | null>(null);
  const [targetQuant, setTargetQuant] = useState<QuantizeFormat>('Q4_K_M');
  const [registerQuantized, setRegisterQuantized] = useState(true);
  const [quantizing, setQuantizing] = useState(false);
  const [quantResultMsg, setQuantResultMsg] = useState<string | null>(null);

  const isSandbox = runtimeMode === 'cloud-sandbox';

  const downloadableGgufs = useMemo(() => {
    const files = storage?.files ?? [];
    return files.filter((f) => /\.gguf$/i.test(f.name) && !/mmproj/i.test(f.name));
  }, [storage]);

  const selectedGgufFile =
    selectedGgufOverride && downloadableGgufs.some((f) => f.name === selectedGgufOverride)
      ? selectedGgufOverride
      : downloadableGgufs[0]?.name ?? '';

  const handleDownload = async (id: string) => {
    setActionError(null);
    setBusyIds((prev) => ({ ...prev, [id]: true }));
    setStartingDownloadIds((prev) => ({ ...prev, [id]: true }));
    try {
      await onDownloadModel(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to download model.');
    } finally {
      setBusyIds((prev) => ({ ...prev, [id]: false }));
      setStartingDownloadIds((prev) => ({ ...prev, [id]: false }));
    }
  };

  const handleCancelDownload = async (id: string) => {
    setActionError(null);
    setCancellingIds((prev) => ({ ...prev, [id]: true }));
    try {
      await onCancelDownload(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to stop download.');
    } finally {
      setCancellingIds((prev) => ({ ...prev, [id]: false }));
      setStartingDownloadIds((prev) => ({ ...prev, [id]: false }));
    }
  };

  const handleDeleteCache = async (id: string) => {
    setActionError(null);
    setBusyIds((prev) => ({ ...prev, [id]: true }));
    try {
      await onDeleteCache(id);
      setConfirmDeleteId(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete cache.');
    } finally {
      setBusyIds((prev) => ({ ...prev, [id]: false }));
    }
  };

  const handleLoad = async (id: string) => {
    setActionError(null);
    const needsDownload = configuredModels.some((m) => m.id === id && !m.downloaded);
    setBusyIds((prev) => ({ ...prev, [id]: true }));
    if (needsDownload) {
      setStartingDownloadIds((prev) => ({ ...prev, [id]: true }));
    }
    try {
      await onLoadModel(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to load model.');
    } finally {
      setBusyIds((prev) => ({ ...prev, [id]: false }));
      if (needsDownload) {
        setStartingDownloadIds((prev) => ({ ...prev, [id]: false }));
      }
    }
  };

  const handleUnload = async (id: string) => {
    setActionError(null);
    setBusyIds((prev) => ({ ...prev, [id]: true }));
    try {
      await onUnloadModel(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to unload model.');
    } finally {
      setBusyIds((prev) => ({ ...prev, [id]: false }));
    }
  };

  const handleRescan = async () => {
    setActionError(null);
    setRescanning(true);
    try {
      await onRescanOllama();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to scan Ollama directory.');
    } finally {
      setRescanning(false);
    }
  };

  const handleQuantize = async () => {
    if (!selectedGgufFile) {
      setActionError('Select a downloaded .gguf file to quantize.');
      return;
    }
    setActionError(null);
    setQuantResultMsg(null);
    setQuantizing(true);
    try {
      const result = await onQuantizeModel({
        filename: selectedGgufFile,
        targetFormat: targetQuant,
        registerInConfig: registerQuantized,
      });
      setQuantResultMsg(
        `Created ${result.outputFile} (${targetQuant})${
          result.registeredModelId ? ` · added as "${result.registeredModelId}"` : ''
        }`
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'GGUF quantization failed.');
    } finally {
      setQuantizing(false);
    }
  };

  const copySetupSnippet = async () => {
    const snippet = `brew install llama.cpp\nnpm install && npm run build && npm start`;
    try {
      await navigator.clipboard.writeText(snippet);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const activeCount =
    configuredModels.filter((m) => m.status === 'loaded').length +
    ollamaModels.filter((m) => m.status === 'loaded').length;

  return (
    <section className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      {isSandbox && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3.5">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div
                className="text-xs font-semibold"
                style={{ color: 'var(--status-warn-text)' }}
              >
                Cloud Sandbox Mode — llama-server not detected
              </div>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                Local GGUF inference and Ollama blob scanning unlock automatically when running locally with llama.cpp.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowSetupGuide((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0"
            >
              <Terminal className="h-3.5 w-3.5 shrink-0" />
              Local Setup
              {showSetupGuide ? (
                <ChevronUp className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
              )}
            </button>
          </div>

          {showSetupGuide && (
            <div className="mt-3 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-code)] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                  Run locally with llama.cpp (set LLAMA_SERVER_BIN if outside PATH)
                </span>
                <button
                  type="button"
                  onClick={copySetupSnippet}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] whitespace-nowrap shrink-0"
                >
                  {copiedCmd ? (
                    <Check
                      className="h-3 w-3"
                      style={{ color: 'var(--status-local-text)' }}
                    />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {copiedCmd ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre className="mt-2 overflow-x-auto font-mono text-xs text-[var(--text-primary)]">
                {`# macOS / Linux (Homebrew)\nbrew install llama.cpp\n\n# Start OmniRun locally\nnpm install && npm run build && npm start`}
              </pre>
            </div>
          )}
        </div>
      )}

      {actionError && (
        <div
          className="border-b px-5 py-2.5 text-xs"
          style={{
            backgroundColor: 'var(--status-err-bg)',
            borderColor: 'var(--status-err-border)',
            color: 'var(--status-err-text)',
          }}
        >
          {actionError}
        </div>
      )}

      {/* Section 1: Configured GGUF Models */}
      <div className="border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              Configured GGUF Models
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
              <span>{activeCount} active</span>
              <span aria-hidden="true">·</span>
              <span>{configuredModels.length} configured</span>
              <span aria-hidden="true">·</span>
              <span>
                {storage && storage.totalBytes > 0
                  ? `${formatSize(storage.totalBytes)} cached (${storage.fileCount} files)`
                  : '0 B cached'}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setQuantPanelOpen((v) => !v)}
              aria-expanded={quantPanelOpen}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                quantPanelOpen
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              Quantize GGUF
            </button>

            <button
              type="button"
              onClick={onBrowseHf}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0"
            >
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              Browse HF
            </button>
          </div>
        </div>
      </div>

      {quantPanelOpen && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-4 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                On-the-Fly GGUF Quantizer
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                Convert downloaded GGUF weights to Q4_K_M or Q8_0 using llama-quantize
              </div>
            </div>
            <span
              className="rounded border px-2 py-0.5 font-mono text-[10px] font-medium whitespace-nowrap"
              style={{
                backgroundColor: llamaQuantizePath
                  ? 'var(--status-local-bg)'
                  : 'var(--status-warn-bg)',
                borderColor: llamaQuantizePath
                  ? 'var(--status-local-border)'
                  : 'var(--status-warn-border)',
                color: llamaQuantizePath
                  ? 'var(--status-local-text)'
                  : 'var(--status-warn-text)',
              }}
            >
              {llamaQuantizePath ? 'llama-quantize ready' : 'llama-quantize not found'}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-12 items-end">
            <div className="sm:col-span-6">
              <label className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                Downloaded Source GGUF
              </label>
              <select
                value={selectedGgufFile}
                onChange={(e) => setSelectedGgufOverride(e.target.value)}
                disabled={quantizing || downloadableGgufs.length === 0}
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
              >
                {downloadableGgufs.length === 0 ? (
                  <option value="">No downloaded .gguf files in cache</option>
                ) : (
                  downloadableGgufs.map((file) => (
                    <option key={file.name} value={file.name}>
                      {file.name} ({formatSize(file.sizeBytes)})
                    </option>
                  ))
                )}
              </select>
            </div>

            <div className="sm:col-span-3">
              <label className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                Target Format
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {(['Q4_K_M', 'Q8_0'] as QuantizeFormat[]).map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    disabled={quantizing}
                    onClick={() => setTargetQuant(fmt)}
                    className={`rounded-lg border px-2 py-1.5 font-mono text-xs font-medium transition-colors ${
                      targetQuant === fmt
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                        : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {fmt}
                  </button>
                ))}
              </div>
            </div>

            <div className="sm:col-span-3">
              <button
                type="button"
                onClick={() => void handleQuantize()}
                disabled={quantizing || !selectedGgufFile || !llamaQuantizePath}
                title={
                  !llamaQuantizePath
                    ? 'Install llama.cpp or set LLAMA_QUANTIZE_BIN to quantize locally'
                    : 'Convert selected GGUF file'
                }
                className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap"
              >
                {quantizing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                ) : (
                  <Layers className="h-3.5 w-3.5 shrink-0" />
                )}
                {quantizing ? 'Quantizing...' : 'Convert'}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <label className="inline-flex items-center gap-2 text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={registerQuantized}
                onChange={(e) => setRegisterQuantized(e.target.checked)}
                disabled={quantizing}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              Register quantized GGUF in omnirun.yaml
            </label>

            {quantizationStatus?.status === 'running' && (
              <span className="font-mono text-[var(--accent)] tabular-nums">
                {quantizationStatus.message} ({quantizationStatus.progressPct}%)
              </span>
            )}
          </div>

          {quantResultMsg && (
            <div
              className="rounded-lg border px-3 py-2 text-xs"
              style={{
                backgroundColor: 'var(--status-local-bg)',
                borderColor: 'var(--status-local-border)',
                color: 'var(--status-local-text)',
              }}
            >
              {quantResultMsg}
            </div>
          )}
        </div>
      )}

      <div className="divide-y divide-[var(--border-subtle)]">
        {configuredModels.length === 0 ? (
          <div className="px-5 py-7 text-center text-xs text-[var(--text-muted)]">
            No Hugging Face GGUF models configured in omnirun.yaml.
          </div>
        ) : (
          configuredModels.map((model) => {
            const isLoaded = model.status === 'loaded';
            const isDownloading =
              model.status === 'downloading' || Boolean(startingDownloadIds[model.id]);
            const isCancelling = Boolean(cancellingIds[model.id]);
            const isBusy =
              Boolean(busyIds[model.id]) ||
              isDownloading ||
              model.status === 'starting';
            const totalCachedBytes =
              (model.sizeBytes ?? 0) + (model.mmprojSizeBytes ?? 0);

            return (
              <div
                key={model.id}
                className="px-5 py-3.5 hover:bg-[var(--bg-subtle)]/60 transition-colors"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-[var(--text-primary)] truncate">
                        {model.id}
                      </span>
                      {model.mmproj_file && (
                        <span
                          className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium whitespace-nowrap shrink-0"
                          style={{
                            backgroundColor: 'var(--status-cloud-bg)',
                            borderColor: 'var(--status-cloud-border)',
                            color: 'var(--status-cloud-text)',
                          }}
                        >
                          <Eye className="h-2.5 w-2.5" />
                          vision
                        </span>
                      )}
                      {model.embeddings && (
                        <span className="rounded border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] whitespace-nowrap shrink-0">
                          embed
                        </span>
                      )}
                      {isLoaded && (
                        <span
                          className="rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap shrink-0"
                          style={{
                            backgroundColor: 'var(--status-local-bg)',
                            borderColor: 'var(--status-local-border)',
                            color: 'var(--status-local-text)',
                          }}
                        >
                          LOCAL · :{model.port}
                        </span>
                      )}
                      {model.status === 'starting' && (
                        <span
                          className="font-mono text-[11px] font-medium whitespace-nowrap shrink-0"
                          style={{ color: 'var(--status-warn-text)' }}
                        >
                          Starting...
                        </span>
                      )}
                      {isDownloading && (
                        <span
                          className="font-mono text-[11px] font-medium tabular-nums whitespace-nowrap shrink-0"
                          style={{ color: 'var(--status-cloud-text)' }}
                        >
                          Downloading {model.downloadProgress}%
                          {model.bytesDownloaded > 0
                            ? ` (${formatSize(model.bytesDownloaded)}${
                                model.totalBytes ? ` / ${formatSize(model.totalBytes)}` : ''
                              })`
                            : ''}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--text-muted)]">
                      <span className="truncate font-mono text-[11px]">{model.repo}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-[11px] tabular-nums">
                        ctx {model.ctx_size}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-[11px] tabular-nums">
                        {model.downloaded ? formatSize(totalCachedBytes) : 'Not cached'}
                      </span>
                    </div>
                    {isDownloading && (
                      <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
                        <div
                          className={`h-full rounded-full transition-all duration-200 ${
                            model.downloadProgress === 0 ? 'animate-pulse' : ''
                          }`}
                          style={{
                            width: `${Math.max(model.downloadProgress, 8)}%`,
                            backgroundColor: 'var(--status-cloud-text)',
                          }}
                        />
                      </div>
                    )}
                    {model.error && (
                      <div
                        className="mt-1.5 text-xs"
                        style={{ color: 'var(--status-err-text)' }}
                      >
                        {model.error}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {model.downloaded && !isLoaded && (
                      confirmDeleteId === model.id ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => void handleDeleteCache(model.id)}
                            disabled={isBusy}
                            className="rounded-md border px-2 py-1 text-[11px] font-medium transition-colors whitespace-nowrap"
                            style={{
                              backgroundColor: 'var(--status-err-bg)',
                              borderColor: 'var(--status-err-border)',
                              color: 'var(--status-err-text)',
                            }}
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedGgufOverride(model.file);
                              setQuantPanelOpen(true);
                            }}
                            disabled={isBusy || quantizing}
                            title={`Quantize ${model.file} to Q4_K_M or Q8_0`}
                            aria-label={`Quantize ${model.id}`}
                            className="inline-flex items-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-muted)] hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45 transition-colors"
                          >
                            <Layers className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(model.id)}
                            disabled={isBusy}
                            title="Delete cached GGUF file(s)"
                            aria-label={`Delete cached files for ${model.id}`}
                            className="inline-flex items-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45 transition-colors"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )
                    )}

                    {isDownloading ? (
                      <button
                        type="button"
                        onClick={() => void handleCancelDownload(model.id)}
                        disabled={isCancelling}
                        title="Stop Hugging Face download and clean up partial file"
                        aria-label={`Stop download for ${model.id}`}
                        className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--status-err-bg)',
                          borderColor: 'var(--status-err-border)',
                          color: 'var(--status-err-text)',
                        }}
                      >
                        {isCancelling ? (
                          <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                        ) : (
                          <Square className="h-3 w-3 shrink-0" />
                        )}
                        {isCancelling ? 'Stopping' : 'Stop'}
                      </button>
                    ) : (
                      <>
                        {!model.downloaded && !isLoaded && (
                          <button
                            type="button"
                            onClick={() => void handleDownload(model.id)}
                            disabled={isSandbox || isBusy}
                            title={
                              isSandbox
                                ? 'Available when running locally with llama-server'
                                : 'Pre-download GGUF to ~/.omnirun/models'
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
                          >
                            <Download className="h-3.5 w-3.5 shrink-0" />
                          </button>
                        )}

                        {isLoaded ? (
                          <button
                            type="button"
                            onClick={() => void handleUnload(model.id)}
                            disabled={isBusy}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                          >
                            <Square
                              className="h-3 w-3 shrink-0"
                              style={{ color: 'var(--status-err-text)' }}
                            />
                            Unload
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleLoad(model.id)}
                            disabled={isSandbox || isBusy}
                            title={
                              isSandbox
                                ? 'Available when running locally with llama-server'
                                : 'Download (if needed) and start llama-server'
                            }
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
                          >
                            {isBusy ? (
                              <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                            ) : (
                              <Play
                                className="h-3 w-3 shrink-0"
                                style={{ color: 'var(--status-local-text)' }}
                              />
                            )}
                            {model.status === 'starting' ? 'Booting' : 'Load'}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Section 2: Detected Local Models (Imported from Ollama) */}
      <div className="flex items-center justify-between gap-2 border-t border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3.5">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-[var(--text-primary)] truncate">
            Detected Local Models (Imported from Ollama)
          </h2>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            Zero-daemon SHA-256 blob discovery via native llama-server
          </p>
        </div>
        <button
          type="button"
          onClick={handleRescan}
          disabled={rescanning}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`h-3 w-3 shrink-0 ${rescanning ? 'animate-spin' : ''}`} />
          Rescan
        </button>
      </div>

      <div className="divide-y divide-[var(--border-subtle)]">
        {ollamaModels.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-5 py-7 text-center">
            <HardDrive className="h-4 w-4 text-[var(--text-muted)]" />
            <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
              {isSandbox
                ? 'Ollama blob scanning activates in Local Mode.'
                : 'No Ollama model blobs detected in ~/.ollama/models.'}
            </p>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              OmniRun reads manifests directly from disk without running the Ollama daemon.
            </p>
          </div>
        ) : (
          ollamaModels.map((model) => {
            const isLoaded = model.status === 'loaded';
            const isBusy = Boolean(busyIds[model.id]) || model.status === 'starting';

            return (
              <div
                key={model.id}
                className="px-5 py-3.5 hover:bg-[var(--bg-subtle)]/60 transition-colors"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-[var(--text-primary)] truncate">
                        {model.id}
                      </span>
                      {isLoaded && (
                        <span
                          className="rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap shrink-0"
                          style={{
                            backgroundColor: 'var(--status-local-bg)',
                            borderColor: 'var(--status-local-border)',
                            color: 'var(--status-local-text)',
                          }}
                        >
                          LOCAL · :{model.port}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-2 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                      <span>{formatSize(model.sizeBytes)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="truncate">{model.digest.slice(0, 19)}</span>
                    </div>
                    {model.error && (
                      <div
                        className="mt-1 text-xs"
                        style={{ color: 'var(--status-err-text)' }}
                      >
                        {model.error}
                      </div>
                    )}
                  </div>

                  <div className="shrink-0">
                    {isLoaded ? (
                      <button
                        type="button"
                        onClick={() => void handleUnload(model.id)}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0"
                      >
                        <Square
                          className="h-3 w-3 shrink-0"
                          style={{ color: 'var(--status-err-text)' }}
                        />
                        Unload
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleLoad(model.id)}
                        disabled={isSandbox || isBusy}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                        ) : (
                          <Play
                            className="h-3 w-3 shrink-0"
                            style={{ color: 'var(--status-local-text)' }}
                          />
                        )}
                        Load
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
