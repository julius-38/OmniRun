import fs from 'node:fs';
import path from 'node:path';
import { dump as yamlDump, load as yamlLoad } from 'js-yaml';
import type { OmniRunConfig, OmniRunModelConfig, RoutingMode } from '../lib/types';

export const CONFIG_PATH = path.resolve(process.cwd(), 'omnirun.yaml');

const REPO_REGEX = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const FILE_REGEX = /^[a-zA-Z0-9._-]+\.gguf$/;
const MODEL_ID_REGEX = /^[a-zA-Z0-9._:-]+$/;

export function getDefaultConfig(): OmniRunConfig {
  return {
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
    };
  }

  return yamlDump(
    {
      routing: config.routing,
      cloud: config.cloud,
      models: modelsMap,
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

  return {
    id,
    repo,
    file,
    ...(mmprojRaw ? { mmproj_file: mmprojRaw } : {}),
    ...(embeddings ? { embeddings: true } : {}),
    n_gpu_layers: nGpuLayers,
    ctx_size: ctxSize,
    ...(systemPrompt ? { system_prompt: systemPrompt } : {}),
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

  return {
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
    models,
  };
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
