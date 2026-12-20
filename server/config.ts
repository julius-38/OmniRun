import fs from 'node:fs';
import path from 'node:path';
import { dump as yamlDump, load as yamlLoad } from 'js-yaml';
import type {
  BuiltinToolId,
  ConfigValidationReport,
  CustomWebhookTool,
  OmniRunConfig,
  OmniRunModelConfig,
  OmniRunRuntimeConfig,
  OmniRunToolsConfig,
  RoutingMode,
  RssPreset,
  ToolParameterSchema,
} from '../lib/types';

export const CONFIG_PATH = path.resolve(process.cwd(), 'omnirun.yaml');
export const CURRENT_CONFIG_SCHEMA_VERSION = 2;

const REPO_REGEX = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const FILE_REGEX = /^[a-zA-Z0-9._-]+\.gguf$/;
const MODEL_ID_REGEX = /^[a-zA-Z0-9._:-]+$/;
const TOOL_ID_REGEX = /^[a-zA-Z0-9._:-]+$/;
const ENV_NAME_REGEX = /^[A-Z0-9_]+$/;
const SHA256_REGEX = /^[a-fA-F0-9]{64}$/;
const SIGNATURE_REGEX = /^[A-Za-z0-9+/=_-]{64,256}$/;
const VALID_BUILTINS: BuiltinToolId[] = [
  'weather_time',
  'web_search',
  'fetch_url',
  'rss_read',
  'playwright_browse',
  'home_assistant',
  'skill_read',
];

export function getDefaultToolsConfig(): OmniRunToolsConfig {
  return {
    enabled_builtins: [
      'weather_time',
      'web_search',
      'fetch_url',
      'rss_read',
      'playwright_browse',
      'home_assistant',
      'skill_read',
    ],
    playwright: {
      headless: true,
      timeout_ms: 15000,
    },
    rss_presets: [
      { label: 'Hacker News', url: 'https://hnrss.org/frontpage' },
      { label: 'BBC World', url: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
      {
        label: 'llama.cpp Releases',
        url: 'https://github.com/ggml-org/llama.cpp/releases.atom',
      },
    ],
    home_assistant: {
      token_env: 'HOME_ASSISTANT_TOKEN',
    },
    webhooks: [],
  };
}

export function getDefaultRuntimeConfig(): OmniRunRuntimeConfig {
  return {
    max_concurrent_models: 2,
    vram_reserve_mb: 1024,
    max_queue_depth: 32,
    max_concurrency_per_model: 4,
    request_timeout_ms: 120000,
    health_check_interval_ms: 15000,
    max_restarts: 3,
    auto_evict_lru: true,
  };
}

export function getDefaultConfig(): OmniRunConfig {
  return {
    schema_version: CURRENT_CONFIG_SCHEMA_VERSION,
    routing: {
      default_mode: 'auto',
      max_local_tokens: 4096,
      complexity_triggers: ['architect', 'debug', 'refactor', 'prove', 'analyze'],
      fallback_on_local_error: true,
    },
    cloud: {
      default_model: 'gemini-2.5-flash',
      reasoning_model: 'gemini-2.5-pro',
      temperature: 0.7,
    },
    runtime: getDefaultRuntimeConfig(),
    models: [
      {
        id: 'local-fast',
        repo: 'bartowski/Llama-3.2-3B-Instruct-GGUF',
        file: 'Llama-3.2-3B-Instruct-Q4_K_M.gguf',
        n_gpu_layers: -1,
        ctx_size: 4096,
        system_prompt: 'You are a fast, concise local AI assistant.',
      },
      {
        id: 'local-coder',
        repo: 'Qwen/Qwen2.5-Coder-7B-Instruct-GGUF',
        file: 'qwen2.5-coder-7b-instruct-q4_k_m.gguf',
        n_gpu_layers: -1,
        ctx_size: 8192,
        system_prompt: 'You are an expert software engineer and systems architect.',
      },
    ],
    tools: getDefaultToolsConfig(),
  };
}

export function serializeConfigToYaml(config: OmniRunConfig): string {
  const modelsMap: Record<string, Omit<OmniRunModelConfig, 'id'>> = {};
  for (const m of config.models) {
    modelsMap[m.id] = {
      repo: m.repo,
      file: m.file,
      ...(m.mmproj_file ? { mmproj_file: m.mmproj_file } : {}),
      ...(m.embeddings ? { embeddings: true } : {}),
      n_gpu_layers: m.n_gpu_layers,
      ctx_size: m.ctx_size,
      ...(m.system_prompt ? { system_prompt: m.system_prompt } : {}),
      ...(m.sha256 ? { sha256: m.sha256 } : {}),
      ...(m.signature ? { signature: m.signature } : {}),
      ...(typeof m.vram_estimate_mb === 'number' ? { vram_estimate_mb: m.vram_estimate_mb } : {}),
      ...(typeof m.priority === 'number' ? { priority: m.priority } : {}),
      ...(typeof m.max_concurrency === 'number' ? { max_concurrency: m.max_concurrency } : {}),
    };
  }

  return yamlDump(
    {
      schema_version: config.schema_version ?? CURRENT_CONFIG_SCHEMA_VERSION,
      routing: config.routing,
      cloud: config.cloud,
      ...(config.runtime ? { runtime: config.runtime } : {}),
      models: modelsMap,
      ...(config.tools ? { tools: config.tools } : {}),
    },
    {
      indent: 2,
      lineWidth: 100,
      noRefs: true,
    }
  );
}

function validateModelEntry(id: string, raw: Record<string, unknown>): OmniRunModelConfig {
  if (!MODEL_ID_REGEX.test(id)) {
    throw new Error(`Invalid model id "${id}". Use alphanumeric characters, ".", "_", "-", or ":".`);
  }
  const repo = typeof raw.repo === 'string' ? raw.repo.trim() : '';
  const file = typeof raw.file === 'string' ? raw.file.trim() : '';

  if (!REPO_REGEX.test(repo)) {
    throw new Error(`Model "${id}" has invalid Hugging Face repo "${repo}" (expected "owner/repo").`);
  }
  if (!FILE_REGEX.test(file) || file.includes('..')) {
    throw new Error(`Model "${id}" has invalid GGUF filename "${file}".`);
  }

  const mmprojRaw =
    typeof raw.mmproj_file === 'string' && raw.mmproj_file.trim().length > 0
      ? raw.mmproj_file.trim()
      : undefined;
  if (mmprojRaw && (!FILE_REGEX.test(mmprojRaw) || mmprojRaw.includes('..'))) {
    throw new Error(`Model "${id}" has invalid mmproj_file "${mmprojRaw}".`);
  }

  const embeddings = typeof raw.embeddings === 'boolean' ? raw.embeddings : undefined;

  const nGpuLayers =
    typeof raw.n_gpu_layers === 'number' && Number.isInteger(raw.n_gpu_layers)
      ? raw.n_gpu_layers
      : -1;
  if (nGpuLayers < -1 || nGpuLayers > 1000) {
    throw new Error(`Model "${id}" n_gpu_layers must be between -1 and 1000.`);
  }

  const ctxSize =
    typeof raw.ctx_size === 'number' && Number.isInteger(raw.ctx_size) ? raw.ctx_size : 4096;
  if (ctxSize < 256 || ctxSize > 131072) {
    throw new Error(`Model "${id}" ctx_size must be between 256 and 131072.`);
  }

  const systemPrompt =
    typeof raw.system_prompt === 'string' && raw.system_prompt.trim().length > 0
      ? raw.system_prompt.trim()
      : undefined;

  let sha256: string | undefined;
  if (typeof raw.sha256 === 'string' && raw.sha256.trim().length > 0) {
    const cleaned = raw.sha256.trim().toLowerCase();
    if (!SHA256_REGEX.test(cleaned)) {
      throw new Error(`Model "${id}" sha256 must be a 64-character hex digest.`);
    }
    sha256 = cleaned;
  }

  let signature: string | undefined;
  if (typeof raw.signature === 'string' && raw.signature.trim().length > 0) {
    const cleaned = raw.signature.trim();
    if (!SIGNATURE_REGEX.test(cleaned)) {
      throw new Error(`Model "${id}" signature must be a valid Ed25519 base64/hex signature.`);
    }
    signature = cleaned;
  }

  let vramEstimateMb: number | undefined;
  if (raw.vram_estimate_mb !== undefined && raw.vram_estimate_mb !== null) {
    const val = Number(raw.vram_estimate_mb);
    if (!Number.isFinite(val) || val < 128 || val > 524288) {
      throw new Error(`Model "${id}" vram_estimate_mb must be between 128 and 524288.`);
    }
    vramEstimateMb = Math.floor(val);
  }

  let priority: number | undefined;
  if (raw.priority !== undefined && raw.priority !== null) {
    const val = Number(raw.priority);
    if (!Number.isFinite(val) || val < 0 || val > 100) {
      throw new Error(`Model "${id}" priority must be between 0 and 100.`);
    }
    priority = Math.floor(val);
  }

  let maxConcurrency: number | undefined;
  if (raw.max_concurrency !== undefined && raw.max_concurrency !== null) {
    const val = Number(raw.max_concurrency);
    if (!Number.isFinite(val) || val < 1 || val > 64) {
      throw new Error(`Model "${id}" max_concurrency must be between 1 and 64.`);
    }
    maxConcurrency = Math.floor(val);
  }

  return {
    id,
    repo,
    file,
    ...(mmprojRaw ? { mmproj_file: mmprojRaw } : {}),
    ...(embeddings ? { embeddings: true } : {}),
    n_gpu_layers: nGpuLayers,
    ctx_size: ctxSize,
    ...(systemPrompt ? { system_prompt: systemPrompt } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(signature ? { signature } : {}),
    ...(vramEstimateMb !== undefined ? { vram_estimate_mb: vramEstimateMb } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(maxConcurrency !== undefined ? { max_concurrency: maxConcurrency } : {}),
  };
}

function validateRuntimeSection(raw: unknown): OmniRunRuntimeConfig {
  const defaults = getDefaultRuntimeConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  const clampInt = (val: unknown, fallback: number, min: number, max: number, name: string) => {
    if (val === undefined || val === null) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < min || n > max) {
      throw new Error(`runtime.${name} must be between ${min} and ${max}.`);
    }
    return Math.floor(n);
  };

  return {
    max_concurrent_models: clampInt(
      obj.max_concurrent_models,
      defaults.max_concurrent_models,
      1,
      16,
      'max_concurrent_models'
    ),
    vram_reserve_mb: clampInt(
      obj.vram_reserve_mb,
      defaults.vram_reserve_mb,
      0,
      65536,
      'vram_reserve_mb'
    ),
    max_queue_depth: clampInt(
      obj.max_queue_depth,
      defaults.max_queue_depth,
      1,
      1024,
      'max_queue_depth'
    ),
    max_concurrency_per_model: clampInt(
      obj.max_concurrency_per_model,
      defaults.max_concurrency_per_model,
      1,
      64,
      'max_concurrency_per_model'
    ),
    request_timeout_ms: clampInt(
      obj.request_timeout_ms,
      defaults.request_timeout_ms,
      5000,
      600000,
      'request_timeout_ms'
    ),
    health_check_interval_ms: clampInt(
      obj.health_check_interval_ms,
      defaults.health_check_interval_ms,
      2000,
      300000,
      'health_check_interval_ms'
    ),
    max_restarts: clampInt(obj.max_restarts, defaults.max_restarts, 0, 20, 'max_restarts'),
    auto_evict_lru:
      typeof obj.auto_evict_lru === 'boolean' ? obj.auto_evict_lru : defaults.auto_evict_lru,
  };
}

function validateToolsSection(raw: unknown): OmniRunToolsConfig {
  const defaults = getDefaultToolsConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;

  let enabled_builtins = defaults.enabled_builtins;
  if (Array.isArray(obj.enabled_builtins)) {
    enabled_builtins = obj.enabled_builtins
      .map((item) => String(item).trim())
      .filter((item): item is BuiltinToolId =>
        (VALID_BUILTINS as string[]).includes(item)
      );
  }

  const rawPw =
    obj.playwright && typeof obj.playwright === 'object' && !Array.isArray(obj.playwright)
      ? (obj.playwright as Record<string, unknown>)
      : {};
  const pwTimeout = Number(rawPw.timeout_ms ?? defaults.playwright.timeout_ms);
  const pwExec =
    typeof rawPw.executable_path === 'string' && rawPw.executable_path.trim()
      ? rawPw.executable_path.trim()
      : undefined;

  const rss_presets: RssPreset[] = Array.isArray(obj.rss_presets)
    ? obj.rss_presets
        .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
        .map((r) => ({
          label: String(r.label ?? '').trim(),
          url: String(r.url ?? '').trim(),
        }))
        .filter((r) => r.label.length > 0 && /^https?:\/\//i.test(r.url))
    : defaults.rss_presets;

  const rawHa =
    obj.home_assistant &&
    typeof obj.home_assistant === 'object' &&
    !Array.isArray(obj.home_assistant)
      ? (obj.home_assistant as Record<string, unknown>)
      : {};
  const haBaseUrl =
    typeof rawHa.base_url === 'string' && rawHa.base_url.trim()
      ? rawHa.base_url.trim().replace(/\/+$/, '')
      : undefined;
  if (haBaseUrl && !/^https?:\/\//i.test(haBaseUrl)) {
    throw new Error('tools.home_assistant.base_url must start with http:// or https://.');
  }
  const tokenEnv =
    typeof rawHa.token_env === 'string' && ENV_NAME_REGEX.test(rawHa.token_env.trim())
      ? rawHa.token_env.trim()
      : defaults.home_assistant.token_env;

  const webhooks: CustomWebhookTool[] = [];
  if (Array.isArray(obj.webhooks)) {
    for (const item of obj.webhooks) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const w = item as Record<string, unknown>;
      const id = String(w.id ?? '').trim();
      const name = String(w.name ?? id).trim();
      const description = String(w.description ?? '').trim();
      const url = String(w.url ?? '').trim();
      if (!id || !TOOL_ID_REGEX.test(id)) {
        throw new Error(`Invalid webhook tool id "${id}".`);
      }
      if (!/^https?:\/\//i.test(url)) {
        throw new Error(`Webhook "${id}" url must start with http:// or https://.`);
      }
      const methodRaw = String(w.method ?? 'POST').toUpperCase();
      const method: CustomWebhookTool['method'] =
        methodRaw === 'GET' || methodRaw === 'PUT' ? methodRaw : 'POST';
      const category: CustomWebhookTool['category'] =
        w.category === 'data' ? 'data' : 'physical';

      let headers: Record<string, string> | undefined;
      if (w.headers && typeof w.headers === 'object' && !Array.isArray(w.headers)) {
        headers = {};
        for (const [hk, hv] of Object.entries(w.headers as Record<string, unknown>)) {
          if (typeof hv === 'string') {
            headers[hk] = hv;
          }
        }
      }

      let parameters: ToolParameterSchema[] | undefined;
      if (Array.isArray(w.parameters)) {
        parameters = w.parameters
          .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
          .map((p): ToolParameterSchema => {
            const pType = String(p.type ?? 'string');
            const paramType: ToolParameterSchema['type'] =
              pType === 'number' || pType === 'boolean' || pType === 'object'
                ? pType
                : 'string';
            return {
              name: String(p.name ?? '').trim(),
              type: paramType,
              ...(typeof p.required === 'boolean' ? { required: p.required } : {}),
              description: String(p.description ?? '').trim(),
            };
          })
          .filter((p) => p.name.length > 0);
      }

      webhooks.push({
        id,
        name,
        description: description || `Execute ${method} ${url}`,
        category,
        method,
        url,
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
        ...(typeof w.body_template === 'string' && w.body_template.trim()
          ? { body_template: w.body_template }
          : {}),
        ...(parameters && parameters.length > 0 ? { parameters } : {}),
      });
    }
  }

  return {
    enabled_builtins,
    playwright: {
      headless: typeof rawPw.headless === 'boolean' ? rawPw.headless : true,
      timeout_ms:
        Number.isFinite(pwTimeout) && pwTimeout >= 2000 && pwTimeout <= 60000
          ? Math.floor(pwTimeout)
          : defaults.playwright.timeout_ms,
      ...(pwExec ? { executable_path: pwExec } : {}),
    },
    rss_presets,
    home_assistant: {
      ...(haBaseUrl ? { base_url: haBaseUrl } : {}),
      token_env: tokenEnv,
    },
    webhooks,
  };
}

export function validateAndNormalizeConfig(parsed: unknown): OmniRunConfig {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('YAML root must be a configuration object.');
  }

  const doc = parsed as Record<string, unknown>;
  const defaults = getDefaultConfig();

  const rawRouting =
    doc.routing && typeof doc.routing === 'object' && !Array.isArray(doc.routing)
      ? (doc.routing as Record<string, unknown>)
      : {};

  const defaultModeRaw = rawRouting.default_mode ?? defaults.routing.default_mode;
  if (defaultModeRaw !== 'auto' && defaultModeRaw !== 'local' && defaultModeRaw !== 'cloud') {
    throw new Error('routing.default_mode must be "auto", "local", or "cloud".');
  }
  const default_mode: RoutingMode = defaultModeRaw;

  const maxLocalTokens = Number(rawRouting.max_local_tokens ?? defaults.routing.max_local_tokens);
  if (!Number.isFinite(maxLocalTokens) || maxLocalTokens < 128 || maxLocalTokens > 1000000) {
    throw new Error('routing.max_local_tokens must be a number between 128 and 1,000,000.');
  }

  const triggersRaw = rawRouting.complexity_triggers ?? defaults.routing.complexity_triggers;
  if (!Array.isArray(triggersRaw) || !triggersRaw.every((t) => typeof t === 'string')) {
    throw new Error('routing.complexity_triggers must be an array of strings.');
  }
  const complexity_triggers = triggersRaw.map((t) => t.trim()).filter(Boolean);

  const fallback_on_local_error =
    typeof rawRouting.fallback_on_local_error === 'boolean'
      ? rawRouting.fallback_on_local_error
      : defaults.routing.fallback_on_local_error;

  const rawCloud =
    doc.cloud && typeof doc.cloud === 'object' && !Array.isArray(doc.cloud)
      ? (doc.cloud as Record<string, unknown>)
      : {};

  const default_model =
    typeof rawCloud.default_model === 'string' && rawCloud.default_model.trim()
      ? rawCloud.default_model.trim()
      : defaults.cloud.default_model;

  const reasoning_model =
    typeof rawCloud.reasoning_model === 'string' && rawCloud.reasoning_model.trim()
      ? rawCloud.reasoning_model.trim()
      : defaults.cloud.reasoning_model;

  const temperature = Number(rawCloud.temperature ?? defaults.cloud.temperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new Error('cloud.temperature must be between 0 and 2.');
  }

  const models: OmniRunModelConfig[] = [];
  if (Array.isArray(doc.models)) {
    for (const item of doc.models) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('Each item in models array must be an object.');
      }
      const record = item as Record<string, unknown>;
      const id = typeof record.id === 'string' ? record.id.trim() : '';
      if (!id) {
        throw new Error('Each model array entry must include a non-empty "id".');
      }
      models.push(validateModelEntry(id, record));
    }
  } else if (doc.models && typeof doc.models === 'object') {
    for (const [id, val] of Object.entries(doc.models as Record<string, unknown>)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        throw new Error(`Model "${id}" must be an object.`);
      }
      models.push(validateModelEntry(id, val as Record<string, unknown>));
    }
  } else if (doc.models === undefined) {
    models.push(...defaults.models);
  } else {
    throw new Error('"models" must be a map of model IDs or an array of model entries.');
  }

  const tools = validateToolsSection(doc.tools);
  const runtime = validateRuntimeSection(doc.runtime);
  const schemaVersionRaw = Number(doc.schema_version ?? CURRENT_CONFIG_SCHEMA_VERSION);
  const schema_version =
    Number.isInteger(schemaVersionRaw) && schemaVersionRaw >= 1
      ? Math.max(schemaVersionRaw, CURRENT_CONFIG_SCHEMA_VERSION)
      : CURRENT_CONFIG_SCHEMA_VERSION;

  return {
    schema_version,
    routing: {
      default_mode,
      max_local_tokens: Math.floor(maxLocalTokens),
      complexity_triggers,
      fallback_on_local_error,
    },
    cloud: {
      default_model,
      reasoning_model,
      temperature,
    },
    runtime,
    models,
    tools,
  };
}

export function migrateConfigSchema(raw: unknown): {
  migrated: boolean;
  fromVersion: number;
  toVersion: number;
  changes: string[];
  config: OmniRunConfig;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('YAML root must be a configuration object.');
  }

  const clone: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  const rawVersion = Number(clone.schema_version ?? 1);
  const fromVersion = Number.isInteger(rawVersion) && rawVersion >= 1 ? rawVersion : 1;
  const changes: string[] = [];

  if (fromVersion < CURRENT_CONFIG_SCHEMA_VERSION) {
    changes.push(`Upgraded schema_version from v${fromVersion} to v${CURRENT_CONFIG_SCHEMA_VERSION}.`);
  }

  const hadRuntime = Boolean(clone.runtime && typeof clone.runtime === 'object' && !Array.isArray(clone.runtime));
  const rt: Record<string, unknown> = hadRuntime
    ? { ...(clone.runtime as Record<string, unknown>) }
    : {};

  // Migrate legacy llama_cpp top-level keys if present in older user configs
  if (clone.llama_cpp && typeof clone.llama_cpp === 'object' && !Array.isArray(clone.llama_cpp)) {
    const legacy = clone.llama_cpp as Record<string, unknown>;
    if (typeof legacy.max_parallel === 'number' && rt.max_concurrency_per_model === undefined) {
      rt.max_concurrency_per_model = legacy.max_parallel;
      changes.push('Migrated legacy llama_cpp.max_parallel to runtime.max_concurrency_per_model.');
    }
    if (typeof legacy.max_models === 'number' && rt.max_concurrent_models === undefined) {
      rt.max_concurrent_models = legacy.max_models;
      changes.push('Migrated legacy llama_cpp.max_models to runtime.max_concurrent_models.');
    }
    delete clone.llama_cpp;
  }

  if (!hadRuntime) {
    clone.runtime = { ...getDefaultRuntimeConfig(), ...rt };
    changes.push('Added default runtime scheduler, queue, health check, and auto-eviction block.');
  } else {
    clone.runtime = rt;
  }

  if (Array.isArray(clone.models)) {
    changes.push('Normalized legacy models array format into canonical model map.');
  }

  clone.schema_version = CURRENT_CONFIG_SCHEMA_VERSION;
  const config = validateAndNormalizeConfig(clone);

  return {
    migrated: changes.length > 0,
    fromVersion,
    toVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    changes,
    config,
  };
}

export function validateConfigDryRun(yamlOrObject: string | unknown): ConfigValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];

  let parsed: unknown = yamlOrObject;
  if (typeof yamlOrObject === 'string') {
    if (!yamlOrObject.trim()) {
      return {
        valid: false,
        errors: ['Configuration YAML cannot be empty.'],
        warnings: [],
        migrated: false,
        fromVersion: 1,
        toVersion: CURRENT_CONFIG_SCHEMA_VERSION,
        migrationChanges: [],
        normalizedYaml: null,
      };
    }
    try {
      parsed = yamlLoad(yamlOrObject);
    } catch (err) {
      return {
        valid: false,
        errors: [err instanceof Error ? `YAML parse error: ${err.message}` : 'Invalid YAML syntax.'],
        warnings: [],
        migrated: false,
        fromVersion: 1,
        toVersion: CURRENT_CONFIG_SCHEMA_VERSION,
        migrationChanges: [],
        normalizedYaml: null,
      };
    }
  }

  try {
    const migration = migrateConfigSchema(parsed);
    const { config } = migration;

    if (config.models.length === 0) {
      warnings.push('No local GGUF models configured; local inference will rely on Ollama discovery.');
    }
    const seenIds = new Set<string>();
    for (const m of config.models) {
      if (seenIds.has(m.id)) {
        errors.push(`Duplicate model id "${m.id}".`);
      }
      seenIds.add(m.id);
      if (m.ctx_size > 32768) {
        warnings.push(
          `Model "${m.id}" requests ctx_size=${m.ctx_size}; ensure sufficient VRAM/RAM for KV cache.`
        );
      }
      if (!m.sha256) {
        warnings.push(
          `Model "${m.id}" has no pinned sha256; Hugging Face LFS metadata will be checked when available.`
        );
      }
    }

    if ((config.runtime?.max_concurrent_models ?? 2) > 4) {
      warnings.push(
        `runtime.max_concurrent_models=${config.runtime?.max_concurrent_models} may exceed VRAM on single-GPU workstations.`
      );
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
      migrated: migration.migrated,
      fromVersion: migration.fromVersion,
      toVersion: migration.toVersion,
      migrationChanges: migration.changes,
      normalizedYaml: errors.length === 0 ? serializeConfigToYaml(config) : null,
    };
  } catch (err) {
    return {
      valid: false,
      errors: [err instanceof Error ? err.message : 'Configuration validation failed.'],
      warnings,
      migrated: false,
      fromVersion: 1,
      toVersion: CURRENT_CONFIG_SCHEMA_VERSION,
      migrationChanges: [],
      normalizedYaml: null,
    };
  }
}

let cachedConfig: OmniRunConfig | null = null;

export function ensureConfigExists(): void {
  if (!fs.existsSync(CONFIG_PATH)) {
    const defaultYaml = serializeConfigToYaml(getDefaultConfig());
    fs.writeFileSync(CONFIG_PATH, defaultYaml, 'utf8');
  }
}

export function loadConfig(): { config: OmniRunConfig; yamlText: string } {
  ensureConfigExists();
  const yamlText = fs.readFileSync(CONFIG_PATH, 'utf8');
  const parsed = yamlLoad(yamlText);
  const config = validateAndNormalizeConfig(parsed);
  cachedConfig = config;
  return { config, yamlText };
}

export function getConfig(): OmniRunConfig {
  if (cachedConfig) return cachedConfig;
  return loadConfig().config;
}

export function saveConfigFromYaml(yamlText: string): { config: OmniRunConfig; yamlText: string } {
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    throw new Error('YAML configuration payload cannot be empty.');
  }
  const parsed = yamlLoad(yamlText);
  const config = validateAndNormalizeConfig(parsed);
  const canonicalYaml = serializeConfigToYaml(config);
  const tempPath = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tempPath, canonicalYaml, 'utf8');
  fs.renameSync(tempPath, CONFIG_PATH);
  cachedConfig = config;
  return { config, yamlText: canonicalYaml };
}

export function saveConfigObject(rawConfig: unknown): { config: OmniRunConfig; yamlText: string } {
  const config = validateAndNormalizeConfig(rawConfig);
  const canonicalYaml = serializeConfigToYaml(config);
  const tempPath = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tempPath, canonicalYaml, 'utf8');
  fs.renameSync(tempPath, CONFIG_PATH);
  cachedConfig = config;
  return { config, yamlText: canonicalYaml };
}
