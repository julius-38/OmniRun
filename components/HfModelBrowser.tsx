'use client';

import { Check, Eye, Loader2, Plus, Search, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { HfModelFile, HfRepoSummary, OmniRunConfig } from '@/lib/types';

interface HfModelBrowserProps {
  open: boolean;
  onClose: () => void;
  onAdded: () => void;
}

const PRESET_QUERIES = ['Llama-3.2', 'Qwen2.5-Coder', 'Qwen2.5-VL', 'nomic-embed'];

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

function suggestModelId(repo: string, filename: string): string {
  const repoPart = repo.split('/').pop() || 'local-model';
  const cleanRepo = repoPart
    .replace(/-GGUF$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  const quantMatch = /(q[2-8]_[a-z0-9_]+|iq[1-4]_[a-z0-9_]+)/i.exec(filename);
  const quant = quantMatch ? `-${quantMatch[1].toLowerCase()}` : '';
  return `${cleanRepo}${quant}`.slice(0, 48);
}

export function HfModelBrowser({ open, onClose, onAdded }: HfModelBrowserProps) {
  const [query, setQuery] = useState('Qwen2.5');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [repos, setRepos] = useState<HfRepoSummary[]>([]);

  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [files, setFiles] = useState<HfModelFile[]>([]);

  const [selectedQuant, setSelectedQuant] = useState<string>('');
  const [selectedMmproj, setSelectedMmproj] = useState<string>('');
  const [modelId, setModelId] = useState('');
  const [ctxSize, setCtxSize] = useState(4096);
  const [embeddings, setEmbeddings] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  const runSearch = async (searchTerm: string) => {
    setSearching(true);
    setSearchError(null);
    try {
      const res = await fetch(`/api/hf/search?q=${encodeURIComponent(searchTerm)}`);
      const data = (await res.json()) as { repos?: HfRepoSummary[]; error?: string };
      if (!res.ok) throw new Error(data.error || 'Search failed.');
      setRepos(data.repos ?? []);
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Hugging Face search failed.');
    } finally {
      setSearching(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    let active = true;
    fetch(`/api/hf/search?q=${encodeURIComponent('Qwen2.5')}`)
      .then(async (res) => {
        const data = (await res.json()) as { repos?: HfRepoSummary[]; error?: string };
        if (!res.ok) throw new Error(data.error || 'Search failed.');
        return data.repos ?? [];
      })
      .then((items) => {
        if (active) setRepos(items);
      })
      .catch((err) => {
        if (active) {
          setSearchError(err instanceof Error ? err.message : 'Search failed.');
        }
      });
    return () => {
      active = false;
    };
  }, [open]);

  const loadRepoFiles = async (repoId: string) => {
    setSelectedRepo(repoId);
    setLoadingFiles(true);
    setFilesError(null);
    setSaveMessage(null);
    try {
      const res = await fetch(`/api/hf/files?repo=${encodeURIComponent(repoId)}`);
      const data = (await res.json()) as { files?: HfModelFile[]; error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to load files.');
      const all = data.files ?? [];
      setFiles(all);

      const mainFiles = all.filter((f) => !f.isMmproj);
      const preferred =
        mainFiles.find((f) => f.quantLabel === 'Q4_K_M') ?? mainFiles[0];
      const mmproj = all.find((f) => f.isMmproj);

      setSelectedQuant(preferred?.filename ?? '');
      setSelectedMmproj(mmproj?.filename ?? '');
      setModelId(preferred ? suggestModelId(repoId, preferred.filename) : '');
      setEmbeddings(repoId.toLowerCase().includes('embed'));
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : 'Failed to list files.');
      setFiles([]);
    } finally {
      setLoadingFiles(false);
    }
  };

  const handleAddModel = async () => {
    if (!selectedRepo || !selectedQuant || !modelId.trim()) return;
    setSaving(true);
    setFilesError(null);
    setSaveMessage(null);
    try {
      const cfgRes = await fetch('/api/config');
      const cfgData = (await cfgRes.json()) as { config: OmniRunConfig; error?: string };
      if (!cfgRes.ok) throw new Error(cfgData.error || 'Failed to read omnirun.yaml.');

      const cleanId = modelId.trim();
      const filtered = cfgData.config.models.filter((m) => m.id !== cleanId);
      const nextConfig: OmniRunConfig = {
        ...cfgData.config,
        models: [
          ...filtered,
          {
            id: cleanId,
            repo: selectedRepo,
            file: selectedQuant,
            ...(selectedMmproj ? { mmproj_file: selectedMmproj } : {}),
            ...(embeddings ? { embeddings: true } : {}),
            n_gpu_layers: -1,
            ctx_size: ctxSize,
            system_prompt: selectedMmproj
              ? 'You are a helpful local multimodal vision assistant.'
              : 'You are a helpful local AI assistant.',
          },
        ],
      };

      const saveRes = await fetch('/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: nextConfig }),
      });
      const saveData = (await saveRes.json()) as { error?: string };
      if (!saveRes.ok) throw new Error(saveData.error || 'Failed to update omnirun.yaml.');

      setSaveMessage(`Added "${cleanId}" to omnirun.yaml`);
      onAdded();
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : 'Failed to add model.');
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  const mainQuants = files.filter((f) => !f.isMmproj);
  const mmprojFiles = files.filter((f) => f.isMmproj);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Browse Hugging Face GGUF Models"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-[#27272F] bg-[#111114]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#1E1E24] px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-[#FAFAFA]">
              Hugging Face GGUF Browser
            </h2>
            <p className="text-xs text-[#71717A]">
              Search quantized GGUF repositories, pair vision --mmproj projectors, and add to omnirun.yaml
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Hugging Face browser"
            className="rounded p-1.5 text-[#A1A1AA] hover:bg-[#1E1E24] hover:text-[#FAFAFA]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Search bar */}
        <div className="border-b border-[#1E1E24] bg-[#0D0D10] px-4 py-3 space-y-2.5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runSearch(query);
            }}
            className="flex gap-2"
          >
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#71717A]" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search Hugging Face GGUF models (e.g. Qwen2.5-VL, Llama-3.2, nomic-embed)..."
                className="w-full rounded border border-[#27272F] bg-[#16161B] py-1.5 pl-8 pr-3 text-xs text-[#FAFAFA] placeholder:text-[#71717A] focus:border-[#6366F1] focus:outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={searching}
              className="inline-flex items-center gap-1.5 rounded bg-[#6366F1] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#5558E6] disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {searching && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Search
            </button>
          </form>

          <div className="flex flex-wrap items-center gap-1.5">
            {PRESET_QUERIES.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  setQuery(preset);
                  void runSearch(preset);
                }}
                className="rounded border border-[#27272F] bg-[#16161B] px-2 py-0.5 font-mono text-[11px] text-[#A1A1AA] hover:border-[#6366F1]/50 hover:text-[#FAFAFA]"
              >
                {preset}
              </button>
            ))}
          </div>
        </div>

        {/* Body split */}
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[#1E1E24] md:grid-cols-12 md:divide-x md:divide-y-0">
          {/* Left: Repo results */}
          <div className="md:col-span-5 overflow-y-auto divide-y divide-[#1E1E24]">
            {searchError && (
              <div className="p-4 text-xs text-red-400">{searchError}</div>
            )}
            {repos.length === 0 && !searching ? (
              <div className="p-6 text-center text-xs text-[#71717A]">
                No GGUF repositories found for &ldquo;{query}&rdquo;.
              </div>
            ) : (
              repos.map((repo) => {
                const isSelected = selectedRepo === repo.id;
                return (
                  <button
                    key={repo.id}
                    type="button"
                    onClick={() => void loadRepoFiles(repo.id)}
                    className={`w-full px-4 py-3 text-left transition-colors ${
                      isSelected ? 'bg-[#1A1A22]' : 'hover:bg-[#16161B]'
                    }`}
                  >
                    <div className="font-mono text-xs font-semibold text-[#FAFAFA] truncate">
                      {repo.id}
                    </div>
                    <div className="mt-1 flex items-center gap-2 font-mono text-[11px] text-[#71717A] tabular-nums">
                      <span>{repo.downloads.toLocaleString()} downloads</span>
                      <span aria-hidden="true">·</span>
                      <span>{repo.likes.toLocaleString()} likes</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Right: Quantization & mmproj picker */}
          <div className="md:col-span-7 overflow-y-auto p-4">
            {!selectedRepo ? (
              <div className="flex h-full min-h-[240px] items-center justify-center text-center text-xs text-[#71717A]">
                Select a repository on the left to inspect available GGUF quantizations.
              </div>
            ) : loadingFiles ? (
              <div className="flex h-48 items-center justify-center gap-2 text-xs text-[#A1A1AA]">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading GGUF files from {selectedRepo}...
              </div>
            ) : (
              <div className="space-y-4">
                <div>
                  <div className="font-mono text-xs font-semibold text-[#FAFAFA]">
                    {selectedRepo}
                  </div>
                  {filesError && (
                    <div className="mt-2 rounded border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                      {filesError}
                    </div>
                  )}
                  {saveMessage && (
                    <div className="mt-2 flex items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                      <Check className="h-3.5 w-3.5" />
                      {saveMessage}
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#A1A1AA]">
                    Select Quantization (.gguf)
                  </label>
                  <div className="mt-1.5 max-h-44 divide-y divide-[#1E1E24] overflow-y-auto rounded border border-[#1E1E24] bg-[#0B0B0E]">
                    {mainQuants.length === 0 ? (
                      <div className="p-3 text-xs text-[#71717A]">
                        No top-level .gguf files found in this repo.
                      </div>
                    ) : (
                      mainQuants.map((file) => {
                        const checked = selectedQuant === file.filename;
                        return (
                          <button
                            key={file.filename}
                            type="button"
                            onClick={() => {
                              setSelectedQuant(file.filename);
                              setModelId(suggestModelId(selectedRepo, file.filename));
                            }}
                            className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors ${
                              checked ? 'bg-[#6366F1]/15 text-[#FAFAFA]' : 'text-[#D4D4D8] hover:bg-[#16161B]'
                            }`}
                          >
                            <span className="truncate font-mono text-[11px]">
                              {file.filename}
                            </span>
                            <span className="font-mono text-[11px] text-[#71717A] tabular-nums whitespace-nowrap shrink-0">
                              {file.quantLabel ? `${file.quantLabel} · ` : ''}
                              {formatBytes(file.sizeBytes)}
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>

                {mmprojFiles.length > 0 && (
                  <div>
                    <label
                      htmlFor="hf-mmproj-select"
                      className="flex items-center gap-1.5 text-xs font-medium text-emerald-400"
                    >
                      <Eye className="h-3.5 w-3.5" />
                      Vision Projector Detected (--mmproj)
                    </label>
                    <select
                      id="hf-mmproj-select"
                      value={selectedMmproj}
                      onChange={(e) => setSelectedMmproj(e.target.value)}
                      className="mt-1.5 w-full rounded border border-[#27272F] bg-[#16161B] px-2.5 py-1.5 font-mono text-xs text-[#FAFAFA] focus:border-[#6366F1] focus:outline-none"
                    >
                      <option value="">None (text-only)</option>
                      {mmprojFiles.map((mm) => (
                        <option key={mm.filename} value={mm.filename}>
                          {mm.filename} ({formatBytes(mm.sizeBytes)})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="hf-model-id"
                      className="block text-xs font-medium text-[#A1A1AA]"
                    >
                      OmniRun Model ID
                    </label>
                    <input
                      id="hf-model-id"
                      type="text"
                      value={modelId}
                      onChange={(e) => setModelId(e.target.value)}
                      className="mt-1 w-full rounded border border-[#27272F] bg-[#16161B] px-2.5 py-1.5 font-mono text-xs text-[#FAFAFA] focus:border-[#6366F1] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="hf-ctx-size"
                      className="block text-xs font-medium text-[#A1A1AA]"
                    >
                      Context Window (ctx)
                    </label>
                    <input
                      id="hf-ctx-size"
                      type="number"
                      min={256}
                      step={512}
                      value={ctxSize}
                      onChange={(e) => setCtxSize(Number(e.target.value) || 4096)}
                      className="mt-1 w-full rounded border border-[#27272F] bg-[#16161B] px-2.5 py-1.5 font-mono text-xs text-[#FAFAFA] tabular-nums focus:border-[#6366F1] focus:outline-none"
                    />
                  </div>
                </div>

                <label className="flex items-center gap-2 text-xs text-[#A1A1AA]">
                  <input
                    type="checkbox"
                    checked={embeddings}
                    onChange={(e) => setEmbeddings(e.target.checked)}
                    className="rounded border-[#27272F] bg-[#16161B] accent-[#6366F1]"
                  />
                  Enable OpenAI /v1/embeddings (--embeddings)
                </label>

                <div className="flex justify-end pt-2">
                  <button
                    type="button"
                    onClick={handleAddModel}
                    disabled={!selectedQuant || !modelId.trim() || saving}
                    className="inline-flex items-center gap-1.5 rounded bg-[#6366F1] px-4 py-2 text-xs font-medium text-white hover:bg-[#5558E6] disabled:opacity-45 whitespace-nowrap"
                  >
                    {saving ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    Add to omnirun.yaml
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
