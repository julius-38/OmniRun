'use client';

import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Eye,
  HardDrive,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import type {
  ConfiguredModelState,
  OllamaModelInfo,
  RuntimeMode,
  StorageBreakdown,
} from '@/lib/types';

interface ModelManagerProps {
  runtimeMode: RuntimeMode;
  configuredModels: ConfiguredModelState[];
  ollamaModels: OllamaModelInfo[];
  storage: StorageBreakdown | null;
  onBrowseHf: () => void;
  onDownloadModel: (id: string) => Promise<void>;
  onDeleteCache: (id: string) => Promise<void>;
  onLoadModel: (id: string) => Promise<void>;
  onUnloadModel: (id: string) => Promise<void>;
  onRescanOllama: () => Promise<void>;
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
  onBrowseHf,
  onDownloadModel,
  onDeleteCache,
  onLoadModel,
  onUnloadModel,
  onRescanOllama,
}: ModelManagerProps) {
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showSetupGuide, setShowSetupGuide] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const isSandbox = runtimeMode === 'cloud-sandbox';

  const handleDownload = async (id: string) => {
    setActionError(null);
    setBusyIds((prev) => ({ ...prev, [id]: true }));
    try {
      await onDownloadModel(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to download model.');
    } finally {
      setBusyIds((prev) => ({ ...prev, [id]: false }));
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
    setBusyIds((prev) => ({ ...prev, [id]: true }));
    try {
      await onLoadModel(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to load model.');
    } finally {
      setBusyIds((prev) => ({ ...prev, [id]: false }));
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
    <section className="rounded-lg border border-[#1E1E24] bg-[#111114]">
      {isSandbox && (
        <div className="border-b border-[#1E1E24] bg-[#141418] px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-amber-300">
                Cloud Sandbox Mode — llama-server not detected
              </div>
              <p className="mt-0.5 text-xs text-[#A1A1AA]">
                Local GGUF inference and Ollama blob scanning unlock automatically when running locally with llama.cpp.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowSetupGuide((v) => !v)}
              className="inline-flex items-center gap-1 rounded border border-[#27272F] bg-[#18181D] px-2.5 py-1 text-xs font-medium text-[#FAFAFA] hover:bg-[#222229] whitespace-nowrap shrink-0"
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
            <div className="mt-3 rounded border border-[#27272F] bg-[#09090B] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[#A1A1AA]">
                  Run locally with llama.cpp (set LLAMA_SERVER_BIN if outside PATH)
                </span>
                <button
                  type="button"
                  onClick={copySetupSnippet}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[#A1A1AA] hover:text-[#FAFAFA] whitespace-nowrap shrink-0"
                >
                  {copiedCmd ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                  {copiedCmd ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre className="mt-2 overflow-x-auto font-mono text-xs text-[#E4E4E7]">
                {`# macOS / Linux (Homebrew)\nbrew install llama.cpp\n\n# Start OmniRun locally\nnpm install && npm run build && npm start`}
              </pre>
            </div>
          )}
        </div>
      )}

      {actionError && (
        <div className="border-b border-red-500/20 bg-red-500/10 px-4 py-2 text-xs text-red-300">
          {actionError}
        </div>
      )}

      {/* Section 1: Configured GGUF Models */}
      <div className="px-4 py-3 border-b border-[#1E1E24]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-[#FAFAFA]">
              Configured GGUF Models
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-[#71717A] tabular-nums">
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

          <button
            type="button"
            onClick={onBrowseHf}
            className="inline-flex items-center gap-1.5 rounded border border-[#27272F] bg-[#18181D] px-2.5 py-1.5 text-xs font-medium text-[#FAFAFA] hover:border-[#6366F1]/60 hover:bg-[#1E1E28] whitespace-nowrap shrink-0"
          >
            <Search className="h-3 w-3 text-[#6366F1] shrink-0" />
            Browse HF
          </button>
        </div>
      </div>

      <div className="divide-y divide-[#1E1E24]">
        {configuredModels.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-[#71717A]">
            No Hugging Face GGUF models configured in omnirun.yaml.
          </div>
        ) : (
          configuredModels.map((model) => {
            const isLoaded = model.status === 'loaded';
            const isBusy =
              Boolean(busyIds[model.id]) ||
              model.status === 'downloading' ||
              model.status === 'starting';
            const totalCachedBytes =
              (model.sizeBytes ?? 0) + (model.mmprojSizeBytes ?? 0);

            return (
              <div key={model.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-[#FAFAFA] truncate">
                        {model.id}
                      </span>
                      {model.mmproj_file && (
                        <span className="inline-flex items-center gap-1 rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-sky-300 whitespace-nowrap shrink-0">
                          <Eye className="h-2.5 w-2.5" />
                          vision
                        </span>
                      )}
                      {model.embeddings && (
                        <span className="rounded border border-[#27272F] bg-[#18181D] px-1.5 py-0.5 font-mono text-[10px] text-[#A1A1AA] whitespace-nowrap shrink-0">
                          embed
                        </span>
                      )}
                      {isLoaded && (
                        <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-400 whitespace-nowrap shrink-0">
                          LOCAL · :{model.port}
                        </span>
                      )}
                      {model.status === 'starting' && (
                        <span className="font-mono text-[11px] text-amber-300 whitespace-nowrap shrink-0">
                          Starting...
                        </span>
                      )}
                      {model.status === 'downloading' && (
                        <span className="font-mono text-[11px] text-sky-400 tabular-nums whitespace-nowrap shrink-0">
                          Downloading {model.downloadProgress}%
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#71717A]">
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
                    {model.status === 'downloading' && (
                      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#1E1E24]">
                        <div
                          className="h-full rounded-full bg-sky-500 transition-all duration-200"
                          style={{ width: `${model.downloadProgress}%` }}
                        />
                      </div>
                    )}
                    {model.error && (
                      <div className="mt-1.5 text-xs text-red-400">{model.error}</div>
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
                            className="rounded border border-red-500/40 bg-red-500/15 px-2 py-1 text-[11px] font-medium text-red-300 hover:bg-red-500/25 whitespace-nowrap"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="rounded border border-[#27272F] bg-[#16161B] px-2 py-1 text-[11px] text-[#A1A1AA] hover:text-[#FAFAFA]"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(model.id)}
                          disabled={isBusy}
                          title="Delete cached GGUF file(s)"
                          aria-label={`Delete cached files for ${model.id}`}
                          className="inline-flex items-center rounded border border-[#27272F] bg-[#16161B] p-1.5 text-[#71717A] hover:border-red-500/40 hover:text-red-400 disabled:opacity-45"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )
                    )}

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
                        className="inline-flex items-center gap-1 rounded border border-[#27272F] bg-[#16161B] px-2 py-1.5 text-xs font-medium text-[#A1A1AA] hover:text-[#FAFAFA] disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
                      >
                        <Download className="h-3 w-3 shrink-0" />
                      </button>
                    )}

                    {isLoaded ? (
                      <button
                        type="button"
                        onClick={() => void handleUnload(model.id)}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1.5 rounded border border-[#27272F] bg-[#18181D] px-2.5 py-1.5 text-xs font-medium text-[#FAFAFA] hover:bg-[#22222A] disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        <Square className="h-3 w-3 text-red-400 shrink-0" />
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
                        className="inline-flex items-center gap-1.5 rounded border border-[#27272F] bg-[#18181D] px-2.5 py-1.5 text-xs font-medium text-[#FAFAFA] hover:border-[#6366F1]/60 hover:bg-[#1E1E28] disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                        ) : (
                          <Play className="h-3 w-3 text-emerald-400 shrink-0" />
                        )}
                        {model.status === 'downloading'
                          ? 'Downloading'
                          : model.status === 'starting'
                            ? 'Booting'
                            : 'Load'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Section 2: Detected Local Models (Imported from Ollama) */}
      <div className="flex items-center justify-between gap-2 border-t border-b border-[#1E1E24] bg-[#0E0E11] px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-[#FAFAFA] truncate">
            Detected Local Models (Imported from Ollama)
          </h2>
          <p className="text-[11px] text-[#71717A]">
            Zero-daemon SHA-256 blob discovery via native llama-server
          </p>
        </div>
        <button
          type="button"
          onClick={handleRescan}
          disabled={rescanning}
          className="inline-flex items-center gap-1.5 rounded border border-[#27272F] bg-[#18181D] px-2.5 py-1.5 text-xs font-medium text-[#FAFAFA] hover:bg-[#22222A] disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`h-3 w-3 shrink-0 ${rescanning ? 'animate-spin' : ''}`} />
          Rescan
        </button>
      </div>

      <div className="divide-y divide-[#1E1E24]">
        {ollamaModels.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-4 py-6 text-center">
            <HardDrive className="h-4 w-4 text-[#52525B]" />
            <p className="mt-2 text-xs text-[#A1A1AA]">
              {isSandbox
                ? 'Ollama blob scanning activates in Local Mode.'
                : 'No Ollama model blobs detected in ~/.ollama/models.'}
            </p>
            <p className="mt-0.5 text-[11px] text-[#71717A]">
              OmniRun reads manifests directly from disk without running the Ollama daemon.
            </p>
          </div>
        ) : (
          ollamaModels.map((model) => {
            const isLoaded = model.status === 'loaded';
            const isBusy = Boolean(busyIds[model.id]) || model.status === 'starting';

            return (
              <div key={model.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-[#FAFAFA] truncate">
                        {model.id}
                      </span>
                      {isLoaded && (
                        <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-400 whitespace-nowrap shrink-0">
                          LOCAL · :{model.port}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-2 font-mono text-[11px] text-[#71717A] tabular-nums">
                      <span>{formatSize(model.sizeBytes)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="truncate">{model.digest.slice(0, 19)}</span>
                    </div>
                    {model.error && (
                      <div className="mt-1 text-xs text-red-400">{model.error}</div>
                    )}
                  </div>

                  <div className="shrink-0">
                    {isLoaded ? (
                      <button
                        type="button"
                        onClick={() => void handleUnload(model.id)}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1.5 rounded border border-[#27272F] bg-[#18181D] px-2.5 py-1.5 text-xs font-medium text-[#FAFAFA] hover:bg-[#22222A] whitespace-nowrap shrink-0"
                      >
                        <Square className="h-3 w-3 text-red-400 shrink-0" />
                        Unload
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleLoad(model.id)}
                        disabled={isSandbox || isBusy}
                        className="inline-flex items-center gap-1.5 rounded border border-[#27272F] bg-[#18181D] px-2.5 py-1.5 text-xs font-medium text-[#FAFAFA] hover:border-[#6366F1]/60 hover:bg-[#1E1E28] disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                        ) : (
                          <Play className="h-3 w-3 text-emerald-400 shrink-0" />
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
