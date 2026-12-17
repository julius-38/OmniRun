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

