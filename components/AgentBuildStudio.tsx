'use client';

import {
  Bot,
  CheckCircle2,
  Eye,
  FileCode2,
  FolderPlus,
  Loader2,
  Play,
  Send,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type {
  BuildRunInfo,
  BuildStepInfo,
  WorkspaceFileInfo,
  WorkspaceSummary,
} from '@/lib/types';
import { authFetch, subscribeAuthSse } from '@/lib/authClient';

interface AgentBuildStudioProps {
  runtimeMode: 'local' | 'cloud-sandbox';
}

const STEP_ICON_COLOR: Record<BuildStepInfo['type'], string> = {
  write: 'var(--status-local-text)',
  append: 'var(--status-local-text)',
  read: 'var(--text-secondary)',
  list: 'var(--text-secondary)',
  correction: 'var(--status-warn-text)',
  salvage: 'var(--status-cloud-text)',
  final: 'var(--accent)',
  error: 'var(--status-err-text)',
  info: 'var(--text-muted)',
};

const STEP_LABEL: Record<BuildStepInfo['type'], string> = {
  write: 'WRITE',
  append: 'APPEND',
  read: 'SELF-CHECK',
  list: 'LIST',
  correction: 'CORRECTION',
  salvage: 'SALVAGE',
  final: 'DONE',
  error: 'ERROR',
  info: 'INFO',
};

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '';
  const kb = bytes / 1024;
  if (kb >= 1024) return `${(kb / 1024).toFixed(1)} KB`;
  if (kb >= 1) return `${kb.toFixed(0)} KB`;
  return `${bytes} B`;
}

export function AgentBuildStudio({ runtimeMode }: AgentBuildStudioProps) {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [files, setFiles] = useState<WorkspaceFileInfo[]>([]);
  const [selectedFile, setSelectedFile] = useState<{ path: string; content: string } | null>(
    null
  );
  const [newName, setNewName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [fixPrompt, setFixPrompt] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState('');
  const [maxSteps, setMaxSteps] = useState(10);
  const [run, setRun] = useState<BuildRunInfo | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [previewKey, setPreviewKey] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const running = run?.status === 'running';

  const refreshWorkspaces = useCallback(async () => {
    try {
      const res = await authFetch('/api/workspaces', { cache: 'no-store' });
      const data = (await res.json()) as { workspaces?: WorkspaceSummary[] };
      setWorkspaces(data.workspaces ?? []);
      return data.workspaces ?? [];
    } catch {
      return [];
    }
  }, []);

  const refreshFiles = useCallback(async (wsId: string) => {
    try {
      const res = await authFetch(`/api/workspaces/${encodeURIComponent(wsId)}/files`, {
        cache: 'no-store',
      });
      const data = (await res.json()) as { files?: WorkspaceFileInfo[] };
      setFiles(data.files ?? []);
    } catch {
      setFiles([]);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time workspace load and default selection
    void refreshWorkspaces().then((list) => {
      if (list.length > 0) setActiveId((prev) => prev ?? list[0].id);
    });
    void (async () => {
      try {
        const res = await authFetch('/api/telemetry', { cache: 'no-store' });
        const data = (await res.json()) as {
          configuredModels?: Array<{ id: string }>;
          ollamaModels?: Array<{ id: string }>;
        };
        const ids: string[] = [
          ...(data.ollamaModels?.map((m) => m.id) ?? []),
          ...(data.configuredModels?.map((m) => m.id) ?? []),
        ];
        setModels(ids);
        setModel((prev) => {
          if (prev && ids.includes(prev)) return prev;
          const builder = ids.find((id) => id.toLowerCase().includes('builder'));
          if (builder) return builder;
          const qwen = ids.find((id) => id.toLowerCase().includes('qwen'));
          return qwen ?? ids[0] ?? '';
        });
      } catch {
        // ignore
      }
    })();
  }, [refreshWorkspaces]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loading files for the active workspace is intentional here
    if (activeId) void refreshFiles(activeId);
    setSelectedFile(null);
    setConfirmDelete(false);
  }, [activeId, refreshFiles]);

  // ---- LIVE build steps over SSE: watch the model build, zero polling ----
  useEffect(() => {
    if (!running) return;
    const runId = run?.id;
    if (!runId) return;

    const bumpPreview = () => {
      setPreviewKey((k) => k + 1);
      if (activeId) void refreshFiles(activeId);
    };

    let unsub: (() => void) | null = null;

    unsub = subscribeAuthSse(
      `/api/buildrun/${encodeURIComponent(runId)}/events`,
      {
        onEvent: (_eventName, raw) => {
          try {
            const data = JSON.parse(raw) as {
              type: 'snapshot' | 'step' | 'done';
              step?: BuildStepInfo;
              run?: BuildRunInfo;
            };
            if (data.type === 'snapshot' && data.run) {
              setRun(data.run);
            } else if (data.type === 'step' && data.step) {
              const step = data.step;
              setRun((prev) =>
                prev && !prev.steps.some((s) => s.n === step.n)
                  ? { ...prev, steps: [...prev.steps, step] }
                  : prev
              );
              if (
                step.type === 'write' ||
                step.type === 'append' ||
                step.type === 'salvage'
              ) {
                bumpPreview();
              }
            } else if (data.type === 'done' && data.run) {
              setRun(data.run);
              bumpPreview();
              unsub?.();
            }
          } catch {
            // ignore malformed events
          }
        },
        onError: () => {
          // stream dropped (e.g. server restart): lib auto-reconnects; if the
          // run already finished on the server, stop listening via one sync.
          void (async () => {
            try {
              const res = await authFetch(
                `/api/buildrun/${encodeURIComponent(runId)}`,
                { cache: 'no-store' }
              );
              if (!res.ok) return;
              const data = (await res.json()) as { run?: BuildRunInfo };
              if (data.run && data.run.status !== 'running') {
                setRun(data.run);
                unsub?.();
              }
            } catch {
              // ignore
            }
          })();
        },
      }
    );

    return () => {
      unsub?.();
    };
  }, [running, run?.id, activeId, refreshFiles]);

  const handleCreateWorkspace = async () => {
    setActionError(null);
    const name = newName.trim() || prompt.trim().slice(0, 40) || 'build';
    try {
      const res = await authFetch('/api/workspaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = (await res.json()) as { workspace?: WorkspaceSummary; error?: string };
      if (!res.ok || !data.workspace) {
        throw new Error(data.error || 'Failed to create workspace.');
      }
      setNewName('');
      await refreshWorkspaces();
      setActiveId(data.workspace.id);
      setRun(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to create workspace.');
    }
  };

  const startBuild = async (instruction: string, isFix: boolean) => {
    setActionError(null);
    setRunError(null);
    if (!activeId) {
      setActionError('Create or select a workspace first.');
      return;
    }
    if (!instruction.trim() || !model) return;
    setStarting(true);
    try {
      const res = await authFetch(
        `/api/workspaces/${encodeURIComponent(activeId)}/build`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: isFix
              ? `Fix or improve the existing build: ${instruction.trim()}`
              : instruction.trim(),
            model,
            maxSteps,
          }),
        }
      );
      const data = (await res.json()) as { runId?: string; run?: BuildRunInfo; error?: string };
      if (!res.ok || !data.run) {
        throw new Error(data.error || 'Failed to start build.');
      }
      setRun(data.run);
      setPreviewKey((k) => k + 1);
      if (!isFix) setPrompt('');
      else setFixPrompt('');
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Failed to start build.');
    } finally {
      setStarting(false);
    }
  };

  const handleDeleteWorkspace = async () => {
    if (!activeId) return;
    setActionError(null);
    try {
      const res = await authFetch(`/api/workspaces/${encodeURIComponent(activeId)}`, {
        method: 'DELETE',
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to delete workspace.');
      setRun(null);
      const list = await refreshWorkspaces();
      setActiveId(list[0]?.id ?? null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete workspace.');
    }
  };

  const openFile = async (p: string) => {
    if (!activeId) return;
    try {
      const res = await authFetch(
        `/api/workspaces/${encodeURIComponent(activeId)}/file?p=${encodeURIComponent(p)}`,
        { cache: 'no-store' }
      );
      const data = (await res.json()) as { content?: string; error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to read file.');
      setSelectedFile({ path: p, content: data.content ?? '' });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to read file.');
    }
  };

  const previewFile =
    files.find((f) => f.path === 'index.html' || f.path === 'index.htm') ??
    files.find((f) => /\.html?$/i.test(f.path)) ??
    null;
  const previewUrl =
    activeId && previewFile
      ? `/api/workspaces/${encodeURIComponent(activeId)}/raw/${encodeURIComponent(
          previewFile.path
        )}?v=${previewKey}`
      : '';

  return (
    <div className="space-y-5">
      {/* Top bar: workspace + model + controls */}
      <section className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <Bot className="h-4 w-4 shrink-0 text-[var(--accent)]" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              Agent Build Studio
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              The model builds websites, diagrams &amp; tools here - steps stream live, files
              appear in the preview as they are written, and you can send fixes
            </p>
          </div>
          {runtimeMode !== 'local' && (
            <span
              className="rounded border px-2 py-1 font-mono text-[10px] font-semibold"
              style={{
                backgroundColor: 'var(--status-warn-bg)',
                borderColor: 'var(--status-warn-border)',
                color: 'var(--status-warn-text)',
              }}
            >
              NEEDS LOCAL MODE
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-end gap-3 px-5 py-3.5">
          <div className="min-w-[200px] flex-1">
            <label className="block text-[11px] font-medium text-[var(--text-secondary)]">
              Workspace
            </label>
            <div className="mt-1 flex gap-1.5">
              <select
                value={activeId ?? ''}
                onChange={(e) => {
                  setActiveId(e.target.value || null);
                  setRun(null);
                }}
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                {workspaces.length === 0 && <option value="">(none)</option>}
                {workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name} ({ws.fileCount} files)
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="new name..."
                className="w-32 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => void handleCreateWorkspace()}
                title="Create workspace"
                className="inline-flex items-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-2 text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)] transition-colors shrink-0"
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </button>
              {activeId && (
                <button
                  type="button"
                  onClick={() => {
                    if (confirmDelete) void handleDeleteWorkspace();
                    else setConfirmDelete(true);
                  }}
                  title={confirmDelete ? 'Click again to confirm delete' : 'Delete workspace'}
                  className="inline-flex items-center rounded-lg border p-2 transition-colors shrink-0"
                  style={
                    confirmDelete
                      ? {
                          backgroundColor: 'var(--status-err-bg)',
                          borderColor: 'var(--status-err-border)',
                          color: 'var(--status-err-text)',
                        }
                      : {
                          borderColor: 'var(--border-strong)',
                          color: 'var(--text-muted)',
                        }
                  }
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="min-w-[180px]">
            <label className="block text-[11px] font-medium text-[var(--text-secondary)]">
              Builder model
            </label>
            <select
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            >
              {models.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-[var(--text-secondary)]">
              Max steps
            </label>
            <input
              type="number"
              min={2}
              max={24}
              value={maxSteps}
              onChange={(e) => setMaxSteps(Number(e.target.value) || 10)}
              className="mt-1 w-20 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-2 font-mono text-xs text-[var(--text-primary)] tabular-nums focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
        </div>

        {actionError && (
          <div
            className="border-t px-5 py-2.5 text-xs"
            style={{
              backgroundColor: 'var(--status-err-bg)',
              color: 'var(--status-err-text)',
            }}
          >
            {actionError}
          </div>
        )}
      </section>

      {/* Task + run log | preview */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left column: task, files, run log */}
        <div className="space-y-5 lg:col-span-5">
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <label className="block text-xs font-semibold text-[var(--text-primary)]">
              What should it build?
            </label>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={3}
              placeholder="e.g. an interactive diagram of how my 8 agents chain together: architect -> builder -> tester -> fixer, with hover info and clickable steps"
              className="mt-2 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
            <div className="mt-2.5 flex items-center justify-between gap-2">
              <span className="text-[11px] text-[var(--text-muted)]">
                Files land in data/workspaces/ on disk
              </span>
              <button
                type="button"
                onClick={() => void startBuild(prompt, false)}
                disabled={starting || running || !prompt.trim() || !model || runtimeMode !== 'local'}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
              >
                {starting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
                Build
              </button>
            </div>
          </section>

          {/* Run log (live via SSE) */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-2.5">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                Build log (live)
              </span>
              {running && (
                <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--status-cloud-text)]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  working...
                </span>
              )}
              {run?.status === 'done' && (
                <span
                  className="inline-flex items-center gap-1 font-mono text-[11px]"
                  style={{ color: 'var(--status-local-text)' }}
                >
                  <CheckCircle2 className="h-3 w-3" />
                  finished
                </span>
              )}
              {run?.status === 'error' && (
                <span
                  className="inline-flex items-center gap-1 font-mono text-[11px]"
                  style={{ color: 'var(--status-err-text)' }}
                >
                  <TriangleAlert className="h-3 w-3" />
                  error
                </span>
              )}
            </div>
            <div className="max-h-64 overflow-y-auto px-4 py-2">
              {!run && (
                <p className="py-3 text-xs text-[var(--text-muted)]">
                  No build yet. Give a task above - every step the model takes streams in here
                  live.
                </p>
              )}
              {run?.steps.map((step) => (
                <div key={step.n} className="flex items-start gap-2 border-b border-[var(--border-subtle)] py-1.5 last:border-0">
                  <span
                    className="mt-0.5 shrink-0 font-mono text-[10px] font-semibold"
                    style={{ color: STEP_ICON_COLOR[step.type] }}
                  >
                    {STEP_LABEL[step.type]}
                  </span>
                  <span className="min-w-0 flex-1 break-words font-mono text-[11px] text-[var(--text-secondary)]">
                    {step.detail}
                  </span>
                </div>
              ))}
              {run?.status === 'error' && run.error && (
                <div
                  className="mt-1 rounded-lg border px-3 py-2 text-[11px]"
                  style={{
                    backgroundColor: 'var(--status-err-bg)',
                    borderColor: 'var(--status-err-border)',
                    color: 'var(--status-err-text)',
                  }}
                >
                  {run.error}
                </div>
              )}
            </div>
          </section>

          {/* Files */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-2.5">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                Files ({files.length})
              </span>
              {activeId && (
                <button
                  type="button"
                  onClick={() => void refreshFiles(activeId)}
                  className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  refresh
                </button>
              )}
            </div>
            <div className="max-h-48 overflow-y-auto px-4 py-1">
              {files.length === 0 ? (
                <p className="py-3 text-xs text-[var(--text-muted)]">
                  Empty - the build will create files here.
                </p>
              ) : (
                files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => void openFile(f.path)}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                      selectedFile?.path === f.path
                        ? 'bg-[var(--accent-soft)]'
                        : 'hover:bg-[var(--bg-hover)]/60'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <FileCode2 className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                      <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                        {f.path}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                      {formatBytes(f.sizeBytes)}
                    </span>
                  </button>
                ))
              )}
            </div>
            {selectedFile && (
              <div className="border-t border-[var(--border-subtle)] p-3">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                    {selectedFile.path}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    {selectedFile.content.length} chars
                  </span>
                </div>
                <pre className="max-h-56 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                  {selectedFile.content.slice(0, 20000)}
                </pre>
              </div>
            )}
          </section>
        </div>

        {/* Right column: live preview */}
        <div className="lg:col-span-7">
          <section className="flex h-full min-h-[540px] flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-2.5">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <Eye className="h-3.5 w-3.5 text-[var(--accent)]" />
                Live preview
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPreviewKey((k) => k + 1)}
                  className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  reload
                </button>
                {previewUrl && (
                  <a
                    href={previewUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    open
                  </a>
                )}
              </div>
            </div>
            <div className="min-h-0 flex-1 bg-white">
              {previewUrl ? (
                <iframe
                  key={previewKey}
                  src={previewUrl}
                  title="Workspace preview"
                  sandbox="allow-scripts allow-forms allow-same-origin"
                  className="h-full min-h-[500px] w-full border-0"
                />
              ) : (
                <div className="flex h-full items-center justify-center px-6 text-center text-xs text-[var(--text-muted)]">
                  Select or create a workspace - the preview shows the build as each file is
                  written.
                </div>
              )}
            </div>
            {activeId && (
              <div className="flex items-center gap-2 border-t border-[var(--border-subtle)] px-4 py-2.5">
                <input
                  type="text"
                  value={fixPrompt}
                  onChange={(e) => setFixPrompt(e.target.value)}
                  placeholder={
                    running ? 'building... wait for finish' : 'Tell the model what to fix or add...'
                  }
                  disabled={running}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !running) void startBuild(fixPrompt, true);
                  }}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
                />
                <button
                  type="button"
                  onClick={() => void startBuild(fixPrompt, true)}
                  disabled={running || !fixPrompt.trim() || !model}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] disabled:cursor-not-allowed disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
                >
                  <Send className="h-3 w-3" />
                  Fix
                </button>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
