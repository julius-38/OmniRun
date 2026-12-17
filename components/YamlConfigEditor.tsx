'use client';

import { dump as yamlDump, load as yamlLoad } from 'js-yaml';
import { AlertCircle, Check, Plus, RotateCcw, Save, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { OmniRunConfig, RoutingMode } from '@/lib/types';

interface YamlConfigEditorProps {
  cloudAvailable: boolean;
  onConfigSaved: () => void;
}

function toYamlString(config: OmniRunConfig): string {
  const modelsMap: Record<string, Omit<OmniRunConfig['models'][number], 'id'>> = {};
  for (const m of config.models) {
    modelsMap[m.id] = {
      repo: m.repo,
      file: m.file,
      n_gpu_layers: m.n_gpu_layers,
      ctx_size: m.ctx_size,
      ...(m.system_prompt ? { system_prompt: m.system_prompt } : {}),
    };
  }
  return yamlDump(
    {
      routing: config.routing,
      cloud: config.cloud,
      models: modelsMap,
    },
    { indent: 2, lineWidth: 100, noRefs: true }
  );
}

export function YamlConfigEditor({
  cloudAvailable,
  onConfigSaved,
}: YamlConfigEditorProps) {
  const [config, setConfig] = useState<OmniRunConfig | null>(null);
  const [yamlText, setYamlText] = useState('');
  const [initialYaml, setInitialYaml] = useState('');
  const [parseError, setParseError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedToast, setSavedToast] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [newTrigger, setNewTrigger] = useState('');

  useEffect(() => {
    let active = true;
    fetch('/api/config')
      .then(async (res) => {
        const data = (await res.json()) as {
          config: OmniRunConfig;
          yaml: string;
          error?: string;
        };
        if (!res.ok) throw new Error(data.error || 'Failed to load configuration.');
        return data;
      })
      .then((data) => {
        if (!active) return;
        setConfig(data.config);
        setYamlText(data.yaml);
        setInitialYaml(data.yaml);
        setParseError(null);
      })
      .catch((err) => {
        if (!active) return;
        setSaveError(
          err instanceof Error ? err.message : 'Failed to load omnirun.yaml.'
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const applyQuickUpdate = (updater: (prev: OmniRunConfig) => OmniRunConfig) => {
    if (!config) return;
    const next = updater(config);
    setConfig(next);
    setYamlText(toYamlString(next));
    setParseError(null);
    setSaveError(null);
  };

  const handleRawYamlChange = (nextText: string) => {
    setYamlText(nextText);
    setSaveError(null);
    try {
      const parsed = yamlLoad(nextText) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== 'object') {
        setParseError('YAML root must be an object.');
        return;
      }
      setParseError(null);
      if (config) {
        const rawRouting = (parsed.routing as Record<string, unknown>) || {};
        const rawCloud = (parsed.cloud as Record<string, unknown>) || {};
        const rawModels = parsed.models;

        const normalizedModels = Array.isArray(rawModels)
          ? (rawModels as OmniRunConfig['models'])
          : rawModels && typeof rawModels === 'object'
            ? Object.entries(rawModels as Record<string, Record<string, unknown>>).map(
                ([id, val]) => ({
                  id,
                  repo: String(val?.repo ?? ''),
                  file: String(val?.file ?? ''),
                  n_gpu_layers: Number(val?.n_gpu_layers ?? -1),
                  ctx_size: Number(val?.ctx_size ?? 4096),
                  ...(typeof val?.system_prompt === 'string'
                    ? { system_prompt: val.system_prompt }
                    : {}),
                })
              )
            : config.models;

        setConfig({
          routing: {
            default_mode:
              rawRouting.default_mode === 'local' ||
              rawRouting.default_mode === 'cloud' ||
              rawRouting.default_mode === 'auto'
                ? rawRouting.default_mode
                : config.routing.default_mode,
            max_local_tokens: Number(
              rawRouting.max_local_tokens ?? config.routing.max_local_tokens
            ),
            complexity_triggers: Array.isArray(rawRouting.complexity_triggers)
              ? rawRouting.complexity_triggers.map(String)
              : config.routing.complexity_triggers,
            fallback_on_local_error:
              typeof rawRouting.fallback_on_local_error === 'boolean'
                ? rawRouting.fallback_on_local_error
                : config.routing.fallback_on_local_error,
          },
          cloud: {
            default_model: String(rawCloud.default_model ?? config.cloud.default_model),
            reasoning_model: String(rawCloud.reasoning_model ?? config.cloud.reasoning_model),
            temperature: Number(rawCloud.temperature ?? config.cloud.temperature),
          },
          models: normalizedModels,
        });
      }
    } catch (err) {
      setParseError(err instanceof Error ? err.message : 'Invalid YAML syntax.');
    }
  };

  const handleSave = async () => {
    if (parseError || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch('/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ yaml: yamlText }),
      });
      const data = (await res.json()) as { config?: OmniRunConfig; yaml?: string; error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to save configuration.');
      }
      if (data.config && data.yaml) {
        setConfig(data.config);
        setYamlText(data.yaml);
        setInitialYaml(data.yaml);
      }
      setSavedToast(true);
      setTimeout(() => setSavedToast(false), 2000);
      onConfigSaved();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save omnirun.yaml.');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    handleRawYamlChange(initialYaml);
    setSaveError(null);
  };

  const addTrigger = () => {
    const clean = newTrigger.trim();
    if (!clean || !config) return;
    if (config.routing.complexity_triggers.includes(clean)) {
      setNewTrigger('');
      return;
    }
    applyQuickUpdate((prev) => ({
      ...prev,
      routing: {
        ...prev.routing,
        complexity_triggers: [...prev.routing.complexity_triggers, clean],
      },
    }));
    setNewTrigger('');
  };

  if (loading) {
    return (
      <div className="rounded-lg border border-[#1E1E24] bg-[#111114] p-8 text-center text-xs text-[#A1A1AA]">
        Loading omnirun.yaml...
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      {/* Left: Quick Toggle Controls */}
      <section className="lg:col-span-5 rounded-lg border border-[#1E1E24] bg-[#111114] p-4 space-y-5">
        <div>
          <h2 className="text-sm font-semibold text-[#FAFAFA]">
            Quick Routing Controls
          </h2>
          <p className="mt-0.5 text-xs text-[#71717A]">
            Changes synchronize live with the raw omnirun.yaml manifest.
          </p>
        </div>

        {config && (
          <div className="space-y-4">
            {/* Default Mode */}
            <div>
              <label className="block text-xs font-medium text-[#A1A1AA]">
                Default Routing Mode
              </label>
              <div className="mt-1.5 grid grid-cols-3 gap-1 rounded-md border border-[#1E1E24] bg-[#09090B] p-1">
                {(['auto', 'local', 'cloud'] as RoutingMode[]).map((mode) => {
                  const disabled = mode === 'cloud' && !cloudAvailable;
                  const active = config.routing.default_mode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        applyQuickUpdate((prev) => ({
                          ...prev,
                          routing: { ...prev.routing, default_mode: mode },
                        }))
                      }
                      className={`rounded px-2.5 py-1.5 font-mono text-xs font-medium transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-[#6366F1] text-white'
                          : 'text-[#A1A1AA] hover:text-[#FAFAFA]'
                      } disabled:cursor-not-allowed disabled:opacity-40`}
                    >
                      {mode}
                    </button>
                  );
                })}
              </div>
              {!cloudAvailable && (
                <p className="mt-1 text-[11px] text-amber-300">
                  Cloud mode locked (Offline Local Mode — no API key).
                </p>
              )}
            </div>

            {/* Max Local Tokens & Fallback */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="max-local-tokens"
                  className="block text-xs font-medium text-[#A1A1AA]"
                >
                  Max Local Tokens
                </label>
                <input
                  id="max-local-tokens"
                  type="number"
                  min={128}
                  step={256}
                  value={config.routing.max_local_tokens}
                  onChange={(e) => {
                    const val = Number(e.target.value) || 4096;
                    applyQuickUpdate((prev) => ({
                      ...prev,
                      routing: { ...prev.routing, max_local_tokens: val },
                    }));
                  }}
                  className="mt-1.5 w-full rounded border border-[#27272F] bg-[#16161B] px-2.5 py-1.5 font-mono text-xs text-[#FAFAFA] tabular-nums focus:border-[#6366F1] focus:outline-none"
                />
              </div>

              <div>
                <span className="block text-xs font-medium text-[#A1A1AA]">
                  Fallback on Local Error
                </span>
                <button
                  type="button"
                  onClick={() =>
                    applyQuickUpdate((prev) => ({
                      ...prev,
                      routing: {
                        ...prev.routing,
                        fallback_on_local_error: !prev.routing.fallback_on_local_error,
                      },
                    }))
                  }
                  className={`mt-1.5 flex w-full items-center justify-between rounded border px-3 py-1.5 text-xs font-medium transition-colors ${
                    config.routing.fallback_on_local_error
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                      : 'border-[#27272F] bg-[#16161B] text-[#A1A1AA]'
                  }`}
                >
                  <span>{config.routing.fallback_on_local_error ? 'Enabled' : 'Disabled'}</span>
                  <span className="font-mono text-[11px]">
                    {config.routing.fallback_on_local_error ? 'true' : 'false'}
                  </span>
                </button>
              </div>
            </div>

            {/* Cloud Models */}
            <div className="space-y-3 border-t border-[#1E1E24] pt-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="cloud-default-model"
                    className="block text-xs font-medium text-[#A1A1AA]"
                  >
                    Cloud Default Model
                  </label>
                  <input
                    id="cloud-default-model"
                    type="text"
                    value={config.cloud.default_model}
                    onChange={(e) =>
                      applyQuickUpdate((prev) => ({
                        ...prev,
                        cloud: { ...prev.cloud, default_model: e.target.value },
                      }))
                    }
                    className="mt-1.5 w-full rounded border border-[#27272F] bg-[#16161B] px-2.5 py-1.5 font-mono text-xs text-[#FAFAFA] focus:border-[#6366F1] focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="cloud-reasoning-model"
                    className="block text-xs font-medium text-[#A1A1AA]"
                  >
                    Cloud Reasoning Model
                  </label>
                  <input
                    id="cloud-reasoning-model"
                    type="text"
                    value={config.cloud.reasoning_model}
                    onChange={(e) =>
                      applyQuickUpdate((prev) => ({
                        ...prev,
                        cloud: { ...prev.cloud, reasoning_model: e.target.value },
                      }))
                    }
                    className="mt-1.5 w-full rounded border border-[#27272F] bg-[#16161B] px-2.5 py-1.5 font-mono text-xs text-[#FAFAFA] focus:border-[#6366F1] focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="cloud-temperature"
                  className="block text-xs font-medium text-[#A1A1AA]"
                >
                  Cloud Temperature ({config.cloud.temperature.toFixed(1)})
                </label>
                <input
                  id="cloud-temperature"
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.1}
                  value={config.cloud.temperature}
                  onChange={(e) =>
                    applyQuickUpdate((prev) => ({
                      ...prev,
                      cloud: { ...prev.cloud, temperature: Number(e.target.value) },
                    }))
                  }
                  className="mt-1.5 w-full accent-[#6366F1]"
                />
              </div>
            </div>

            {/* Complexity Triggers */}
            <div className="border-t border-[#1E1E24] pt-4">
              <label className="block text-xs font-medium text-[#A1A1AA]">
                Complexity Triggers
              </label>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {config.routing.complexity_triggers.map((trigger) => (
                  <span
                    key={trigger}
                    className="inline-flex items-center gap-1 rounded border border-[#27272F] bg-[#16161B] px-2 py-0.5 font-mono text-xs text-[#E4E4E7]"
                  >
                    {trigger}
                    <button
                      type="button"
                      onClick={() =>
                        applyQuickUpdate((prev) => ({
                          ...prev,
                          routing: {
                            ...prev.routing,
                            complexity_triggers: prev.routing.complexity_triggers.filter(
                              (t) => t !== trigger
                            ),
                          },
                        }))
                      }
                      aria-label={`Remove ${trigger}`}
                      className="text-[#71717A] hover:text-red-400"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
              <div className="mt-2.5 flex gap-2">
                <input
                  type="text"
                  value={newTrigger}
                  onChange={(e) => setNewTrigger(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addTrigger();
                    }
                  }}
                  placeholder="Add trigger keyword..."
                  className="flex-1 rounded border border-[#27272F] bg-[#16161B] px-2.5 py-1.5 font-mono text-xs text-[#FAFAFA] placeholder:text-[#71717A] focus:border-[#6366F1] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={addTrigger}
                  className="inline-flex items-center gap-1 rounded border border-[#27272F] bg-[#18181D] px-2.5 py-1.5 text-xs font-medium text-[#FAFAFA] hover:bg-[#222229] whitespace-nowrap shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add
                </button>
              </div>
            </div>

            {/* Configured Local GGUF Models */}
            <div className="border-t border-[#1E1E24] pt-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-[#A1A1AA]">
                  Local Hugging Face Models
                </span>
                <button
                  type="button"
                  onClick={() =>
                    applyQuickUpdate((prev) => ({
                      ...prev,
                      models: [
                        ...prev.models,
                        {
                          id: `local-custom-${prev.models.length + 1}`,
                          repo: 'bartowski/Llama-3.2-3B-Instruct-GGUF',
                          file: 'Llama-3.2-3B-Instruct-Q4_K_M.gguf',
                          n_gpu_layers: -1,
                          ctx_size: 4096,
                          system_prompt: 'You are a helpful local assistant.',
                        },
                      ],
                    }))
                  }
                  className="inline-flex items-center gap-1 rounded border border-[#27272F] bg-[#18181D] px-2 py-1 text-[11px] font-medium text-[#FAFAFA] hover:bg-[#222229]"
                >
                  <Plus className="h-3 w-3" />
                  Add Model
                </button>
              </div>

              <div className="space-y-2.5">
                {config.models.map((m, idx) => (
                  <div
                    key={idx}
                    className="rounded border border-[#1E1E24] bg-[#0B0B0E] p-2.5 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <input
                        type="text"
                        value={m.id}
                        aria-label="Model ID"
                        onChange={(e) => {
                          const val = e.target.value;
                          applyQuickUpdate((prev) => ({
                            ...prev,
                            models: prev.models.map((item, i) =>
                              i === idx ? { ...item, id: val } : item
                            ),
                          }));
                        }}
                        className="w-full rounded border border-[#27272F] bg-[#16161B] px-2 py-1 font-mono text-xs font-semibold text-[#FAFAFA] focus:border-[#6366F1] focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          applyQuickUpdate((prev) => ({
                            ...prev,
                            models: prev.models.filter((_, i) => i !== idx),
                          }))
                        }
                        aria-label={`Remove ${m.id}`}
                        className="rounded p-1 text-[#71717A] hover:bg-[#1E1E24] hover:text-red-400 shrink-0"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        type="text"
                        value={m.repo}
                        placeholder="owner/repo"
                        aria-label="Hugging Face repo"
                        onChange={(e) => {
                          const val = e.target.value;
                          applyQuickUpdate((prev) => ({
                            ...prev,
                            models: prev.models.map((item, i) =>
                              i === idx ? { ...item, repo: val } : item
                            ),
                          }));
                        }}
                        className="rounded border border-[#27272F] bg-[#16161B] px-2 py-1 font-mono text-[11px] text-[#E4E4E7] focus:border-[#6366F1] focus:outline-none"
                      />
                      <input
                        type="text"
                        value={m.file}
                        placeholder="model.gguf"
                        aria-label="GGUF filename"
                        onChange={(e) => {
                          const val = e.target.value;
                          applyQuickUpdate((prev) => ({
                            ...prev,
                            models: prev.models.map((item, i) =>
                              i === idx ? { ...item, file: val } : item
                            ),
                          }));
                        }}
                        className="rounded border border-[#27272F] bg-[#16161B] px-2 py-1 font-mono text-[11px] text-[#E4E4E7] focus:border-[#6366F1] focus:outline-none"
                      />
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        type="text"
                        value={m.mmproj_file ?? ''}
                        placeholder="optional mmproj.gguf (vision)"
                        aria-label="mmproj filename"
                        onChange={(e) => {
                          const val = e.target.value;
                          applyQuickUpdate((prev) => ({
                            ...prev,
                            models: prev.models.map((item, i) =>
                              i === idx
                                ? { ...item, mmproj_file: val.trim() ? val : undefined }
                                : item
                            ),
                          }));
                        }}
                        className="rounded border border-[#27272F] bg-[#16161B] px-2 py-1 font-mono text-[11px] text-[#E4E4E7] placeholder:text-[#52525B] focus:border-[#6366F1] focus:outline-none"
                      />
                      <label className="flex items-center justify-between gap-2 rounded border border-[#27272F] bg-[#16161B] px-2 py-1 text-[11px] text-[#A1A1AA]">
                        <span>embeddings</span>
                        <input
                          type="checkbox"
                          checked={Boolean(m.embeddings)}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            applyQuickUpdate((prev) => ({
                              ...prev,
                              models: prev.models.map((item, i) =>
                                i === idx
                                  ? { ...item, embeddings: checked ? true : undefined }
                                  : item
                              ),
                            }));
                          }}
                          className="accent-[#6366F1]"
                        />
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="flex items-center justify-between gap-2 rounded border border-[#27272F] bg-[#16161B] px-2 py-1 text-[11px] text-[#71717A]">
                        <span>ctx</span>
                        <input
                          type="number"
                          value={m.ctx_size}
                          min={256}
                          step={512}
                          onChange={(e) => {
                            const val = Number(e.target.value) || 4096;
                            applyQuickUpdate((prev) => ({
                              ...prev,
                              models: prev.models.map((item, i) =>
                                i === idx ? { ...item, ctx_size: val } : item
                              ),
                            }));
                          }}
                          className="w-16 bg-transparent text-right font-mono text-[#FAFAFA] focus:outline-none tabular-nums"
                        />
                      </label>
                      <label className="flex items-center justify-between gap-2 rounded border border-[#27272F] bg-[#16161B] px-2 py-1 text-[11px] text-[#71717A]">
                        <span>ngl</span>
                        <input
                          type="number"
                          value={m.n_gpu_layers}
                          min={-1}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            applyQuickUpdate((prev) => ({
                              ...prev,
                              models: prev.models.map((item, i) =>
                                i === idx
                                  ? { ...item, n_gpu_layers: Number.isFinite(val) ? val : -1 }
                                  : item
                              ),
                            }));
                          }}
                          className="w-16 bg-transparent text-right font-mono text-[#FAFAFA] focus:outline-none tabular-nums"
                        />
                      </label>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Right: Raw YAML Editor */}
      <section className="lg:col-span-7 flex flex-col rounded-lg border border-[#1E1E24] bg-[#111114]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E1E24] px-4 py-3">
          <div className="flex items-center gap-2.5">
            <h2 className="font-mono text-sm font-semibold text-[#FAFAFA]">omnirun.yaml</h2>
            {parseError ? (
              <span className="inline-flex items-center gap-1 text-xs text-red-400">
                <AlertCircle className="h-3.5 w-3.5" />
                Syntax error
              </span>
            ) : (
              <span className="text-xs text-emerald-400">Valid YAML</span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleReset}
              disabled={yamlText === initialYaml || saving}
              className="inline-flex items-center gap-1.5 rounded border border-[#27272F] bg-[#18181D] px-3 py-1.5 text-xs font-medium text-[#A1A1AA] hover:text-[#FAFAFA] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={Boolean(parseError) || saving}
              className="inline-flex items-center gap-1.5 rounded bg-[#6366F1] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#5558E6] disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
            >
              {savedToast ? (
                <>
                  <Check className="h-3.5 w-3.5" />
                  Saved
                </>
              ) : (
                <>
                  <Save className="h-3.5 w-3.5" />
                  {saving ? 'Saving...' : 'Save Config'}
                </>
              )}
            </button>
          </div>
        </div>

        {(parseError || saveError) && (
          <div className="border-b border-red-500/20 bg-red-500/10 px-4 py-2 font-mono text-xs text-red-300">
            {saveError || parseError}
          </div>
        )}

        <textarea
          value={yamlText}
          onChange={(e) => handleRawYamlChange(e.target.value)}
          spellCheck={false}
          aria-label="omnirun.yaml editor"
          className="min-h-[520px] flex-1 resize-y bg-[#0B0B0E] p-4 font-mono text-xs leading-6 text-[#E4E4E7] focus:outline-none"
        />
      </section>
    </div>
  );
}
