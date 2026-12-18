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
  sha256?: string;
  signature?: string;
  vram_estimate_mb?: number;
  priority?: number;
  max_concurrency?: number;
}

export interface OmniRunRuntimeConfig {
  max_concurrent_models: number;
  vram_reserve_mb: number;
  max_queue_depth: number;
  max_concurrency_per_model: number;
  request_timeout_ms: number;
  health_check_interval_ms: number;
  max_restarts: number;
  auto_evict_lru: boolean;
}

export interface OmniRunConfig {
  schema_version?: number;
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
  runtime?: OmniRunRuntimeConfig;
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
  hasPartialDownload?: boolean;
  partialBytes?: number;
  checksumVerified?: boolean;
  verifiedSha256?: string | null;
  signatureVerified?: boolean | null;
  estimatedVramMb?: number;
  activeRequests?: number;
  queuedRequests?: number;
  healthStatus?: 'healthy' | 'degraded' | 'starting' | 'unhealthy';
  restartCount?: number;
  compatibility?: GgufCompatibilityInfo | null;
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
  disk?: {
    path: string;
    freeBytes: number;
    totalBytes: number;
    freeGB: number;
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

export interface HardwareProfile {
  tier: 'low-vram' | 'mid-vram' | 'high-vram';
  vramGB: number;
  ramGB: number;
  freeDiskGB: number;
  gpuAvailable: boolean;
  gpuName: string;
  max_seq_length: number;
  batch_size: number;
  cpu_offload: boolean;
  cpu_offload_for_large_models: boolean;
  allow_full_merge: boolean;
  badgeLabel: string;
}

export type QuantizeFormat = 'Q4_K_M' | 'Q8_0';

export interface QuantizationStatus {
  status: 'idle' | 'running' | 'completed' | 'error';
  sourceFile: string | null;
  outputFile: string | null;
  targetFormat: QuantizeFormat | null;
  progressPct: number;
  message: string | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface OmniRunMeta {
  engine: 'local' | 'cloud';
  model: string;
  reason: string;
  latency_ms: number;
  tokens_per_sec: number;
  rag?: {
    collection: string;
    mode: RagRetrievalMode;
    embeddingBackend: RagEmbeddingBackend;
    retrievedChunks: number;
    latencyMs: number;
    citations: RagCitation[];
  };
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
  estimatedVramMb?: number;
  activeRequests?: number;
  queuedRequests?: number;
  lastUsedAt?: string;
  lastHealthCheckAt?: string | null;
  healthStatus?: 'healthy' | 'degraded' | 'starting' | 'unhealthy';
  restartCount?: number;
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
  llamaQuantizePath?: string | null;
  cloudAvailable: boolean;
  configSummary: {
    default_mode: RoutingMode;
    max_local_tokens: number;
    fallback_on_local_error: boolean;
    default_cloud_model: string;
    reasoning_cloud_model: string;
  };
  hardware: HardwareTelemetry;
  hardwareProfile: HardwareProfile;
  hardwareMatrix?: HardwareMatrixReport;
  scheduler?: ModelSchedulerState;
  llamaVersion?: LlamaVersionInfo;
  activeAlertCount?: number;
  storage: StorageBreakdown;
  quantizationStatus?: QuantizationStatus;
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

export type TrainJobStatus = 'idle' | 'running' | 'completed' | 'stopped' | 'error';

export type TrainExecutionMode = 'local-python' | 'cloud-sandbox-sim';

export interface TrainDatasetPreviewRow {
  index: number;
  messageCount: number;
  messages: Array<{ role: string; content: string }>;
}

export interface TrainDatasetInfo {
  datasetId: string;
  filename: string;
  path: string;
  rowCount: number;
  sizeBytes: number;
  uploadedAt: string;
  previewRows: TrainDatasetPreviewRow[];
}

export interface TrainHyperparameters {
  jobName: string;
  baseModel: string;
  datasetId: string;
  loraR: number;
  loraAlpha: number;
  learningRate: number;
  epochs: number;
  batchSize: number;
  maxSeqLength: number;
  useLiger: boolean;
  cpuOffload: boolean;
  allowFullMerge?: boolean;
  convertToGguf: boolean;
}

export interface TrainMetricPoint {
  step: number;
  totalSteps: number;
  loss: number;
  lr: number;
  vramGb: number;
  timestamp: string;
}

export interface TrainLogEntry {
  id: string;
  timestamp: string;
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
}

export interface TrainStatusPayload {
  status: TrainJobStatus;
  mode: TrainExecutionMode;
  stage: string;
  currentJob: TrainHyperparameters | null;
  jobJsonPath: string | null;
  cliCommand: string | null;
  outputDir: string | null;
  ggufPath: string | null;
  dataset: TrainDatasetInfo | null;
  metrics: TrainMetricPoint[];
  logs: TrainLogEntry[];
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export type MergeMethod = 'slerp' | 'ties' | 'dare_ties';

export interface MergeModelEntry {
  model: string;
  weight: number;
  density: number;
}

export interface MergeConfigInput {
  jobName: string;
  method: MergeMethod;
  baseModel: string;
  models: MergeModelEntry[];
  slerpT: number;
  useLayerGradient: boolean;
  dtype: 'bfloat16' | 'float16';
  cuda: boolean;
  convertToGguf: boolean;
  registerInConfig: boolean;
  customYaml?: string;
}

export interface MergeStatusPayload {
  status: TrainJobStatus;
  mode: 'local-mergekit' | 'cloud-sandbox-sim';
  stage: string;
  mergekitAvailable: boolean;
  jobName: string | null;
  yamlPath: string | null;
  outputDir: string | null;
  ggufPath: string | null;
  registeredModelId: string | null;
  cliCommand: string | null;
  logs: TrainLogEntry[];
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export type ScratchPresetId = 'nano' | 'micro' | 'small' | 'custom';

export interface ScratchCorpusInfo {
  corpusId: string;
  filename: string;
  path: string;
  sizeBytes: number;
  charCount: number;
  lineCount: number;
  previewText: string;
  uploadedAt: string;
}

export interface ScratchHyperparameters {
  jobName: string;
  preset: ScratchPresetId;
  corpusId: string;
  hiddenSize: number;
  numHiddenLayers: number;
  numAttentionHeads: number;
  vocabSize: number;
  contextLength: number;
  steps: number;
  batchSize: number;
  learningRate: number;
}

export interface ScratchMetricPoint {
  step: number;
  totalSteps: number;
  loss: number;
  perplexity: number;
  tokPerSec: number;
  sampleText?: string;
  timestamp: string;
}

export interface ScratchStatusPayload {
  status: TrainJobStatus;
  mode: TrainExecutionMode;
  stage: string;
  currentJob: ScratchHyperparameters | null;
  jobJsonPath: string | null;
  cliCommand: string | null;
  outputDir: string | null;
  paramCount: number | null;
  corpus: ScratchCorpusInfo | null;
  metrics: ScratchMetricPoint[];
  logs: TrainLogEntry[];
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export type BenchmarkPromptPresetId =
  | 'short-qa'
  | 'code-gen'
  | 'reasoning'
  | 'long-context'
  | 'custom';

export type BenchmarkJobStatus =
  | 'idle'
  | 'loading'
  | 'warmup'
  | 'running'
  | 'completed'
  | 'stopped'
  | 'error';

export type BenchmarkExecutionMode = 'local-llama' | 'cloud-sandbox-sim';

export interface BenchmarkConfigInput {
  modelId: string;
  promptPreset: BenchmarkPromptPresetId;
  customPrompt?: string;
  maxTokens: number;
  iterations: number;
  warmupRuns: number;
  temperature: number;
  cachePrompt: boolean;
}

export interface BenchmarkLiveSample {
  seq: number;
  iteration: number;
  tokenIndex: number;
  elapsedMs: number;
  itlMs: number;
  instantTokPerSec: number;
  cumulativeTokPerSec: number;
  timestamp: string;
}

export interface BenchmarkIterationResult {
  iteration: number;
  ttftMs: number;
  totalMs: number;
  genMs: number;
  promptTokens: number;
  completionTokens: number;
  promptTokPerSec: number;
  genTokPerSec: number;
  meanItlMs: number;
  p95ItlMs: number;
  outputPreview: string;
}

export interface BenchmarkSummary {
  avgTtftMs: number;
  minTtftMs: number;
  maxTtftMs: number;
  avgGenTokPerSec: number;
  peakGenTokPerSec: number;
  avgPromptTokPerSec: number;
  meanItlMs: number;
  p95ItlMs: number;
  totalCompletionTokens: number;
  totalPromptTokens: number;
}

export interface BenchmarkHistoryEntry {
  id: string;
  timestamp: string;
  modelId: string;
  modelLabel: string;
  mode: BenchmarkExecutionMode;
  promptPreset: BenchmarkPromptPresetId;
  maxTokens: number;
  iterations: number;
  warmupRuns: number;
  cachePrompt: boolean;
  hardwareLabel: string;
  summary: BenchmarkSummary;
  runs: BenchmarkIterationResult[];
}

export interface BenchmarkStatusPayload {
  status: BenchmarkJobStatus;
  mode: BenchmarkExecutionMode;
  stage: string;
  currentConfig: BenchmarkConfigInput | null;
  currentIteration: number;
  totalIterations: number;
  liveTtftMs: number | null;
  liveGenTokPerSec: number;
  livePeakTokPerSec: number;
  livePromptTokPerSec: number | null;
  liveTokensGenerated: number;
  liveElapsedMs: number;
  liveOutputText: string;
  samples: BenchmarkLiveSample[];
  completedRuns: BenchmarkIterationResult[];
  summary: BenchmarkSummary | null;
  history: BenchmarkHistoryEntry[];
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export type SecurityRole = 'admin' | 'operator' | 'member' | 'viewer';

export type ApiKeyScope =
  | 'inference'
  | 'tools'
  | 'models'
  | 'benchmark'
  | 'train'
  | 'build'
  | 'admin';

export interface UserQuotaLimits {
  rpm: number;
  maxTokensPerRequest: number;
  dailyTokenQuota: number;
}

export interface SecurityUserView {
  id: string;
  username: string;
  displayName: string;
  role: SecurityRole;
  disabled: boolean;
  allowedModels: string[];
  allowedTools: string[];
  limits: UserQuotaLimits;
  tenantDir: string;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface ApiKeyView {
  id: string;
  userId: string;
  username: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[];
  rpmOverride: number | null;
  dailyTokenQuotaOverride: number | null;
  revoked: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

export interface EncryptedSecretView {
  name: string;
  maskedPreview: string;
  description: string;
  updatedAt: string;
  updatedBy: string;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  actorId: string | null;
  actorUsername: string;
  actorRole: SecurityRole | 'anonymous';
  authMethod: 'session' | 'api_key' | 'anonymous';
  action: string;
  resource: string;
  outcome: 'allow' | 'deny' | 'error';
  ip: string;
  detail?: string;
}

export interface SecurityPolicyConfig {
  corsAllowedOrigins: string[];
  requireAuthOnLoopback: boolean;
  defaultLimits: UserQuotaLimits;
}

export interface TenantUsageSnapshot {
  userId: string;
  dateUtc: string;
  tokensUsedToday: number;
  dailyTokenQuota: number;
  requestsLastMinute: number;
  rpmLimit: number;
  maxTokensPerRequest: number;
}

export interface NetworkPostureInfo {
  host: string;
  port: number;
  isLoopbackOnly: boolean;
  authEnforced: boolean;
  adminPasswordEnvOverride: boolean;
  masterKeySource: 'env' | 'local-keyfile';
}

export interface AuthStatusPayload {
  setupRequired: boolean;
  authenticated: boolean;
  user: SecurityUserView | null;
  authMethod: 'session' | 'api_key' | null;
  usage: TenantUsageSnapshot | null;
  network: NetworkPostureInfo;
  policy: SecurityPolicyConfig;
}

export type HardwareVendor = 'nvidia' | 'amd' | 'intel' | 'apple' | 'cpu';
export type HardwareBackend = 'cuda' | 'rocm' | 'metal' | 'sycl' | 'vulkan' | 'cpu';

export interface HardwareAcceleratorInfo {
  vendor: HardwareVendor;
  backend: HardwareBackend;
  name: string;
  available: boolean;
  unifiedMemory: boolean;
  vramTotalMB: number;
  vramUsedMB: number;
  vramFreeMB: number;
  utilizationPct: number;
  driverOrRuntime: string;
  recommendedFlags: string[];
  notes: string;
}

export interface HardwareMatrixReport {
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  simdFeatures: string[];
  preferredBackend: HardwareBackend;
  accelerators: HardwareAcceleratorInfo[];
  supportedTargets: Array<{
    target: 'CPU' | 'NVIDIA' | 'AMD' | 'Intel' | 'Apple Silicon';
    backend: HardwareBackend;
    detected: boolean;
    status: 'active' | 'available' | 'not-present';
    summary: string;
  }>;
  detectedAt: string;
}

export interface GgufCompatibilityInfo {
  validHeader: boolean;
  magic: string;
  ggufVersion: number | null;
  tensorCount: number | null;
  kvCount: number | null;
  architecture: string | null;
  quantization: string | null;
  fileSizeBytes: number;
  estimatedVramMb: number;
  minLlamaBuild: number | null;
  compatible: boolean;
  warnings: string[];
  migrationHint: string | null;
}

export interface LlamaVersionInfo {
  binaryPath: string | null;
  available: boolean;
  rawVersion: string | null;
  buildNumber: number | null;
  commitHash: string | null;
  minSupportedBuild: number;
  compatible: boolean;
  upgradeAdvice: string | null;
}

export interface RequestQueueSnapshot {
  totalActive: number;
  totalQueued: number;
  maxQueueDepth: number;
  maxConcurrencyPerModel: number;
  totalCompleted: number;
  totalRejected: number;
  perModel: Record<
    string,
    {
      active: number;
      queued: number;
      maxConcurrency: number;
    }
  >;
}

export interface ModelSchedulerState {
  maxConcurrentModels: number;
  loadedModelsCount: number;
  vramBudgetMb: number;
  vramAllocatedMb: number;
  vramReserveMb: number;
  autoEvictLru: boolean;
  evictionsCount: number;
  totalRestarts: number;
  queue: RequestQueueSnapshot;
  models: ActiveProcessInfo[];
}

export interface StructuredLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  component: string;
  traceId?: string;
  message: string;
  meta?: Record<string, unknown>;
}

export interface TraceSpan {
  spanId: string;
  traceId: string;
  name: string;
  component: string;
  startedAt: string;
  durationMs: number;
  status: 'ok' | 'error';
  attributes: Record<string, string | number | boolean>;
}

export type AlertSeverity = 'info' | 'warning' | 'critical';

export interface ActiveAlert {
  id: string;
  code: string;
  severity: AlertSeverity;
  title: string;
  message: string;
  triggeredAt: string;
  lastSeenAt: string;
  count: number;
  acknowledged: boolean;
  acknowledgedBy?: string;
  acknowledgedAt?: string;
}

export interface BackupManifest {
  id: string;
  label: string;
  createdAt: string;
  createdBy: string;
  appVersion: string;
  schemaVersion: number;
  sizeBytes: number;
  sha256: string;
  includedFiles: string[];
  verified: boolean;
}

export interface CrashReportEntry {
  id: string;
  timestamp: string;
  kind: 'uncaughtException' | 'unhandledRejection' | 'processCrash' | 'manualDiagnostic';
  name: string;
  message: string;
  stackPreview: string;
  appVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  checkedAt: string;
  sourceUrl: string | null;
  signatureStatus: 'verified' | 'unsigned' | 'unconfigured' | 'invalid';
  releaseNotesUrl: string | null;
  status: 'up-to-date' | 'update-available' | 'offline' | 'error';
  message: string;
}

export interface ConfigValidationReport {
  valid: boolean;
  errors: string[];
  warnings: string[];
  migrated: boolean;
  fromVersion: number;
  toVersion: number;
  migrationChanges: string[];
  normalizedYaml: string | null;
}

export interface ModelMigrationReport {
  scannedFiles: number;
  compatibleCount: number;
  warningCount: number;
  resumablePartials: Array<{
    filename: string;
    bytesDownloaded: number;
    expectedSha256: string | null;
  }>;
  migratedLegacyFiles: string[];
  llamaVersion: LlamaVersionInfo;
  models: Array<{
    modelId: string;
    file: string;
    downloaded: boolean;
    compatibility: GgufCompatibilityInfo | null;
  }>;
}

export interface MetricsSnapshot {
  uptimeSeconds: number;
  draining: boolean;
  inFlightHttpRequests: number;
  httpRequestsTotal: number;
  httpErrors5xxTotal: number;
  inferenceRequestsTotal: number;
  inferenceTokensTotal: number;
  queueRejectionsTotal: number;
  modelRestartsTotal: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
}

export interface OpsOverviewPayload {
  appVersion: string;
  nodeVersion: string;
  draining: boolean;
  metrics: MetricsSnapshot;
  scheduler: ModelSchedulerState;
  hardwareMatrix: HardwareMatrixReport;
  llamaVersion: LlamaVersionInfo;
  alerts: ActiveAlert[];
  traces: TraceSpan[];
  logs: StructuredLogEntry[];
  backups: BackupManifest[];
  crashes: CrashReportEntry[];
  updateCheck: UpdateCheckResult | null;
}

// --- Local Knowledge Base & Hybrid RAG Types ---

export type RagChunkingMode = 'auto' | 'code' | 'markdown' | 'fixed';
export type RagRetrievalMode = 'hybrid' | 'dense' | 'bm25';
export type RagEmbeddingBackend = 'llama-local' | 'gemini-embedding' | 'hashed-projection';

export interface RagCitation {
  index: number;
  chunkId: string;
  documentId: string;
  relativePath: string;
  language: string;
  symbolName: string | null;
  startLine: number;
  endLine: number;
  score: number;
  excerpt: string;
}

export interface OmniRunRagRequestOptions {
  collection: string;
  top_k?: number;
  mode?: RagRetrievalMode;
  min_score?: number;
  include_citations?: boolean;
  max_context_tokens?: number;
}

export interface RagDocumentInfo {
  id: string;
  relativePath: string;
  language: string;
  sourceType: 'folder' | 'upload' | 'note';
  sizeBytes: number;
  contentHash: string;
  chunkCount: number;
  updatedAt: string;
}

export interface RagCollectionSummary {
  id: string;
  name: string;
  description: string;
  ownerId: string;
  ownerUsername: string;
  shared: boolean;
  chunkingMode: RagChunkingMode;
  linkedFolderPath: string | null;
  lastSyncedAt: string | null;
  embeddingBackend: RagEmbeddingBackend;
  embeddingDims: number;
  documentCount: number;
  chunkCount: number;
  totalBytes: number;
  createdAt: string;
  updatedAt: string;
}

export interface RagCollectionDetailPayload {
  collection: RagCollectionSummary;
  documents: RagDocumentInfo[];
}

export interface RagSearchHit {
  rank: number;
  chunkId: string;
  documentId: string;
  relativePath: string;
  language: string;
  symbolName: string | null;
  startLine: number;
  endLine: number;
  text: string;
  tokenEstimate: number;
  score: number;
  bm25Score: number;
  vectorScore: number;
}

export interface RagQueryResponse {
  collectionId: string;
  query: string;
  mode: RagRetrievalMode;
  embeddingBackend: RagEmbeddingBackend;
  latencyMs: number;
  totalChunksSearched: number;
  hits: RagSearchHit[];
  citations: RagCitation[];
}

export interface RagFolderIndexResult {
  collectionId: string;
  folderPath: string;
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  skipped: number;
  totalDocuments: number;
  totalChunks: number;
  embeddingBackend: RagEmbeddingBackend;
  durationMs: number;
}



