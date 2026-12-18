'use client';

import {
  Activity,
  AlertTriangle,
  Archive,
  Bug,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  DatabaseBackup,
  FileCheck2,
  GitBranch,
  HardDrive,
  Layers,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Wrench,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { authFetch } from '@/lib/authClient';
import type {
  ConfigValidationReport,
  ModelMigrationReport,
  OpsOverviewPayload,
  SecurityUserView,
  StructuredLogEntry,
  UpdateCheckResult,
} from '@/lib/types';

type OpsSubTab = 'lifecycle' | 'observability' | 'dr' | 'releases';

interface OpsStudioProps {
  currentUser: SecurityUserView | null;
  onConfigOrModelsChanged: () => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function formatDurationSec(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m ${seconds % 60}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function OpsStudio({ currentUser, onConfigOrModelsChanged }: OpsStudioProps) {
  const [subTab, setSubTab] = useState<OpsSubTab>('lifecycle');
  const [overview, setOverview] = useState<OpsOverviewPayload | null>(null);
  const [compatReport, setCompatReport] = useState<ModelMigrationReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Observability state
  const [logLevelFilter, setLogLevelFilter] = useState<'all' | StructuredLogEntry['level']>('all');
  const [prometheusText, setPrometheusText] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // DR & Validation state
  const [backupLabel, setBackupLabel] = useState('');
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [validationReport, setValidationReport] = useState<ConfigValidationReport | null>(null);
  const [validatingConfig, setValidatingConfig] = useState(false);
  const [migratingModels, setMigratingModels] = useState(false);

  // Updates & Crashes state
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);

  const isAdmin = !currentUser || currentUser.role === 'admin';

  const loadOpsData = useCallback(async () => {
    setError(null);
    try {
      const [ovRes, compRes] = await Promise.all([
        authFetch('/api/ops/overview'),
        authFetch('/api/ops/compatibility'),
      ]);
      if (!ovRes.ok) {
        const body = (await ovRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Operations overview failed (${ovRes.status})`);
      }
      const ovData = (await ovRes.json()) as OpsOverviewPayload;
      setOverview(ovData);
      if (ovData.updateCheck) {
        setUpdateResult(ovData.updateCheck);
      }
      if (compRes.ok) {
        setCompatReport((await compRes.json()) as ModelMigrationReport);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load operations telemetry.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadOpsData();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadOpsData]);

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1600);
  };

  const handleLoadPrometheus = async () => {
    setError(null);
    try {
      const res = await authFetch('/api/metrics');
      if (!res.ok) throw new Error(`Failed to fetch /api/metrics (${res.status})`);
      setPrometheusText(await res.text());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read Prometheus metrics.');
    }
  };

  const handleAckAlert = async (alertId: string) => {
    setError(null);
    try {
      const res = await authFetch(`/api/ops/alerts/${encodeURIComponent(alertId)}/ack`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error('Failed to acknowledge alert.');
      setNotice('Alert acknowledged.');
      await loadOpsData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to acknowledge alert.');
    }
  };

  const handleCreateBackup = async () => {
    setCreatingBackup(true);
    setError(null);
    setNotice(null);
    try {
      const res = await authFetch('/api/ops/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: backupLabel.trim() || 'Manual snapshot' }),
      });
      const data = (await res.json()) as { error?: string; backup?: { id: string } };
      if (!res.ok) throw new Error(data.error || 'Backup creation failed.');
      setBackupLabel('');
      setNotice(`Created verified backup ${data.backup?.id ?? ''}.`);
      await loadOpsData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup creation failed.');
    } finally {
      setCreatingBackup(false);
    }
  };

  const handleRestoreBackup = async (backupId: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await authFetch(`/api/ops/backups/${encodeURIComponent(backupId)}/restore`, {
        method: 'POST',
      });
      const data = (await res.json()) as {
        error?: string;
        restoredFiles?: string[];
        preRestoreBackupId?: string | null;
      };
      if (!res.ok) throw new Error(data.error || 'Backup restore failed.');
      setConfirmRestoreId(null);
      setNotice(
        `Restored ${(data.restoredFiles ?? []).join(', ')}${
          data.preRestoreBackupId ? ` (pre-restore snapshot: ${data.preRestoreBackupId})` : ''
        }.`
      );
      onConfigOrModelsChanged();
      await loadOpsData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Restore failed.');
    }
  };

  const handleDeleteBackup = async (backupId: string) => {
    setError(null);
    try {
      const res = await authFetch(`/api/ops/backups/${encodeURIComponent(backupId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Delete backup failed.');
      setNotice(`Deleted backup ${backupId}.`);
      await loadOpsData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete backup failed.');
    }
  };

  const handleValidateConfig = async () => {
    setValidatingConfig(true);
    setError(null);
    try {
      const res = await authFetch('/api/ops/config/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json()) as ConfigValidationReport & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Validation failed.');
      setValidationReport(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Config validation failed.');
    } finally {
      setValidatingConfig(false);
    }
  };

  const handleMigrateConfig = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await authFetch('/api/ops/config/migrate', { method: 'POST' });
      const data = (await res.json()) as {
        error?: string;
        fromVersion?: number;
        toVersion?: number;
        changes?: string[];
      };
      if (!res.ok) throw new Error(data.error || 'Migration failed.');
      setNotice(
        `Configuration normalized to schema v${data.toVersion ?? 2} (${
          data.changes?.length ?? 0
        } update(s)).`
      );
      onConfigOrModelsChanged();
      await handleValidateConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Config migration failed.');
    }
  };

  const handleMigrateModels = async () => {
    setMigratingModels(true);
    setError(null);
    setNotice(null);
    try {
      const res = await authFetch('/api/ops/models/migrate', { method: 'POST' });
      const data = (await res.json()) as ModelMigrationReport & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Model cache migration failed.');
      setCompatReport(data);
      setNotice(
        `Scanned ${data.scannedFiles} GGUF model(s); migrated/indexed ${data.migratedLegacyFiles.length} file(s).`
      );
      onConfigOrModelsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Model migration failed.');
    } finally {
      setMigratingModels(false);
    }
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdates(true);
    setError(null);
    try {
      const res = await authFetch('/api/ops/updates');
      const data = (await res.json()) as UpdateCheckResult & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Update check failed.');
      setUpdateResult(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update check failed.');
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleRecordDiagnostic = async () => {
    setError(null);
    try {
      const res = await authFetch('/api/ops/crashes/diagnostic', { method: 'POST' });
      if (!res.ok) throw new Error('Failed to record diagnostic snapshot.');
      setNotice('Sanitized diagnostic report saved to ~/.omnirun/crashes.');
      await loadOpsData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record diagnostic snapshot.');
    }
  };

  const unackedAlerts = (overview?.alerts ?? []).filter((a) => !a.acknowledged).length;
  const filteredLogs = (overview?.logs ?? []).filter(
    (entry) => logLevelFilter === 'all' || entry.level === logLevelFilter
  );

  return (
    <div className="space-y-5">
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
        <div>
          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
            <span>OmniRun</span>
            <span>/</span>
            <span className="text-[var(--text-primary)] font-medium">Production Operations</span>
          </div>
          <h1 className="mt-1 text-xl font-semibold tracking-tight text-[var(--text-primary)]">
            Lifecycle, Observability &amp; Release Operations
          </h1>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1">
            {(
              [
                { id: 'lifecycle', label: 'Lifecycle & Hardware', icon: Layers },
                {
                  id: 'observability',
                  label: unackedAlerts > 0 ? `Observability (${unackedAlerts})` : 'Observability',
                  icon: Activity,
                },
                { id: 'dr', label: 'Backups & Config DR', icon: DatabaseBackup },
                { id: 'releases', label: 'Releases & Crashes', icon: GitBranch },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSubTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    subTab === tab.id
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-subtle)]'
                      : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  {tab.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => void loadOpsData()}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div
          className="flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5 text-xs"
          style={{
            backgroundColor: 'var(--status-err-bg)',
            borderColor: 'var(--status-err-border)',
            color: 'var(--status-err-text)',
          }}
        >
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="underline shrink-0">
            Dismiss
          </button>
        </div>
      )}

      {notice && (
        <div
          className="flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5 text-xs"
          style={{
            backgroundColor: 'var(--status-local-bg)',
            borderColor: 'var(--status-local-border)',
            color: 'var(--status-local-text)',
          }}
        >
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="underline shrink-0">
            Dismiss
          </button>
        </div>
      )}

      {/* SUB-TAB 1: LIFECYCLE, SCHEDULER & HARDWARE MATRIX */}
      {subTab === 'lifecycle' && (
        <div className="space-y-5">
          {/* Scheduler & Queue Summary Strip */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                Concurrent Models
              </div>
              <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-[var(--text-primary)]">
                {overview?.scheduler.loadedModelsCount ?? 0}
                <span className="text-sm font-normal text-[var(--text-muted)]">
                  /{overview?.scheduler.maxConcurrentModels ?? 2}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                LRU eviction: {overview?.scheduler.autoEvictLru ? 'Enabled' : 'Disabled'}
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                VRAM Allocated / Budget
              </div>
              <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-[var(--text-primary)]">
                {((overview?.scheduler.vramAllocatedMb ?? 0) / 1024).toFixed(1)}
                <span className="text-sm font-normal text-[var(--text-muted)]">
                  {' '}
                  / {((overview?.scheduler.vramBudgetMb ?? 0) / 1024).toFixed(1)} GB
                </span>
              </div>
              <div className="mt-1 text-[11px] text-[var(--text-muted)] tabular-nums">
                Reserve: {overview?.scheduler.vramReserveMb ?? 1024} MB
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                Queue &amp; Backpressure
              </div>
              <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-[var(--text-primary)]">
                {overview?.scheduler.queue.totalActive ?? 0}
                <span className="text-sm font-normal text-[var(--text-muted)]">
                  {' '}
                  act · {overview?.scheduler.queue.totalQueued ?? 0}/
                  {overview?.scheduler.queue.maxQueueDepth ?? 32} q
                </span>
              </div>
              <div className="mt-1 text-[11px] text-[var(--text-muted)] tabular-nums">
                Rejected (503): {overview?.scheduler.queue.totalRejected ?? 0}
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                Auto-Recovery &amp; Evictions
              </div>
              <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-[var(--text-primary)]">
                {overview?.scheduler.totalRestarts ?? 0}
                <span className="text-sm font-normal text-[var(--text-muted)]">
                  {' '}
                  restarts · {overview?.scheduler.evictionsCount ?? 0} evict
                </span>
              </div>
              <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                Health monitor active
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                llama.cpp Runtime Build
              </div>
              <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-[var(--text-primary)]">
                {overview?.llamaVersion.buildNumber
                  ? `b${overview.llamaVersion.buildNumber}`
                  : overview?.llamaVersion.available
                  ? 'Detected'
                  : 'Sandbox'}
              </div>
              <div className="mt-1 text-[11px] text-[var(--text-muted)] truncate">
                Min recommended: b{overview?.llamaVersion.minSupportedBuild ?? 3500}
              </div>
            </div>
          </div>

          {/* Hardware Compatibility Matrix (CPU, NVIDIA, AMD, Intel, Apple Silicon) */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-[var(--accent)]" />
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Hardware Compatibility Matrix
                </h2>
              </div>
              <div className="font-mono text-xs text-[var(--text-muted)]">
                {overview?.hardwareMatrix.platform}/{overview?.hardwareMatrix.arch} · Preferred:{' '}
                <span className="text-[var(--text-primary)] uppercase">
                  {overview?.hardwareMatrix.preferredBackend ?? 'cpu'}
                </span>
                {overview?.hardwareMatrix.simdFeatures.length
                  ? ` · SIMD: ${overview.hardwareMatrix.simdFeatures.join(', ')}`
                  : ''}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                    <th className="px-4 py-2.5 font-medium">Hardware Target</th>
                    <th className="px-4 py-2.5 font-medium">Backend</th>
                    <th className="px-4 py-2.5 font-medium">Status</th>
                    <th className="px-4 py-2.5 font-medium">Detected Capabilities</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(overview?.hardwareMatrix.supportedTargets ?? []).map((row) => (
                    <tr key={row.target} className="hover:bg-[var(--bg-hover)]">
                      <td className="px-4 py-2.5 font-medium text-[var(--text-primary)]">
                        {row.target}
                      </td>
                      <td className="px-4 py-2.5 font-mono uppercase text-[var(--text-secondary)]">
                        {row.backend}
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className="font-medium capitalize"
                          style={{
                            color:
                              row.status === 'active'
                                ? 'var(--status-local-text)'
                                : row.status === 'available'
                                ? 'var(--accent-ink)'
                                : 'var(--text-muted)',
                          }}
                        >
                          {row.status === 'active'
                            ? 'Active Primary'
                            : row.status === 'available'
                            ? 'Available'
                            : 'Not Present'}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-[var(--text-secondary)]">{row.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* GGUF Model Compatibility & Cache Migration */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
              <div className="flex items-center gap-2">
                <HardDrive className="h-4 w-4 text-[var(--accent)]" />
                <div>
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    GGUF Compatibility &amp; Model Cache Migration
                  </h2>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Inspects binary GGUF headers (v1–v3), SHA-256 integrity sidecars, resumable
                    .part files, and llama.cpp build compatibility.
                  </p>
                </div>
              </div>

              {isAdmin && (
                <button
                  type="button"
                  disabled={migratingModels}
                  onClick={() => void handleMigrateModels()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-white hover:opacity-95 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Wrench className="h-3.5 w-3.5" />
                  {migratingModels ? 'Scanning...' : 'Migrate & Index Cache'}
                </button>
              )}
            </div>

            {compatReport?.llamaVersion.upgradeAdvice && (
              <div
                className="border-b border-[var(--border-subtle)] px-4 py-2.5 text-xs"
                style={{
                  backgroundColor: 'var(--status-warn-bg)',
                  color: 'var(--status-warn-text)',
                }}
              >
                {compatReport.llamaVersion.upgradeAdvice}
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                    <th className="px-4 py-2.5 font-medium">Model ID</th>
                    <th className="px-4 py-2.5 font-medium">GGUF File</th>
                    <th className="px-4 py-2.5 font-medium">Header / Arch</th>
                    <th className="px-4 py-2.5 font-medium text-right">Est. VRAM</th>
                    <th className="px-4 py-2.5 font-medium">Compatibility</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(compatReport?.models ?? []).map((m) => (
                    <tr key={m.modelId} className="hover:bg-[var(--bg-hover)]">
                      <td className="px-4 py-2.5 font-mono font-medium text-[var(--text-primary)]">
                        {m.modelId}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[var(--text-secondary)]">
                        {m.file}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[var(--text-secondary)]">
                        {!m.downloaded
                          ? 'Not downloaded'
                          : m.compatibility?.validHeader
                          ? `GGUF v${m.compatibility.ggufVersion} · ${
                              m.compatibility.architecture ?? 'unknown'
                            } · ${m.compatibility.quantization ?? 'custom'}`
                          : 'Invalid header'}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-right tabular-nums text-[var(--text-secondary)]">
                        {m.compatibility
                          ? `${(m.compatibility.estimatedVramMb / 1024).toFixed(2)} GB`
                          : '—'}
                      </td>
                      <td className="px-4 py-2.5">
                        {!m.downloaded ? (
                          <span className="text-[var(--text-muted)]">Pending download</span>
                        ) : m.compatibility?.compatible ? (
                          <span
                            className="inline-flex items-center gap-1 font-medium"
                            style={{ color: 'var(--status-local-text)' }}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Compatible (b{m.compatibility.minLlamaBuild}+)
                          </span>
                        ) : (
                          <span
                            className="inline-flex items-center gap-1 font-medium"
                            style={{ color: 'var(--status-warn-text)' }}
                          >
                            <AlertTriangle className="h-3.5 w-3.5" />
                            {m.compatibility?.warnings[0] ?? 'Needs migration'}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                  {(compatReport?.models ?? []).length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-[var(--text-muted)]">
                        No models configured in omnirun.yaml yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {(compatReport?.resumablePartials ?? []).length > 0 && (
              <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5 text-xs text-[var(--text-secondary)]">
                Resumable partial downloads detected:{' '}
                {compatReport?.resumablePartials
                  .map((p) => `${p.filename} (${formatBytes(p.bytesDownloaded)})`)
                  .join(', ')}
              </div>
            )}
          </section>
        </div>
      )}

      {/* SUB-TAB 2: OBSERVABILITY, PROMETHEUS METRICS, TRACES & ALERTS */}
      {subTab === 'observability' && (
        <div className="space-y-5">
          {/* Metrics KPI Strip */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
            {[
              {
                label: 'Process Uptime',
                value: formatDurationSec(overview?.metrics.uptimeSeconds ?? 0),
              },
              {
                label: 'HTTP Requests',
                value: String(overview?.metrics.httpRequestsTotal ?? 0),
              },
              {
                label: 'HTTP 5xx Errors',
                value: String(overview?.metrics.httpErrors5xxTotal ?? 0),
              },
              {
                label: 'Avg / p95 Latency',
                value: `${overview?.metrics.avgLatencyMs ?? 0} / ${
                  overview?.metrics.p95LatencyMs ?? 0
                } ms`,
              },
              {
                label: 'Inference Tokens',
                value: (overview?.metrics.inferenceTokensTotal ?? 0).toLocaleString(),
              },
              {
                label: 'In-Flight Requests',
                value: String(overview?.metrics.inFlightHttpRequests ?? 0),
              },
            ].map((item) => (
              <div
                key={item.label}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
              >
                <div className="text-[11px] font-medium text-[var(--text-muted)]">
                  {item.label}
                </div>
                <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-[var(--text-primary)]">
                  {item.value}
                </div>
              </div>
            ))}
          </div>

          {/* Probes & Prometheus Scrape Bar */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Health Probes &amp; Prometheus Metrics Endpoint
                </h2>
                <p className="text-xs text-[var(--text-muted)]">
                  Kubernetes liveness/readiness probes and Prometheus exposition format for Grafana
                  scraping.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleLoadPrometheus()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] whitespace-nowrap shrink-0"
              >
                <Activity className="h-3.5 w-3.5" />
                Inspect /api/metrics
              </button>
            </div>

            <div className="grid gap-2 md:grid-cols-3">
              {[
                { key: 'healthz', label: 'Liveness Probe', path: 'GET /api/healthz' },
                { key: 'readyz', label: 'Readiness Probe (Drain-Aware)', path: 'GET /api/readyz' },
                { key: 'metrics', label: 'Prometheus Scrape', path: 'GET /api/metrics' },
              ].map((ep) => (
                <div
                  key={ep.key}
                  className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="text-[11px] text-[var(--text-muted)]">{ep.label}</div>
                    <div className="font-mono text-xs text-[var(--text-primary)] truncate">
                      {ep.path}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText(ep.key, ep.path.replace('GET ', ''))}
                    className="ml-2 rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    title="Copy endpoint path"
                  >
                    {copiedKey === ep.key ? (
                      <Check className="h-3.5 w-3.5 text-[var(--accent)]" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              ))}
            </div>

            {prometheusText && (
              <pre className="max-h-56 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 font-mono text-[11px] text-[var(--text-secondary)]">
                {prometheusText}
              </pre>
            )}
          </section>

          {/* Active Alerts */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-[var(--accent)]" />
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Operational Alerts ({overview?.alerts.length ?? 0})
                </h2>
              </div>
              <span className="text-[11px] text-[var(--text-muted)]">
                Optional webhook: OMNIRUN_ALERT_WEBHOOK_URL
              </span>
            </div>

            {(overview?.alerts.length ?? 0) === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">
                All operational health checks are nominal. No active alerts.
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {(overview?.alerts ?? []).map((alert) => (
                  <div
                    key={alert.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                  >
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className="font-mono text-[11px] font-semibold uppercase"
                          style={{
                            color:
                              alert.severity === 'critical'
                                ? 'var(--status-err-text)'
                                : 'var(--status-warn-text)',
                          }}
                        >
                          [{alert.severity}]
                        </span>
                        <span className="font-semibold text-[var(--text-primary)]">
                          {alert.title}
                        </span>
                        <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                          ×{alert.count}
                        </span>
                      </div>
                      <p className="text-[var(--text-secondary)]">{alert.message}</p>
                    </div>
                    {alert.acknowledged ? (
                      <span className="text-[11px] text-[var(--text-muted)]">
                        Acked by {alert.acknowledgedBy}
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleAckAlert(alert.id)}
                        className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        Acknowledge
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Distributed Traces & Structured Logs */}
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
              <div className="border-b border-[var(--border-subtle)] px-4 py-3">
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Recent Distributed Trace Spans
                </h2>
              </div>
              <div className="max-h-80 overflow-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                      <th className="px-3 py-2 font-medium">Trace</th>
                      <th className="px-3 py-2 font-medium">Span</th>
                      <th className="px-3 py-2 font-medium text-right">Duration</th>
                      <th className="px-3 py-2 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {(overview?.traces ?? []).slice(0, 30).map((span) => (
                      <tr key={span.spanId} className="hover:bg-[var(--bg-hover)]">
                        <td className="px-3 py-2 font-mono text-[11px] text-[var(--text-muted)]">
                          {span.traceId.slice(0, 10)}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-[var(--text-primary)] truncate max-w-[200px]">
                          {span.name}
                        </td>
                        <td className="px-3 py-2 font-mono text-right tabular-nums text-[var(--text-secondary)]">
                          {span.durationMs.toFixed(1)} ms
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className="font-mono text-[11px] uppercase"
                            style={{
                              color:
                                span.status === 'ok'
                                  ? 'var(--status-local-text)'
                                  : 'var(--status-err-text)',
                            }}
                          >
                            {span.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-2.5">
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Structured System Logs
                </h2>
                <div className="flex items-center gap-1">
                  {(['all', 'info', 'warn', 'error'] as const).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => setLogLevelFilter(lvl)}
                      className={`rounded px-2 py-0.5 text-[11px] font-medium uppercase ${
                        logLevelFilter === lvl
                          ? 'bg-[var(--accent)] text-white'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {lvl}
                    </button>
                  ))}
                </div>
              </div>
              <div className="max-h-80 overflow-auto divide-y divide-[var(--border-subtle)] font-mono text-[11px]">
                {filteredLogs.slice(0, 50).map((entry) => (
                  <div key={entry.id} className="px-3 py-2 space-y-0.5">
                    <div className="flex items-center justify-between gap-2 text-[var(--text-muted)]">
                      <span>
                        <span
                          className="uppercase font-semibold mr-2"
                          style={{
                            color:
                              entry.level === 'error'
                                ? 'var(--status-err-text)'
                                : entry.level === 'warn'
                                ? 'var(--status-warn-text)'
                                : 'var(--status-local-text)',
                          }}
                        >
                          {entry.level}
                        </span>
                        [{entry.component}]
                      </span>
                      <span className="tabular-nums">
                        {new Date(entry.timestamp).toLocaleTimeString()}
                      </span>
                    </div>
                    <div className="text-[var(--text-primary)] break-words">{entry.message}</div>
                  </div>
                ))}
                {filteredLogs.length === 0 && (
                  <div className="px-4 py-6 text-center text-[var(--text-muted)]">
                    No log entries match this filter.
                  </div>
                )}
              </div>
            </section>
          </div>
        </div>
      )}

      {/* SUB-TAB 3: BACKUPS, DISASTER RECOVERY & CONFIG VALIDATION */}
      {subTab === 'dr' && (
        <div className="space-y-5">
          {/* Verified Backups */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
              <div className="flex items-center gap-2">
                <Archive className="h-4 w-4 text-[var(--accent)]" />
                <div>
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Atomic Verified Backups &amp; Disaster Recovery
                  </h2>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Snapshots omnirun.yaml, encrypted security/vault store, and benchmark history
                    with SHA-256 integrity validation before restore.
                  </p>
                </div>
              </div>

              {isAdmin && (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={backupLabel}
                    onChange={(e) => setBackupLabel(e.target.value)}
                    placeholder="Snapshot label (optional)"
                    className="h-8 w-52 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                  />
                  <button
                    type="button"
                    disabled={creatingBackup}
                    onClick={() => void handleCreateBackup()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-white hover:opacity-95 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <DatabaseBackup className="h-3.5 w-3.5" />
                    {creatingBackup ? 'Creating...' : 'Create Backup'}
                  </button>
                </div>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                    <th className="px-4 py-2.5 font-medium">Snapshot</th>
                    <th className="px-4 py-2.5 font-medium">Included State</th>
                    <th className="px-4 py-2.5 font-medium">Integrity</th>
                    <th className="px-4 py-2.5 font-medium text-right">Size</th>
                    <th className="px-4 py-2.5 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(overview?.backups ?? []).map((bkp) => (
                    <tr key={bkp.id} className="hover:bg-[var(--bg-hover)]">
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-[var(--text-primary)]">{bkp.label}</div>
                        <div className="font-mono text-[11px] text-[var(--text-muted)]">
                          {bkp.id} · {new Date(bkp.createdAt).toLocaleString()}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                        {bkp.includedFiles.join(', ')}
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className="inline-flex items-center gap-1 font-mono text-[11px]"
                          style={{
                            color: bkp.verified
                              ? 'var(--status-local-text)'
                              : 'var(--status-err-text)',
                          }}
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          {bkp.verified ? bkp.sha256.slice(0, 12) : 'Checksum mismatch'}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-right tabular-nums text-[var(--text-secondary)]">
                        {formatBytes(bkp.sizeBytes)}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        {isAdmin && (
                          <div className="inline-flex items-center gap-1.5">
                            {confirmRestoreId === bkp.id ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void handleRestoreBackup(bkp.id)}
                                  className="rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white"
                                >
                                  Confirm Restore
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmRestoreId(null)}
                                  className="rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-muted)]"
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={!bkp.verified}
                                  onClick={() => setConfirmRestoreId(bkp.id)}
                                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                  Restore
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteBackup(bkp.id)}
                                  className="rounded-md border border-[var(--border-subtle)] p-1 text-[var(--text-muted)] hover:text-[var(--status-err-text)]"
                                  title="Delete backup"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                  {(overview?.backups ?? []).length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-[var(--text-muted)]">
                        No backups stored yet. Create a verified snapshot before upgrades or schema
                        changes.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Config Dry-Run Validation & Schema Migration */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FileCheck2 className="h-4 w-4 text-[var(--accent)]" />
                <div>
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Configuration Validation &amp; Schema Migration
                  </h2>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Dry-run validates omnirun.yaml and previews schema migrations (v1 → v2 runtime
                    scheduler block) without mutating disk.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={validatingConfig}
                  onClick={() => void handleValidateConfig()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <FileCheck2 className="h-3.5 w-3.5" />
                  {validatingConfig ? 'Validating...' : 'Dry-Run Validate'}
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => void handleMigrateConfig()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-white hover:opacity-95"
                  >
                    Apply Schema v2 Migration
                  </button>
                )}
              </div>
            </div>

            {validationReport && (
              <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span
                    className="font-semibold"
                    style={{
                      color: validationReport.valid
                        ? 'var(--status-local-text)'
                        : 'var(--status-err-text)',
                    }}
                  >
                    {validationReport.valid ? 'Configuration Valid' : 'Validation Errors Detected'}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    Schema v{validationReport.fromVersion} → v{validationReport.toVersion}
                  </span>
                </div>
                {validationReport.errors.map((e, i) => (
                  <div key={i} style={{ color: 'var(--status-err-text)' }}>
                    • {e}
                  </div>
                ))}
                {validationReport.migrationChanges.map((c, i) => (
                  <div key={i} className="text-[var(--text-primary)]">
                    → {c}
                  </div>
                ))}
                {validationReport.warnings.map((w, i) => (
                  <div key={i} style={{ color: 'var(--status-warn-text)' }}>
                    ! {w}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* SUB-TAB 4: RELEASES, INSTALLERS & CRASH REPORTS */}
      {subTab === 'releases' && (
        <div className="space-y-5">
          {/* Update Checker & Signed Releases */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Signed Releases &amp; Automated Updates
                </h2>
                <p className="text-xs text-[var(--text-muted)]">
                  Running OmniRun{' '}
                  <span className="font-mono text-[var(--text-primary)]">
                    v{overview?.appVersion ?? '0.1.0'}
                  </span>{' '}
                  on Node.js{' '}
                  <span className="font-mono text-[var(--text-primary)]">
                    {overview?.nodeVersion ?? ''}
                  </span>
                </p>
              </div>
              <button
                type="button"
                disabled={checkingUpdates}
                onClick={() => void handleCheckUpdates()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-white hover:opacity-95 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdates ? 'animate-spin' : ''}`} />
                {checkingUpdates ? 'Checking...' : 'Check for Updates'}
              </button>
            </div>

            {updateResult && (
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-xs space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--text-primary)]">
                    {updateResult.message}
                  </span>
                  <span className="font-mono text-[11px] uppercase text-[var(--text-muted)]">
                    Signature: {updateResult.signatureStatus}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  Checked at {new Date(updateResult.checkedAt).toLocaleString()}
                </div>
              </div>
            )}

            <div className="grid gap-2 md:grid-cols-3 pt-1">
              {[
                {
                  key: 'docker',
                  label: 'Docker Compose (Production)',
                  cmd: 'docker compose up -d --build',
                },
                {
                  key: 'install-unix',
                  label: 'macOS / Linux Installer',
                  cmd: 'bash scripts/install.sh',
                },
                {
                  key: 'install-win',
                  label: 'Windows PowerShell Installer',
                  cmd: 'powershell -ExecutionPolicy Bypass -File scripts\\install.ps1',
                },
              ].map((item) => (
                <div
                  key={item.key}
                  className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="text-[11px] text-[var(--text-muted)]">{item.label}</div>
                    <div className="font-mono text-[11px] text-[var(--text-primary)] truncate">
                      {item.cmd}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText(item.key, item.cmd)}
                    className="ml-2 rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    title="Copy command"
                  >
                    {copiedKey === item.key ? (
                      <Check className="h-3.5 w-3.5 text-[var(--accent)]" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              ))}
            </div>
          </section>

          {/* Crash Reports & Diagnostics */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
              <div className="flex items-center gap-2">
                <Bug className="h-4 w-4 text-[var(--accent)]" />
                <div>
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Sanitized Crash Reports ({overview?.crashes.length ?? 0})
                  </h2>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Captured locally in ~/.omnirun/crashes with credentials automatically redacted.
                  </p>
                </div>
              </div>

              {isAdmin && (
                <button
                  type="button"
                  onClick={() => void handleRecordDiagnostic()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  Record Diagnostic Snapshot
                </button>
              )}
            </div>

            {(overview?.crashes.length ?? 0) === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">
                No crash reports recorded.
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {(overview?.crashes ?? []).map((crash) => (
                  <div key={crash.id} className="px-4 py-3 text-xs space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-[var(--status-err-text)]">
                          [{crash.kind}]
                        </span>
                        <span className="font-medium text-[var(--text-primary)]">
                          {crash.name}: {crash.message}
                        </span>
                      </div>
                      <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                        {new Date(crash.timestamp).toLocaleString()} · v{crash.appVersion} (
                        {crash.platform}/{crash.arch})
                      </span>
                    </div>
                    <pre className="max-h-28 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 font-mono text-[11px] text-[var(--text-muted)]">
                      {crash.stackPreview}
                    </pre>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
