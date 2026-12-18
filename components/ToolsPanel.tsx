'use client';

import {
  Check,
  ChevronDown,
  ChevronUp,
  Cpu,
  Globe,
  Home,
  Loader2,
  Play,
  Plus,
  Rss,
  ShieldCheck,
  Trash2,
  Webhook,
  Wrench,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { authFetch } from '@/lib/authClient';
import type {
  BuiltinToolId,
  CustomWebhookTool,
  OmniRunConfig,
  ToolExecutionResult,
  ToolsRegistryPayload,
} from '@/lib/types';
import { ToolResultPreview } from './ToolResultPreview';

interface ToolsPanelProps {
  registry: ToolsRegistryPayload | null;
  onConfigUpdated: () => Promise<void>;
}

const DEFAULT_TEST_ARGS: Record<string, string> = {
  weather_time: '{"location": "Tokyo"}',
  web_search: '{"query": "llama.cpp latest release", "limit": 4}',
  fetch_url: '{"url": "https://example.com"}',
  rss_read: '{"preset": "Hacker News", "limit": 5}',
  playwright_browse:
    '{"url": "https://www.iana.org/assignments/http-status-codes/http-status-codes.xhtml", "action": "extract_tables"}',
  home_assistant: '{"action": "get_states"}',
};

export function ToolsPanel({ registry, onConfigUpdated }: ToolsPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [panelNotice, setPanelNotice] = useState<string | null>(null);

  // Test Runner (with explicit confirmation step)
  const [testToolId, setTestToolId] = useState<string>('weather_time');
  const [testArgsJson, setTestArgsJson] = useState<string>(DEFAULT_TEST_ARGS.weather_time);
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ToolExecutionResult | null>(null);

  // Home Assistant inline setup
  const [editingHa, setEditingHa] = useState(false);
  const [haUrlInput, setHaUrlInput] = useState('');

  // Custom Webhook creator
  const [addingWebhook, setAddingWebhook] = useState(false);
  const [whId, setWhId] = useState('');
  const [whName, setWhName] = useState('');
  const [whCategory, setWhCategory] = useState<'physical' | 'data'>('physical');
  const [whMethod, setWhMethod] = useState<'POST' | 'GET' | 'PUT'>('POST');
  const [whUrl, setWhUrl] = useState('');
  const [whDesc, setWhDesc] = useState('');

  const updateToolsConfig = async (
    updater: (cfg: OmniRunConfig) => OmniRunConfig,
    notice?: string
  ) => {
    setSaving(true);
    setPanelError(null);
    setPanelNotice(null);
    try {
      const getRes = await authFetch('/api/config', { cache: 'no-store' });
      const getData = (await getRes.json()) as { config?: OmniRunConfig; error?: string };
      if (!getRes.ok || !getData.config) {
        throw new Error(getData.error || 'Failed to read omnirun.yaml');
      }
      const nextConfig = updater(getData.config);
      const putRes = await authFetch('/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: nextConfig }),
      });
      const putData = (await putRes.json()) as { error?: string };
      if (!putRes.ok) {
        throw new Error(putData.error || 'Failed to update omnirun.yaml');
      }
      if (notice) setPanelNotice(notice);
      await onConfigUpdated();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to save tool settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleBuiltin = async (id: BuiltinToolId, currentlyEnabled: boolean) => {
    await updateToolsConfig((cfg) => {
      const tools = cfg.tools!;
      const nextBuiltins = currentlyEnabled
        ? tools.enabled_builtins.filter((b) => b !== id)
        : Array.from(new Set([...tools.enabled_builtins, id]));
      return {
        ...cfg,
        tools: {
          ...tools,
          enabled_builtins: nextBuiltins,
        },
      };
    });
  };

  const handleSaveHa = async () => {
    await updateToolsConfig(
      (cfg) => ({
        ...cfg,
        tools: {
          ...cfg.tools!,
          home_assistant: {
            ...cfg.tools!.home_assistant,
            base_url: haUrlInput.trim() || undefined,
          },
        },
      }),
      'Saved Home Assistant endpoint to omnirun.yaml.'
    );
    setEditingHa(false);
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = whId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '_');
    if (!cleanId || !whUrl.trim()) {
      setPanelError('Webhook ID and URL are required.');
      return;
    }

    const newWebhook: CustomWebhookTool = {
      id: cleanId,
      name: whName.trim() || cleanId,
      description: whDesc.trim() || `Trigger ${whMethod} ${whUrl.trim()}`,
      category: whCategory,
      method: whMethod,
      url: whUrl.trim(),
    };

    await updateToolsConfig(
      (cfg) => ({
        ...cfg,
        tools: {
          ...cfg.tools!,
          webhooks: [
            ...cfg.tools!.webhooks.filter((w) => w.id !== cleanId),
            newWebhook,
          ],
        },
      }),
      `Added webhook tool "${cleanId}".`
    );

    setAddingWebhook(false);
    setWhId('');
    setWhName('');
    setWhUrl('');
    setWhDesc('');
  };

  const handleDeleteWebhook = async (id: string) => {
    await updateToolsConfig(
      (cfg) => ({
        ...cfg,
        tools: {
          ...cfg.tools!,
          webhooks: cfg.tools!.webhooks.filter((w) => w.id !== id),
        },
      }),
      `Removed webhook "${id}".`
    );
  };

  const handleConfirmTest = async () => {
    setTesting(true);
    setPanelError(null);
    setTestResult(null);
    try {
      let parsedArgs: Record<string, unknown> = {};
      if (testArgsJson.trim()) {
        const raw = JSON.parse(testArgsJson) as unknown;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('Tool arguments must be a JSON object.');
        }
        parsedArgs = raw as Record<string, unknown>;
      }
      const res = await authFetch('/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toolId: testToolId,
          args: parsedArgs,
          approved: true,
        }),
      });
      const data = (await res.json()) as ToolExecutionResult;
      setTestResult(data);
      setAwaitingConfirm(false);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Test execution failed.');
    } finally {
      setTesting(false);
    }
  };

  const enabledCount = registry?.tools.filter((t) => t.enabled).length ?? 0;

  return (
    <section className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <div className="flex items-center justify-between gap-2 px-5 py-3.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex flex-1 items-center justify-between gap-2 text-left"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Wrench className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />
            <h2 className="text-sm font-semibold text-[var(--text-primary)] truncate">
              Open Tools &amp; Physical Tasks
            </h2>
            <span className="font-mono text-xs text-[var(--text-muted)] tabular-nums">
              {enabledCount} ready
            </span>
          </div>
          {expanded ? (
            <ChevronUp className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          ) : (
            <ChevronDown className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          )}
        </button>
      </div>

      {expanded && (
        <div className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
          {/* Safety & Playwright Runtime Summary */}
          <div className="space-y-2.5 bg-[var(--bg-subtle)] px-5 py-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <ShieldCheck
                  className="h-3.5 w-3.5 shrink-0"
                  style={{ color: 'var(--status-local-text)' }}
                />
                <span>Per-call human confirmation enforced</span>
              </div>
              <span
                className="rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium whitespace-nowrap"
                style={
                  registry?.playwright.available
                    ? {
                        backgroundColor: 'var(--status-local-bg)',
                        borderColor: 'var(--status-local-border)',
                        color: 'var(--status-local-text)',
                      }
                    : {
                        backgroundColor: 'var(--status-warn-bg)',
                        borderColor: 'var(--status-warn-border)',
                        color: 'var(--status-warn-text)',
                      }
                }
              >
                {registry?.playwright.available ? 'Playwright Ready' : 'Playwright Fallback'}
              </span>
            </div>
            {registry && (
              <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                {registry.playwright.message}
              </p>
            )}
          </div>

          {(panelError || panelNotice) && (
            <div
              className="px-5 py-2.5 text-xs"
              style={
                panelError
                  ? {
                      backgroundColor: 'var(--status-err-bg)',
                      color: 'var(--status-err-text)',
                    }
                  : {
                      backgroundColor: 'var(--status-local-bg)',
                      color: 'var(--status-local-text)',
                    }
              }
            >
              {panelError || panelNotice}
            </div>
          )}

          {/* Built-in Tools & Custom Webhooks List */}
          <div className="divide-y divide-[var(--border-subtle)]">
            {registry?.tools.map((tool) => {
              const Icon =
                tool.id === 'rss_read'
                  ? Rss
                  : tool.id === 'home_assistant'
                    ? Home
                    : tool.id === 'playwright_browse'
                      ? Cpu
                      : tool.kind === 'webhook'
                        ? Webhook
                        : Globe;

              return (
                <div
                  key={tool.id}
                  className="flex items-start justify-between gap-3 px-5 py-3 hover:bg-[var(--bg-subtle)]/60 transition-colors"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Icon className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
                      <span className="text-xs font-semibold text-[var(--text-primary)]">
                        {tool.displayName}
                      </span>
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        {tool.id}
                      </span>
                      {tool.statusHint && (
                        <span
                          className="rounded border px-1.5 py-0.5 font-mono text-[10px]"
                          style={
                            tool.configured
                              ? {
                                  backgroundColor: 'var(--bg-elevated)',
                                  borderColor: 'var(--border-subtle)',
                                  color: 'var(--text-secondary)',
                                }
                              : {
                                  backgroundColor: 'var(--status-warn-bg)',
                                  borderColor: 'var(--status-warn-border)',
                                  color: 'var(--status-warn-text)',
                                }
                          }
                        >
                          {tool.statusHint}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                      {tool.description}
                    </p>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {tool.kind === 'builtin' ? (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() =>
                          void handleToggleBuiltin(tool.id as BuiltinToolId, tool.enabled)
                        }
                        className="rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap"
                        style={
                          tool.enabled
                            ? {
                                backgroundColor: 'var(--status-local-bg)',
                                borderColor: 'var(--status-local-border)',
                                color: 'var(--status-local-text)',
                              }
                            : {
                                backgroundColor: 'var(--bg-elevated)',
                                borderColor: 'var(--border-strong)',
                                color: 'var(--text-muted)',
                              }
                        }
                      >
                        {tool.enabled ? 'Enabled' : 'Disabled'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleDeleteWebhook(tool.id)}
                        aria-label={`Remove webhook ${tool.id}`}
                        className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-muted)] hover:text-[var(--status-err-text)] transition-colors"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Home Assistant & Webhook Configuration */}
          <div className="space-y-3 px-5 py-3.5 bg-[var(--bg-subtle)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                Physical Integrations
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setHaUrlInput(registry?.homeAssistant.baseUrl ?? 'http://homeassistant.local:8123');
                    setEditingHa((v) => !v);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
                >
                  <Home className="h-3 w-3" />
                  Home Assistant
                </button>
                <button
                  type="button"
                  onClick={() => setAddingWebhook((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
                >
                  <Plus className="h-3 w-3" />
                  Add Webhook
                </button>
              </div>
            </div>

            {editingHa && (
              <div className="space-y-2.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[var(--text-primary)]">
                    Home Assistant Endpoint
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    {registry?.homeAssistant.tokenEnv}:{' '}
                    {registry?.homeAssistant.tokenPresent ? 'Present' : 'Not set'}
                  </span>
                </div>
                <input
                  type="url"
                  value={haUrlInput}
                  onChange={(e) => setHaUrlInput(e.target.value)}
                  placeholder="http://homeassistant.local:8123"
                  className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                <p className="text-[11px] text-[var(--text-muted)]">
                  Set <code className="font-mono">HOME_ASSISTANT_TOKEN</code> in your launcher environment to keep the long-lived token strictly server-side.
                </p>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingHa(false)}
                    className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSaveHa()}
                    className="rounded-lg bg-[var(--accent)] px-3 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)]"
                  >
                    Save URL
                  </button>
                </div>
              </div>
            )}

            {addingWebhook && (
              <form
                onSubmit={(e) => void handleCreateWebhook(e)}
                className="space-y-2.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 text-xs"
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[var(--text-primary)]">
                    New Open HTTP Webhook Tool
                  </span>
                  <button
                    type="button"
                    onClick={() => setAddingWebhook(false)}
                    className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    type="text"
                    required
                    value={whId}
                    onChange={(e) => setWhId(e.target.value)}
                    placeholder="id (e.g. desk_relay)"
                    className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={whName}
                    onChange={(e) => setWhName(e.target.value)}
                    placeholder="Display name (e.g. Office Relay)"
                    className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <select
                    value={whMethod}
                    onChange={(e) => setWhMethod(e.target.value as 'POST' | 'GET' | 'PUT')}
                    className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                  >
                    <option value="POST">POST</option>
                    <option value="GET">GET</option>
                    <option value="PUT">PUT</option>
                  </select>
                  <select
                    value={whCategory}
                    onChange={(e) => setWhCategory(e.target.value as 'physical' | 'data')}
                    className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  >
                    <option value="physical">Physical Task</option>
                    <option value="data">Live Data</option>
                  </select>
                  <input
                    type="url"
                    required
                    value={whUrl}
                    onChange={(e) => setWhUrl(e.target.value)}
                    placeholder="http://192.168.1.40/toggle"
                    className="col-span-1 sm:col-span-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                <input
                  type="text"
                  value={whDesc}
                  onChange={(e) => setWhDesc(e.target.value)}
                  placeholder="Description for the local model (when to call this webhook)"
                  className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)]"
                  >
                    <Check className="h-3.5 w-3.5" />
                    Save Webhook
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Interactive Tool Verification Runner (with confirmation step) */}
          <div className="space-y-2.5 px-5 py-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                Verify Tool Sandbox
              </span>
              <select
                aria-label="Select tool to test"
                value={testToolId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setTestToolId(nextId);
                  setTestArgsJson(DEFAULT_TEST_ARGS[nextId] ?? '{}');
                  setAwaitingConfirm(false);
                  setTestResult(null);
                }}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                {registry?.tools.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id}
                  </option>
                ))}
              </select>
            </div>

            {(testToolId === 'playwright_browse' || testToolId === 'rss_read') && (
              <div className="flex flex-wrap items-center gap-1.5">
                {testToolId === 'playwright_browse' ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setTestArgsJson(
                          '{"url": "https://www.iana.org/assignments/http-status-codes/http-status-codes.xhtml", "action": "extract_tables"}'
                        );
                        setAwaitingConfirm(false);
                      }}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Extract Tables
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTestArgsJson(
                          '{"url": "https://example.com", "action": "screenshot", "full_page": false}'
                        );
                        setAwaitingConfirm(false);
                      }}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Screenshot
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTestArgsJson('{"url": "https://example.com", "action": "read"}');
                        setAwaitingConfirm(false);
                      }}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Read Page
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setTestArgsJson('{"preset": "Hacker News", "limit": 5}');
                        setAwaitingConfirm(false);
                      }}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Hacker News
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTestArgsJson(
                          '{"preset": "Hacker News", "query": "AI", "limit": 5}'
                        );
                        setAwaitingConfirm(false);
                      }}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Query &ldquo;AI&rdquo;
                    </button>
                  </>
                )}
              </div>
            )}

            <textarea
              rows={2}
              value={testArgsJson}
              onChange={(e) => {
                setTestArgsJson(e.target.value);
                setAwaitingConfirm(false);
              }}
              aria-label="Tool test JSON arguments"
              className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-code)] p-2.5 font-mono text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />

            {awaitingConfirm ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
                style={{
                  backgroundColor: 'var(--status-warn-bg)',
                  borderColor: 'var(--status-warn-border)',
                  color: 'var(--status-warn-text)',
                }}
              >
                <span className="font-medium">
                  Confirm running <code className="font-mono">{testToolId}</code>?
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={testing}
                    onClick={() => void handleConfirmTest()}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)]"
                  >
                    {testing && <Loader2 className="h-3 w-3 animate-spin" />}
                    Approve &amp; Run
                  </button>
                  <button
                    type="button"
                    onClick={() => setAwaitingConfirm(false)}
                    className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setAwaitingConfirm(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] transition-colors"
                >
                  <Play className="h-3 w-3 text-[var(--status-local-text)]" />
                  Test Tool
                </button>
              </div>
            )}

            {testResult && (
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono text-[11px]">
                <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[var(--border-subtle)]">
                  <span
                    style={{
                      color: testResult.ok
                        ? 'var(--status-local-text)'
                        : 'var(--status-err-text)',
                    }}
                  >
                    {testResult.ok ? 'OK' : 'ERROR'} · {testResult.summary}
                  </span>
                  <span className="text-[var(--text-muted)] tabular-nums">
                    {testResult.durationMs} ms
                  </span>
                </div>
                {testResult.ok && testResult.output ? (
                  <ToolResultPreview output={testResult.output} />
                ) : null}
                <pre className="mt-2 max-h-40 overflow-auto text-[var(--text-secondary)]">
                  {JSON.stringify(testResult.output ?? testResult.error, null, 2)}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
