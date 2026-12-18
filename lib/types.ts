export type RuntimeMode = 'local' | 'cloud-sandbox';

export type RoutingMode = 'auto' | 'local' | 'cloud';

export interface OmniRunModelConfig {
  id: string;
  repo: string;
  file: string;
  mmproj_file?: string;
  embeddings?: boolean;
  n_gpu_layers: number;
  ctx_size: number;
  system_prompt?: string;
}

export interface OmniRunConfig {
  routing: {
    default_mode: RoutingMode;
    max_local_tokens: number;
    complexity_triggers: string[];
    fallback_on_local_error: boolean;
  };
  cloud: {
    default_model: string;
    reasoning_model: string;
    temperature: number;
  };
  models: OmniRunModelConfig[];
  tools?: OmniRunToolsConfig;
}

export type BuiltinToolId =
  | 'weather_time'
  | 'web_search'
  | 'fetch_url'
  | 'rss_read'
  | 'playwright_browse'
  | 'home_assistant';

export type ToolCategory = 'data' | 'browser' | 'physical';

export interface ToolParameterSchema {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object';
  required?: boolean;
  description: string;
}

export interface RssPreset {
  label: string;
  url: string;
}

export interface CustomWebhookTool {
  id: string;
  name: string;
  description: string;
  category: 'data' | 'physical';
  method: 'GET' | 'POST' | 'PUT';
  url: string;
  headers?: Record<string, string>;
  body_template?: string;
  parameters?: ToolParameterSchema[];
}

export interface OmniRunToolsConfig {
  enabled_builtins: BuiltinToolId[];
  playwright: {
    headless: boolean;
    timeout_ms: number;
    executable_path?: string;
  };
  rss_presets: RssPreset[];
  home_assistant: {
    base_url?: string;
    token_env: string;
  };
  webhooks: CustomWebhookTool[];
}

export interface OpenToolDescriptor {
  id: string;
  name: string;
  displayName: string;
  description: string;
  category: ToolCategory;
  kind: 'builtin' | 'webhook';
  enabled: boolean;
  configured: boolean;
  statusHint?: string;
  parameters: ToolParameterSchema[];
}

export interface PlaywrightStatus {
  available: boolean;
  executablePath: string | null;
  source: 'env' | 'config' | 'system' | 'playwright-cache' | 'none';
  message: string;
}

export interface ToolsRegistryPayload {
  tools: OpenToolDescriptor[];
  playwright: PlaywrightStatus;
  homeAssistant: {
    configured: boolean;
    baseUrl: string | null;
    tokenEnv: string;
    tokenPresent: boolean;
  };
  rssPresets: RssPreset[];
  webhooks: CustomWebhookTool[];
}

export interface ExtractedTable {
  caption?: string;
  headers: string[];
  rows: string[][];
  rowCount: number;
  columnCount: number;
}

export interface PlaywrightBrowseOutput {
  engine: 'playwright-chromium' | 'http-fallback';
  action: string;
  url: string;
  title: string;
  notice?: string;
  screenshotUrl?: string;
  screenshotFile?: string;
  screenshotBytes?: number;
  fullPage?: boolean;
  tables: ExtractedTable[];
  textExcerpt: string;
  links?: Array<{ text: string; href: string }>;
}

export interface RssFeedItem {
  title: string;
  link: string;
  published: string;
  publishedIso?: string;
  author?: string;
  categories?: string[];
  summary: string;
}

export interface RssFeedOutput {
  feedFormat: 'rss' | 'atom';
  feedTitle: string;
  feedDescription?: string;
  feedLink?: string;
  url: string;
  query?: string;
  sinceHours?: number;
  totalFeedItems: number;
  matchedCount: number;
  itemCount: number;
  items: RssFeedItem[];
}

export interface ToolExecutionResult {
  ok: boolean;
  toolId: string;
  displayName: string;
  category: ToolCategory;
  summary: string;
  output: unknown;
  durationMs: number;
  error?: string;
}

export type ToolStepStatus =
  | 'pending_approval'
  | 'running'
  | 'completed'
  | 'denied'
  | 'error';

export interface ToolStepRecord {
  id: string;
  toolId: string;
  displayName: string;
  category: ToolCategory;
  thought?: string;
  args: Record<string, unknown>;
  status: ToolStepStatus;
  summary?: string;
  output?: unknown;
  error?: string;
  durationMs?: number;
}

export type LocalModelStatus =
  | 'not_downloaded'
  | 'downloading'
  | 'downloaded'
  | 'starting'
  | 'loaded'
  | 'error';

export interface ConfiguredModelState extends OmniRunModelConfig {
  localPath: string;
  downloaded: boolean;
  sizeBytes: number | null;
  mmprojDownloaded: boolean;
  mmprojSizeBytes: number | null;
  status: LocalModelStatus;
  downloadProgress: number;
  bytesDownloaded: number;
  totalBytes: number | null;
  port: number | null;
  pid: number | null;
  error: string | null;
}

export interface OllamaModelInfo {
  id: string;
  name: string;
  tag: string;
  digest: string;
  blobPath: string;
  sizeBytes: number;
  sourceDir: string;
  status: 'downloaded' | 'starting' | 'loaded' | 'error';
  port: number | null;
  pid: number | null;
  error: string | null;
}

export interface HardwareTelemetry {
  cpu: {
    usagePct: number;
    cores: number;
    model: string;
    loadAvg1m: number;
  };
  memory: {
    usedBytes: number;
    totalBytes: number;
    usagePct: number;
  };
  gpu: {
    available: boolean;
    label: string;
    name: string;
    memoryUsedMB: number;
    memoryTotalMB: number;
    utilizationPct: number;
  };
}

export interface OmniRunMeta {
  engine: 'local' | 'cloud';
  model: string;
  reason: string;
  latency_ms: number;
  tokens_per_sec: number;
}

export interface TelemetryEntry {
  id: string;
  timestamp: string;
  engine: 'local' | 'cloud';
  model: string;
  requestedModel: string;
  reason: string;
  latency_ms: number;
  tokens_per_sec: number;
  promptTokens: number;
  completionTokens: number;
  status: 'ok' | 'error';
  errorMessage?: string;
}

export interface ActiveProcessInfo {
  modelId: string;
  port: number;
  pid: number;
  status: 'starting' | 'loaded';
  startedAt: string;
  modelPath: string;
  mmprojPath?: string;
  embeddings?: boolean;
}

export interface ProcessLogEntry {
  id: string;
  timestamp: string;
  modelId: string;
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
}

export interface StorageBreakdown {
  modelsDir: string;
  totalBytes: number;
  fileCount: number;
  files: Array<{
    name: string;
    sizeBytes: number;
    referencedBy: string[];
  }>;
}

export interface TelemetryPayload {
  runtimeMode: RuntimeMode;
  llamaServerPath: string | null;
  cloudAvailable: boolean;
  configSummary: {
    default_mode: RoutingMode;
    max_local_tokens: number;
    fallback_on_local_error: boolean;
    default_cloud_model: string;
    reasoning_cloud_model: string;
  };
  hardware: HardwareTelemetry;
  storage: StorageBreakdown;
  activeModels: ActiveProcessInfo[];
  configuredModels: ConfiguredModelState[];
  ollamaModels: OllamaModelInfo[];
  recentRequests: TelemetryEntry[];
}

export interface ChatImagePart {
  type: 'image_url';
  image_url: {
    url: string;
    detail?: 'auto' | 'low' | 'high';
  };
}

export interface ChatTextPart {
  type: 'text';
  text: string;
}

export interface ChatFilePart {
  type: 'file';
  file: {
    name: string;
    mimeType: string;
    data: string;
    sizeBytes?: number;
  };
}

export type ChatContentPart = ChatTextPart | ChatImagePart | ChatFilePart;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatContentPart[];
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'image' | 'pdf' | 'text';
  dataUrl: string;
}

export interface HfRepoSummary {
  id: string;
  author: string;
  downloads: number;
  likes: number;
  lastModified: string;
  tags: string[];
}

export interface HfModelFile {
  filename: string;
  sizeBytes: number;
  isMmproj: boolean;
  quantLabel: string | null;
}

export type VoiceSttEngine = 'auto' | 'browser' | 'gemini';
export type VoiceTtsEngine = 'auto' | 'browser' | 'gemini';
export type GeminiTtsVoice = 'Kore' | 'Zephyr' | 'Puck' | 'Fenrir' | 'Charon';
export type AvatarRoamMode = 'walkway' | 'free' | 'pinned';
export type AvatarBotState = 'idle' | 'walking' | 'listening' | 'thinking' | 'speaking';

export interface VoicePreferences {
  voiceModeEnabled: boolean;
  handsFreeLoop: boolean;
  sttEngine: VoiceSttEngine;
  ttsEngine: VoiceTtsEngine;
  geminiVoice: GeminiTtsVoice;
  speechRate: number;
  roamMode: AvatarRoamMode;
}

