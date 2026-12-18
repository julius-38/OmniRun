'use client';

import { PanelRightClose } from 'lucide-react';
import { motion } from 'motion/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  authFetch,
  clearSessionToken,
  onUnauthorized,
} from '@/lib/authClient';
import {
  applyThemeToDocument,
  DEFAULT_LAYOUT_PREFS,
  loadStoredLayout,
  loadStoredTheme,
  type OmniRunThemeId,
  saveStoredLayout,
  saveStoredTheme,
  type WorkspaceLayoutPrefs,
} from '@/lib/theme';
import type {
  AuthStatusPayload,
  NetworkPostureInfo,
  QuantizeFormat,
  SecurityPolicyConfig,
  SecurityUserView,
  TelemetryPayload,
  ToolsRegistryPayload,
} from '@/lib/types';
import { AuthGate } from './AuthGate';
import { BenchmarkStudio } from './BenchmarkStudio';
import { BuildStudio } from './BuildStudio';
import { ChatTester } from './ChatTester';
import { HardwareCards } from './HardwareCards';
import { type ActiveTab, HeaderBar } from './HeaderBar';
import { HfModelBrowser } from './HfModelBrowser';
import { KnowledgeStudio } from './KnowledgeStudio';
import { ModelManager } from './ModelManager';
import { OpsStudio } from './OpsStudio';
import { ProcessLogs } from './ProcessLogs';
import { SecurityStudio } from './SecurityStudio';
import { TelemetryLog } from './TelemetryLog';
import { ToolsPanel } from './ToolsPanel';
import { TrainStudio } from './TrainStudio';
import { YamlConfigEditor } from './YamlConfigEditor';

interface OmniRunDashboardProps {
  initialAuthStatus?: AuthStatusPayload | null;
}

export function OmniRunDashboard({ initialAuthStatus = null }: OmniRunDashboardProps) {
  const [setupRequired, setSetupRequired] = useState(
    initialAuthStatus?.setupRequired ?? false
  );
  const [currentUser, setCurrentUser] = useState<SecurityUserView | null>(
    initialAuthStatus?.user ?? null
  );
  const [networkPosture, setNetworkPosture] = useState<NetworkPostureInfo>(
    initialAuthStatus?.network ?? {
      host: '127.0.0.1',
      port: 3000,
      isLoopbackOnly: true,
      authEnforced: true,
      adminPasswordEnvOverride: false,
      masterKeySource: 'local-keyfile',
    }
  );
  const [securityPolicy, setSecurityPolicy] = useState<SecurityPolicyConfig>(
    initialAuthStatus?.policy ?? {
      corsAllowedOrigins: [],
      requireAuthOnLoopback: true,
      defaultLimits: { rpm: 60, maxTokensPerRequest: 4096, dailyTokenQuota: 250000 },
    }
  );

  const [activeTab, setActiveTab] = useState<ActiveTab>('dashboard');
  const [telemetry, setTelemetry] = useState<TelemetryPayload | null>(null);
  const [toolsRegistry, setToolsRegistry] = useState<ToolsRegistryPayload | null>(null);
  const [telemetryError, setTelemetryError] = useState<string | null>(null);
  const [hfBrowserOpen, setHfBrowserOpen] = useState(false);

  const [themeId, setThemeId] = useState<OmniRunThemeId>('obsidian');
  const [layout, setLayout] = useState<WorkspaceLayoutPrefs>(DEFAULT_LAYOUT_PREFS);
  const [focusCollapseSignal, setFocusCollapseSignal] = useState(0);

  const preFocusSnapshotRef = useRef<{ inspectorOpen: boolean; threadsOpen: boolean }>({
    inspectorOpen: true,
    threadsOpen: false,
  });

  // Hydrate persisted theme and workspace panel layout cleanly after mount
  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      const savedTheme = loadStoredTheme();
      setThemeId(savedTheme);
      applyThemeToDocument(savedTheme);

      const savedLayout = loadStoredLayout();
      setLayout(savedLayout);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleThemeChange = useCallback((nextTheme: OmniRunThemeId) => {
    setThemeId(nextTheme);
    applyThemeToDocument(nextTheme);
    saveStoredTheme(nextTheme);
  }, []);

  const updateLayout = useCallback(
    (updater: (prev: WorkspaceLayoutPrefs) => WorkspaceLayoutPrefs) => {
      setLayout((prev) => {
        const next = updater(prev);
        saveStoredLayout(next);
        return next;
      });
    },
    []
  );

  const handleToggleInspector = useCallback(() => {
    updateLayout((prev) => {
      const nextInspector = !prev.inspectorOpen;
      return {
        ...prev,
        inspectorOpen: nextInspector,
        focusMode: !nextInspector && !prev.threadsOpen,
      };
    });
  }, [updateLayout]);

  const handleThreadsOpenChange = useCallback(
    (nextOpen: boolean) => {
      updateLayout((prev) => ({
        ...prev,
        threadsOpen: nextOpen,
        focusMode: !nextOpen && !prev.inspectorOpen,
      }));
    },
    [updateLayout]
  );

  const handleToggleFocusMode = useCallback(() => {
    updateLayout((prev) => {
      if (!prev.focusMode) {
        preFocusSnapshotRef.current = {
          inspectorOpen: prev.inspectorOpen || !prev.threadsOpen,
          threadsOpen: prev.threadsOpen,
        };
        setFocusCollapseSignal((n) => n + 1);
        return {
          inspectorOpen: false,
          threadsOpen: false,
          focusMode: true,
        };
      }
      const snap = preFocusSnapshotRef.current;
      return {
        inspectorOpen: snap.inspectorOpen,
        threadsOpen: snap.threadsOpen,
        focusMode: false,
      };
    });
  }, [updateLayout]);

  // Keyboard shortcut: Ctrl/Cmd + \ toggles Focus Mode (close/restore all side panels)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        handleToggleFocusMode();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleToggleFocusMode]);

  const refreshAuthStatus = useCallback(async () => {
    try {
      const res = await authFetch('/api/auth/status', {
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return;
      const data = (await res.json()) as AuthStatusPayload;
      setSetupRequired(data.setupRequired);
      setCurrentUser(data.user);
      setNetworkPosture(data.network);
      setSecurityPolicy(data.policy);
    } catch {
      // Keep current state cleanly if background status sync times out
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void refreshAuthStatus();
    }, 0);
    const unsub = onUnauthorized(() => {
      setCurrentUser(null);
      setTelemetry(null);
      void refreshAuthStatus();
    });
    return () => {
      clearTimeout(timer);
      unsub();
    };
  }, [refreshAuthStatus]);

  const handleSignOut = useCallback(async () => {
    try {
      await authFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore logout network errors
    }
    clearSessionToken();
    setCurrentUser(null);
    setTelemetry(null);
    setToolsRegistry(null);
    setActiveTab('dashboard');
    await refreshAuthStatus();
  }, [refreshAuthStatus]);

  const canAccessWorkspace =
    Boolean(currentUser) || (!networkPosture.authEnforced && !setupRequired);

  const fetchToolsRegistry = useCallback(async () => {
    if (!canAccessWorkspace) return;
    try {
      const res = await authFetch('/api/tools', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as ToolsRegistryPayload;
      setToolsRegistry(data);
    } catch {
      // ignore transient tools poll failure
    }
  }, [canAccessWorkspace]);

  const fetchTelemetry = useCallback(async () => {
    if (!canAccessWorkspace) return;
    try {
      const res = await authFetch('/api/telemetry', { cache: 'no-store' });
      if (!res.ok) {
        if (res.status === 401) return;
        throw new Error(`Telemetry error (${res.status})`);
      }
      const data = (await res.json()) as TelemetryPayload;
      setTelemetry(data);
      setTelemetryError(null);
    } catch (err) {
      setTelemetryError(
        err instanceof Error ? err.message : 'Unable to reach OmniRun backend.'
      );
    }
  }, [canAccessWorkspace]);

  useEffect(() => {
    if (!canAccessWorkspace) return;
    const initialTimer = setTimeout(() => {
      void fetchTelemetry();
      void fetchToolsRegistry();
    }, 0);
    const interval = setInterval(() => {
      void fetchTelemetry();
    }, 2000);
    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
    };
  }, [canAccessWorkspace, fetchTelemetry, fetchToolsRegistry]);

  const handleDownloadModel = async (id: string) => {
    const quickPoll = setTimeout(() => void fetchTelemetry(), 250);
    try {
      const res = await authFetch(`/api/models/${encodeURIComponent(id)}/download`, {
        method: 'POST',
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || `Failed to download ${id}`);
      }
      await fetchTelemetry();
    } finally {
      clearTimeout(quickPoll);
    }
  };

  const handleCancelDownload = async (id: string) => {
    const res = await authFetch(`/api/models/${encodeURIComponent(id)}/download/cancel`, {
      method: 'POST',
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Failed to stop download for ${id}`);
    }
    await fetchTelemetry();
  };

  const handleDeleteCache = async (id: string) => {
    const res = await authFetch(`/api/models/${encodeURIComponent(id)}/cache`, {
      method: 'DELETE',
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Failed to delete cache for ${id}`);
    }
    await fetchTelemetry();
  };

  const handleLoadModel = async (id: string) => {
    const quickPoll = setTimeout(() => void fetchTelemetry(), 250);
    try {
      const res = await authFetch(`/api/models/${encodeURIComponent(id)}/load`, {
        method: 'POST',
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || `Failed to load ${id}`);
      }
      await fetchTelemetry();
    } finally {
      clearTimeout(quickPoll);
    }
  };

  const handleUnloadModel = async (id: string) => {
    const res = await authFetch(`/api/models/${encodeURIComponent(id)}/unload`, {
      method: 'POST',
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Failed to unload ${id}`);
    }
    await fetchTelemetry();
  };

  const handleRescanOllama = async () => {
    const res = await authFetch('/api/models/rescan', { method: 'POST' });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error || 'Failed to rescan Ollama models.');
    }
    await fetchTelemetry();
  };

  const handleQuantizeModel = async (params: {
    filename: string;
    targetFormat: QuantizeFormat;
    registerInConfig: boolean;
  }) => {
    const res = await authFetch('/api/models/quantize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const data = (await res.json()) as {
      outputFile?: string;
      registeredModelId?: string | null;
      error?: string;
    };
    if (!res.ok || !data.outputFile) {
      throw new Error(data.error || 'Failed to quantize GGUF model.');
    }
    await fetchTelemetry();
    return {
      outputFile: data.outputFile,
      registeredModelId: data.registeredModelId ?? null,
    };
  };

  const runtimeMode = telemetry?.runtimeMode ?? 'cloud-sandbox';
  const cloudAvailable = telemetry?.cloudAvailable ?? true;
  const allLocalModelIds = [
    ...(telemetry?.configuredModels.map((m) => m.id) ?? []),
    ...(telemetry?.ollamaModels.map((m) => m.id) ?? []),
  ];

  if (!canAccessWorkspace) {
    return (
      <AuthGate
        setupRequired={setupRequired}
        network={networkPosture}
        onAuthenticated={({ user, network, policy }) => {
          setSetupRequired(false);
          setCurrentUser(user);
          setNetworkPosture(network);
          setSecurityPolicy(policy);
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)] transition-colors duration-200">
      <HeaderBar
        runtimeMode={runtimeMode}
        cloudAvailable={cloudAvailable}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        themeId={themeId}
        onThemeChange={handleThemeChange}
        inspectorOpen={layout.inspectorOpen}
        onToggleInspector={handleToggleInspector}
        focusMode={layout.focusMode}
        onToggleFocusMode={handleToggleFocusMode}
        currentUser={currentUser}
        onSignOut={() => void handleSignOut()}
      />

      <main className="mx-auto max-w-[1680px] px-5 py-6 sm:px-7">
        {telemetryError && (
          <div
            className="mb-5 rounded-xl border px-4 py-3 text-xs font-medium"
            style={{
              backgroundColor: 'var(--status-err-bg)',
              borderColor: 'var(--status-err-border)',
              color: 'var(--status-err-text)',
            }}
          >
            {telemetryError}
          </div>
        )}

        {activeTab === 'dashboard' ? (
          <motion.div
            key="dashboard"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            className={
              layout.inspectorOpen
                ? 'grid grid-cols-1 gap-6 lg:grid-cols-12 items-start'
                : 'mx-auto w-full max-w-[1160px]'
            }
          >
            {/* Primary Pane: Executive Chat Studio */}
            <div className={layout.inspectorOpen ? 'lg:col-span-7' : 'w-full'}>
              <ChatTester
                runtimeMode={runtimeMode}
                cloudAvailable={cloudAvailable}
                configuredModels={telemetry?.configuredModels ?? []}
                ollamaModels={telemetry?.ollamaModels ?? []}
                defaultCloudModel={
                  telemetry?.configSummary.default_cloud_model ?? 'gemini-2.5-flash'
                }
                reasoningCloudModel={
                  telemetry?.configSummary.reasoning_cloud_model ?? 'gemini-2.5-pro'
                }
                maxLocalTokens={telemetry?.configSummary.max_local_tokens ?? 4096}
                threadsOpen={layout.threadsOpen}
                onThreadsOpenChange={handleThreadsOpenChange}
                focusCollapseSignal={focusCollapseSignal}
                toolsRegistry={toolsRegistry}
                onRequestCompleted={() => void fetchTelemetry()}
              />
            </div>

            {/* Collapsible Right Pane: System Inspector (Hardware, Models, Logs, Telemetry) */}
            {layout.inspectorOpen && (
              <aside
                aria-label="System inspector panel"
                className="lg:col-span-5 space-y-5"
              >
                <div className="flex items-center justify-between gap-3 px-1">
                  <div>
                    <h2 className="text-xs font-semibold tracking-wide text-[var(--text-primary)]">
                      System Inspector
                    </h2>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Live hardware telemetry, local runtimes, and routing audit
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleToggleInspector}
                    title="Close system inspector panel"
                    aria-label="Close system inspector panel"
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] whitespace-nowrap shrink-0"
                  >
                    <PanelRightClose className="h-3.5 w-3.5" />
                    Close
                  </button>
                </div>

                <HardwareCards hardware={telemetry?.hardware ?? null} />
                <ModelManager
                  runtimeMode={runtimeMode}
                  configuredModels={telemetry?.configuredModels ?? []}
                  ollamaModels={telemetry?.ollamaModels ?? []}
                  storage={telemetry?.storage ?? null}
                  llamaQuantizePath={telemetry?.llamaQuantizePath ?? null}
                  quantizationStatus={telemetry?.quantizationStatus ?? null}
                  onBrowseHf={() => setHfBrowserOpen(true)}
                  onDownloadModel={handleDownloadModel}
                  onCancelDownload={handleCancelDownload}
                  onDeleteCache={handleDeleteCache}
                  onLoadModel={handleLoadModel}
                  onUnloadModel={handleUnloadModel}
                  onRescanOllama={handleRescanOllama}
                  onQuantizeModel={handleQuantizeModel}
                />
                <ToolsPanel
                  registry={toolsRegistry}
                  onConfigUpdated={async () => {
                    await Promise.all([fetchTelemetry(), fetchToolsRegistry()]);
                  }}
                />
                <ProcessLogs runtimeMode={runtimeMode} modelIds={allLocalModelIds} />
                <TelemetryLog entries={telemetry?.recentRequests ?? []} />
              </aside>
            )}
          </motion.div>
        ) : activeTab === 'knowledge' ? (
          <motion.div
            key="knowledge"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          >
            <KnowledgeStudio
              currentUser={currentUser}
              configuredModels={telemetry?.configuredModels ?? []}
              ollamaModels={telemetry?.ollamaModels ?? []}
            />
          </motion.div>
        ) : activeTab === 'benchmark' ? (
          <motion.div
            key="benchmark"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          >
            <BenchmarkStudio
              runtimeMode={runtimeMode}
              configuredModels={telemetry?.configuredModels ?? []}
              ollamaModels={telemetry?.ollamaModels ?? []}
              hardwareProfile={telemetry?.hardwareProfile ?? null}
              onBenchmarkFinished={fetchTelemetry}
            />
          </motion.div>
        ) : activeTab === 'train' ? (
          <motion.div
            key="train"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          >
            <TrainStudio
              runtimeMode={runtimeMode}
              hardware={telemetry?.hardware ?? null}
              hardwareProfile={telemetry?.hardwareProfile ?? null}
              onModelTrained={fetchTelemetry}
            />
          </motion.div>
        ) : activeTab === 'build' ? (
          <motion.div
            key="build"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          >
            <BuildStudio
              runtimeMode={runtimeMode}
              hardwareProfile={telemetry?.hardwareProfile ?? null}
              onModelRegistered={fetchTelemetry}
            />
          </motion.div>
        ) : activeTab === 'ops' ? (
          <motion.div
            key="ops"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          >
            <OpsStudio
              currentUser={currentUser}
              onConfigOrModelsChanged={() => {
                void fetchTelemetry();
                void fetchToolsRegistry();
              }}
            />
          </motion.div>
        ) : activeTab === 'security' ? (
          <motion.div
            key="security"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          >
            {currentUser ? (
              <SecurityStudio
                currentUser={currentUser}
                network={networkPosture}
                policy={securityPolicy}
                onPolicyUpdated={(nextPolicy, nextNetwork) => {
                  setSecurityPolicy(nextPolicy);
                  setNetworkPosture(nextNetwork);
                }}
              />
            ) : (
              <AuthGate
                setupRequired={setupRequired}
                network={networkPosture}
                onAuthenticated={({ user, network, policy }) => {
                  setSetupRequired(false);
                  setCurrentUser(user);
                  setNetworkPosture(network);
                  setSecurityPolicy(policy);
                }}
              />
            )}
          </motion.div>
        ) : (
          <motion.div
            key="yaml"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          >
            <YamlConfigEditor
              cloudAvailable={cloudAvailable}
              onConfigSaved={() => {
                void fetchTelemetry();
                void fetchToolsRegistry();
              }}
            />
          </motion.div>
        )}
      </main>

      <HfModelBrowser
        open={hfBrowserOpen}
        onClose={() => setHfBrowserOpen(false)}
        onAdded={() => void fetchTelemetry()}
      />
    </div>
  );
}
