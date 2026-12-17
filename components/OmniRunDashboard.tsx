'use client';

import { motion } from 'motion/react';
import { useCallback, useEffect, useState } from 'react';
import type { TelemetryPayload } from '@/lib/types';
import { ChatTester } from './ChatTester';
import { HardwareCards } from './HardwareCards';
import { type ActiveTab, HeaderBar } from './HeaderBar';
import { HfModelBrowser } from './HfModelBrowser';
import { ModelManager } from './ModelManager';
import { ProcessLogs } from './ProcessLogs';
import { TelemetryLog } from './TelemetryLog';
import { YamlConfigEditor } from './YamlConfigEditor';

export function OmniRunDashboard() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('dashboard');
  const [telemetry, setTelemetry] = useState<TelemetryPayload | null>(null);
  const [telemetryError, setTelemetryError] = useState<string | null>(null);
  const [hfBrowserOpen, setHfBrowserOpen] = useState(false);

  const fetchTelemetry = useCallback(async () => {
    try {
      const res = await fetch('/api/telemetry', { cache: 'no-store' });
      if (!res.ok) {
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
  }, []);

  useEffect(() => {
    const initialTimer = setTimeout(() => {
      void fetchTelemetry();
    }, 0);
    const interval = setInterval(() => {
      void fetchTelemetry();
    }, 2000);
    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
    };
  }, [fetchTelemetry]);

  const handleDownloadModel = async (id: string) => {
    const res = await fetch(`/api/models/${encodeURIComponent(id)}/download`, {
      method: 'POST',
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Failed to download ${id}`);
    }
    await fetchTelemetry();
  };

  const handleDeleteCache = async (id: string) => {
    const res = await fetch(`/api/models/${encodeURIComponent(id)}/cache`, {
      method: 'DELETE',
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Failed to delete cache for ${id}`);
    }
    await fetchTelemetry();
  };

  const handleLoadModel = async (id: string) => {
    const res = await fetch(`/api/models/${encodeURIComponent(id)}/load`, {
      method: 'POST',
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Failed to load ${id}`);
    }
    await fetchTelemetry();
  };

  const handleUnloadModel = async (id: string) => {
    const res = await fetch(`/api/models/${encodeURIComponent(id)}/unload`, {
      method: 'POST',
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Failed to unload ${id}`);
    }
    await fetchTelemetry();
  };

  const handleRescanOllama = async () => {
    const res = await fetch('/api/models/rescan', { method: 'POST' });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error || 'Failed to rescan Ollama models.');
    }
    await fetchTelemetry();
  };

  const runtimeMode = telemetry?.runtimeMode ?? 'cloud-sandbox';
  const cloudAvailable = telemetry?.cloudAvailable ?? true;
  const allLocalModelIds = [
    ...(telemetry?.configuredModels.map((m) => m.id) ?? []),
    ...(telemetry?.ollamaModels.map((m) => m.id) ?? []),
  ];

  return (
    <div className="min-h-screen bg-[#09090B] text-[#FAFAFA]">
      <HeaderBar
        runtimeMode={runtimeMode}
        cloudAvailable={cloudAvailable}
        activeTab={activeTab}
        onTabChange={setActiveTab}
      />

      <main className="mx-auto max-w-[1600px] px-4 py-5 sm:px-6">
        {telemetryError && (
          <div className="mb-4 rounded-md border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-300">
            {telemetryError}
          </div>
        )}

        {activeTab === 'dashboard' ? (
          <motion.div
            key="dashboard"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            className="grid grid-cols-1 gap-5 lg:grid-cols-12 items-start"
          >
            {/* Left / Primary Split Pane: Live Chat Tester */}
            <div className="lg:col-span-7">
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
                onRequestCompleted={() => void fetchTelemetry()}
              />
            </div>

            {/* Right / Telemetry & Model Control Pane */}
            <div className="lg:col-span-5 space-y-4">
              <HardwareCards hardware={telemetry?.hardware ?? null} />
              <ModelManager
                runtimeMode={runtimeMode}
                configuredModels={telemetry?.configuredModels ?? []}
                ollamaModels={telemetry?.ollamaModels ?? []}
                storage={telemetry?.storage ?? null}
                onBrowseHf={() => setHfBrowserOpen(true)}
                onDownloadModel={handleDownloadModel}
                onDeleteCache={handleDeleteCache}
                onLoadModel={handleLoadModel}
                onUnloadModel={handleUnloadModel}
                onRescanOllama={handleRescanOllama}
              />
              <ProcessLogs runtimeMode={runtimeMode} modelIds={allLocalModelIds} />
              <TelemetryLog entries={telemetry?.recentRequests ?? []} />
            </div>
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
              onConfigSaved={() => void fetchTelemetry()}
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
