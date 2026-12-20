import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  ActiveProcessInfo,
  ChatMessage,
  ConfiguredModelState,
  LlamaVersionInfo,
  ModelMigrationReport,
  ModelSchedulerState,
  OllamaModelInfo,
  OmniRunModelConfig,
  ProcessLogEntry,
  QuantizationStatus,
  QuantizeFormat,
  RuntimeMode,
  StorageBreakdown,
} from '../lib/types';
import { getConfig, getDefaultRuntimeConfig, saveConfigObject } from './config';
import {
  computeFileSha256,
  detectLlamaServerVersion,
  inspectGgufFile,
  verifyEd25519Signature,
} from './ggufInspect';
import { detectHardwareMatrix, estimateModelVramMb } from './hardwareMatrix';
import {
  InferenceQueueManager,
  planModelEvictions,
  QueueBackpressureError,
} from './modelScheduler';
import { observability } from './observability';
import { getDiscoveredOllamaModels } from './ollamaScanner';

export { QueueBackpressureError };

const OMNIRUN_DATA_DIR = process.env.OMNIRUN_DATA_DIR?.trim()
  ? path.resolve(process.env.OMNIRUN_DATA_DIR.trim())
  : path.resolve(os.homedir(), '.omnirun');
const OMNIRUN_MODELS_DIR = path.join(OMNIRUN_DATA_DIR, 'models');
const PORT_MIN = 11500;
const PORT_MAX = 11599;
const MAX_LOG_ENTRIES = 250;

interface ActiveLlamaProcess {
  modelId: string;
  port: number;
  pid: number;
  process: ChildProcess;
  status: 'starting' | 'loaded';
  startedAt: string;
  lastUsedAtMs: number;
  modelPath: string;
  mmprojPath?: string;
  embeddings?: boolean;
  systemPrompt?: string;
  ctxSize: number;
  estimatedVramMb: number;
  priority: number;
  maxConcurrency: number;
  healthStatus: 'healthy' | 'degraded' | 'starting' | 'unhealthy';
  lastHealthCheckAt: string | null;
  consecutiveHealthFailures: number;
  restartCount: number;
  intentionalStop?: boolean;
}

interface VerifiedSidecar {
  sha256: string;
  verifiedAt: string;
  signatureVerified: boolean | null;
}

interface DownloadState {
  progress: number;
  bytesDownloaded: number;
  totalBytes: number | null;
  status: 'downloading' | 'error';
  error: string | null;
}

export class DownloadCancelledError extends Error {
  constructor(message = 'Download stopped by user.') {
    super(message);
    this.name = 'DownloadCancelledError';
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectLlamaServerBinary(): {
  runtimeMode: RuntimeMode;
  llamaServerPath: string | null;
} {
  const explicit = process.env.LLAMA_SERVER_BIN?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (isExecutableFile(resolved)) {
      return { runtimeMode: 'local', llamaServerPath: resolved };
    }
  }

  const envPath = process.env.PATH || '';
  const pathDirs = envPath.split(path.delimiter).filter(Boolean);
  const binNames = process.platform === 'win32' ? ['llama-server.exe', 'llama-server'] : ['llama-server'];

  for (const dir of pathDirs) {
    for (const binName of binNames) {
      const candidate = path.join(dir, binName);
      if (isExecutableFile(candidate)) {
        return { runtimeMode: 'local', llamaServerPath: candidate };
      }
    }
  }

  return { runtimeMode: 'cloud-sandbox', llamaServerPath: null };
}

export function detectLlamaQuantizeBinary(llamaServerPath: string | null): string | null {
  const explicit = process.env.LLAMA_QUANTIZE_BIN?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (isExecutableFile(resolved)) {
      return resolved;
    }
  }

  const binNames =
    process.platform === 'win32'
      ? ['llama-quantize.exe', 'llama-quantize']
      : ['llama-quantize'];

  if (llamaServerPath) {
    const siblingDir = path.dirname(llamaServerPath);
    for (const binName of binNames) {
      const candidate = path.join(siblingDir, binName);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  const envPath = process.env.PATH || '';
  const pathDirs = envPath.split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const binName of binNames) {
      const candidate = path.join(dir, binName);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

class LlamaManager {
  public runtimeMode: RuntimeMode = 'cloud-sandbox';
  public llamaServerPath: string | null = null;
  public llamaQuantizePath: string | null = null;
  private activeProcesses = new Map<string, ActiveLlamaProcess>();
  private downloadStates = new Map<string, DownloadState>();
  private modelErrors = new Map<string, string>();
  private downloadPromises = new Map<string, Promise<string>>();
  private downloadAbortControllers = new Map<string, AbortController>();
  private loadPromises = new Map<string, Promise<ActiveProcessInfo>>();
  private processLogs: ProcessLogEntry[] = [];
  private quantizePromise: Promise<void> | null = null;
  private readonly queueManager = new InferenceQueueManager();
  private restartCounts = new Map<string, number>();
  private recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private healthMonitorTimer: ReturnType<typeof setInterval> | null = null;
  private evictionsCount = 0;
  private totalRestarts = 0;
  private vramBudgetMb = 0;
  private cachedLlamaVersion: LlamaVersionInfo | null = null;
  private quantizationStatus: QuantizationStatus = {
    status: 'idle',
    sourceFile: null,
    outputFile: null,
    targetFormat: null,
    progressPct: 0,
    message: null,
    error: null,
    startedAt: null,
    finishedAt: null,
  };

  constructor() {
    const detected = detectLlamaServerBinary();
    this.runtimeMode = detected.runtimeMode;
    this.llamaServerPath = detected.llamaServerPath;
    this.llamaQuantizePath = detectLlamaQuantizeBinary(detected.llamaServerPath);
    this.syncRuntimeConfig();
    this.startHealthMonitor();
    void this.refreshLlamaVersion();
  }

  public syncRuntimeConfig(): void {
    const rt = getConfig().runtime ?? getDefaultRuntimeConfig();
    this.queueManager.configure({
      maxQueueDepth: rt.max_queue_depth,
      defaultMaxConcurrencyPerModel: rt.max_concurrency_per_model,
    });
  }

  public async refreshLlamaVersion(): Promise<LlamaVersionInfo> {
    this.cachedLlamaVersion = await detectLlamaServerVersion(this.llamaServerPath);
    return this.cachedLlamaVersion;
  }

  public getLlamaVersion(): LlamaVersionInfo {
    if (this.cachedLlamaVersion) return this.cachedLlamaVersion;
    return {
      binaryPath: this.llamaServerPath,
      available: Boolean(this.llamaServerPath),
      rawVersion: null,
      buildNumber: null,
      commitHash: null,
      minSupportedBuild: 3500,
      compatible: Boolean(this.llamaServerPath),
      upgradeAdvice: this.llamaServerPath
        ? null
        : 'Install llama.cpp (llama-server) locally for GGUF inference.',
    };
  }

  private startHealthMonitor(): void {
    if (this.healthMonitorTimer) return;
    const rt = getConfig().runtime ?? getDefaultRuntimeConfig();
    const intervalMs = Math.max(5000, rt.health_check_interval_ms);
    this.healthMonitorTimer = setInterval(() => {
      void this.runHealthChecks();
    }, intervalMs);
    this.healthMonitorTimer.unref?.();
  }

  private async runHealthChecks(): Promise<void> {
    const rt = getConfig().runtime ?? getDefaultRuntimeConfig();
    for (const proc of Array.from(this.activeProcesses.values())) {
      if (proc.status !== 'loaded') continue;
      try {
        const res = await fetch(`http://127.0.0.1:${proc.port}/health`, {
          signal: AbortSignal.timeout(2500),
        });
        proc.lastHealthCheckAt = new Date().toISOString();
        if (res.ok) {
          proc.healthStatus = 'healthy';
          proc.consecutiveHealthFailures = 0;
        } else {
          proc.consecutiveHealthFailures += 1;
          proc.healthStatus = proc.consecutiveHealthFailures >= 2 ? 'unhealthy' : 'degraded';
        }
      } catch {
        proc.lastHealthCheckAt = new Date().toISOString();
        proc.consecutiveHealthFailures += 1;
        proc.healthStatus = proc.consecutiveHealthFailures >= 2 ? 'unhealthy' : 'degraded';
      }

      if (proc.consecutiveHealthFailures >= 3) {
        this.appendLog(
          proc.modelId,
          'stderr',
          `Health probe failed 3 consecutive times on :${proc.port}; initiating recovery.`
        );
        observability.log(
          'warn',
          'health-monitor',
          `Model "${proc.modelId}" failed 3 consecutive health checks; triggering recovery.`,
          { port: proc.port, pid: proc.pid }
        );
        await this.unloadModel(proc.modelId);
        this.scheduleAutoRecovery(proc.modelId, rt.max_restarts);
      }
    }
    this.syncObservabilityGauges();
  }

  private scheduleAutoRecovery(modelId: string, maxRestarts: number): void {
    if (maxRestarts <= 0 || this.runtimeMode !== 'local') return;
    const attempts = (this.restartCounts.get(modelId) ?? 0) + 1;
    if (attempts > maxRestarts) {
      const msg = `Auto-recovery halted for "${modelId}" after ${maxRestarts} failed restart attempts.`;
      this.modelErrors.set(modelId, msg);
      this.appendLog(modelId, 'stderr', msg);
      observability.raiseAlert('MODEL_CRASH_LOOP', 'critical', 'Model crash loop detected', msg);
      return;
    }

    this.restartCounts.set(modelId, attempts);
    this.totalRestarts += 1;
    observability.recordModelRestart(modelId, attempts);

    const delayMs = Math.min(30_000, 1500 * 2 ** (attempts - 1));
    this.appendLog(
      modelId,
      'system',
      `Scheduling automatic recovery attempt ${attempts}/${maxRestarts} in ${delayMs}ms...`
    );

    const existing = this.recoveryTimers.get(modelId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.recoveryTimers.delete(modelId);
      void this.loadModel(modelId).catch((err) => {
        const msg = err instanceof Error ? err.message : 'Auto-recovery failed.';
        this.appendLog(modelId, 'stderr', `Recovery attempt ${attempts} failed: ${msg}`);
      });
    }, delayMs);
    timer.unref?.();
    this.recoveryTimers.set(modelId, timer);
  }

  private syncObservabilityGauges(): void {
    const q = this.queueManager.getSnapshot();
    let vramAllocated = 0;
    for (const proc of this.activeProcesses.values()) {
      vramAllocated += proc.estimatedVramMb;
    }
    observability.updateRuntimeGauges({
      loadedModels: this.activeProcesses.size,
      queueDepth: q.totalQueued,
      activeInference: q.totalActive,
      vramUsedMb: vramAllocated,
    });
  }

  public refreshDetection(): {
    runtimeMode: RuntimeMode;
    llamaServerPath: string | null;
    llamaQuantizePath: string | null;
  } {
    const detected = detectLlamaServerBinary();
    this.runtimeMode = detected.runtimeMode;
    this.llamaServerPath = detected.llamaServerPath;
    this.llamaQuantizePath = detectLlamaQuantizeBinary(detected.llamaServerPath);
    void this.refreshLlamaVersion();
    return {
      ...detected,
      llamaQuantizePath: this.llamaQuantizePath,
    };
  }

  public getQuantizationStatus(): QuantizationStatus {
    return { ...this.quantizationStatus };
  }

  private deriveQuantizedFilename(sourceFilename: string, targetFormat: QuantizeFormat): string {
    const base = sourceFilename.replace(/\.gguf$/i, '');
    const stripped = base.replace(
      /-(?:IQ\d+_[A-Z0-9_]+|Q\d+_[A-Z0-9_]+|Q\d+_\d+|F16|BF16|F32)$/i,
      ''
    );
    const candidate = `${stripped || base}-${targetFormat}.gguf`;
    if (candidate.toLowerCase() === sourceFilename.toLowerCase()) {
      return `${base}-re-${targetFormat}.gguf`;
    }
    return candidate;
  }

  public async quantizeModel(params: {
    filename?: string;
    modelId?: string;
    targetFormat: QuantizeFormat;
    registerInConfig?: boolean;
  }): Promise<{
    outputFile: string;
    outputPath: string;
    sizeBytes: number;
    registeredModelId: string | null;
    status: QuantizationStatus;
  }> {
    if (params.targetFormat !== 'Q4_K_M' && params.targetFormat !== 'Q8_0') {
      throw new Error('Unsupported quantization format. Choose Q4_K_M or Q8_0.');
    }
    if (this.quantizePromise) {
      throw new Error('A model quantization job is already running.');
    }

    const config = getConfig();
    let sourceFilename = '';
    let sourceModelCfg: OmniRunModelConfig | undefined;

    if (params.modelId) {
      sourceModelCfg = config.models.find((m) => m.id === params.modelId);
      if (!sourceModelCfg) {
        throw new Error(`Model "${params.modelId}" not found in omnirun.yaml.`);
      }
      sourceFilename = sourceModelCfg.file;
    } else if (params.filename) {
      sourceFilename = path.basename(params.filename.trim());
      sourceModelCfg = config.models.find((m) => m.file === sourceFilename);
    }

    if (!sourceFilename || !/^[a-zA-Z0-9._-]+\.gguf$/i.test(sourceFilename)) {
      throw new Error('Select a valid downloaded .gguf file to quantize.');
    }

    const sourcePath = this.getSafeFilePath(sourceFilename);
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`Source GGUF file "${sourceFilename}" is not downloaded locally.`);
    }

    const quantizeBin =
      this.llamaQuantizePath ?? detectLlamaQuantizeBinary(this.llamaServerPath);
    this.llamaQuantizePath = quantizeBin;
    if (!quantizeBin) {
      const errMsg =
        'llama-quantize binary not found. Install llama.cpp or set LLAMA_QUANTIZE_BIN.';
      this.quantizationStatus = {
        status: 'error',
        sourceFile: sourceFilename,
        outputFile: null,
        targetFormat: params.targetFormat,
        progressPct: 0,
        message: null,
        error: errMsg,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      throw new Error(errMsg);
    }

    const outputFile = this.deriveQuantizedFilename(sourceFilename, params.targetFormat);
    const outputPath = this.getSafeFilePath(outputFile);
    const tempOutPath = `${outputPath}.part`;

    this.quantizationStatus = {
      status: 'running',
      sourceFile: sourceFilename,
      outputFile,
      targetFormat: params.targetFormat,
      progressPct: 0,
      message: `Quantizing ${sourceFilename} to ${params.targetFormat}...`,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };

    const logId = sourceModelCfg?.id ?? 'quantize';
    this.appendLog(
      logId,
      'system',
      `Starting llama-quantize: ${sourceFilename} -> ${outputFile} (${params.targetFormat})`
    );

    const runPromise = new Promise<void>((resolve, reject) => {
      const child = spawn(quantizeBin, [sourcePath, tempOutPath, params.targetFormat], {
        cwd: OMNIRUN_MODELS_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });

      const handleChunk = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
        const text = chunk.toString('utf8');
        for (const line of text.split('\n')) {
          const clean = line.trim();
          if (!clean) continue;
          this.appendLog(logId, stream, clean);
          const tensorMatch = /\[\s*(\d+)\s*\/\s*(\d+)\s*\]/.exec(clean);
          if (tensorMatch) {
            const cur = Number(tensorMatch[1]);
            const tot = Number(tensorMatch[2]);
            if (tot > 0) {
              this.quantizationStatus.progressPct = Math.min(99, Math.round((cur / tot) * 100));
            }
          }
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => handleChunk('stdout', chunk));
      child.stderr?.on('data', (chunk: Buffer) => handleChunk('stderr', chunk));

      child.once('error', (err) => {
        try {
          if (fs.existsSync(tempOutPath)) fs.unlinkSync(tempOutPath);
        } catch {
          // ignore cleanup failure
        }
        this.quantizationStatus = {
          ...this.quantizationStatus,
          status: 'error',
          error: err.message,
          finishedAt: new Date().toISOString(),
        };
        reject(err);
      });

      child.once('exit', (code) => {
        if (code === 0 && fs.existsSync(tempOutPath)) {
          fs.renameSync(tempOutPath, outputPath);
          this.quantizationStatus = {
            ...this.quantizationStatus,
            status: 'completed',
            progressPct: 100,
            message: `Quantized ${outputFile} (${params.targetFormat})`,
            error: null,
            finishedAt: new Date().toISOString(),
          };
          resolve();
        } else {
          try {
            if (fs.existsSync(tempOutPath)) fs.unlinkSync(tempOutPath);
          } catch {
            // ignore cleanup failure
          }
          const errMsg = `llama-quantize exited with code ${code ?? 'unknown'}.`;
          this.quantizationStatus = {
            ...this.quantizationStatus,
            status: 'error',
            error: errMsg,
            finishedAt: new Date().toISOString(),
          };
          reject(new Error(errMsg));
        }
      });
    });

    this.quantizePromise = runPromise;
    try {
      await runPromise;
    } finally {
      this.quantizePromise = null;
    }

    const sizeBytes = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;
    let registeredModelId: string | null = null;

    if (params.registerInConfig !== false) {
      const latestConfig = getConfig();
      const existingByFile = latestConfig.models.find((m) => m.file === outputFile);
      if (existingByFile) {
        registeredModelId = existingByFile.id;
      } else {
        const baseId = (
          sourceModelCfg?.id ?? outputFile.replace(/\.gguf$/i, '')
        )
          .toLowerCase()
          .replace(/[^a-z0-9._:-]+/g, '-');
        const quantTag = params.targetFormat.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        let candidateId = `${baseId}-${quantTag}`.slice(0, 48);
        let suffix = 2;
        while (latestConfig.models.some((m) => m.id === candidateId)) {
          candidateId = `${baseId}-${quantTag}-${suffix}`.slice(0, 48);
          suffix += 1;
        }
        const nextModel: OmniRunModelConfig = {
          id: candidateId,
          repo: sourceModelCfg?.repo ?? 'local/quantized-gguf',
          file: outputFile,
          ...(sourceModelCfg?.mmproj_file ? { mmproj_file: sourceModelCfg.mmproj_file } : {}),
          ...(sourceModelCfg?.embeddings ? { embeddings: true } : {}),
          n_gpu_layers: sourceModelCfg?.n_gpu_layers ?? -1,
          ctx_size: sourceModelCfg?.ctx_size ?? 4096,
          ...(sourceModelCfg?.system_prompt ? { system_prompt: sourceModelCfg.system_prompt } : {}),
        };
        saveConfigObject({
          ...latestConfig,
          models: [...latestConfig.models, nextModel],
        });
        registeredModelId = candidateId;
      }
    }

    return {
      outputFile,
      outputPath,
      sizeBytes,
      registeredModelId,
      status: this.getQuantizationStatus(),
    };
  }

  private appendLog(modelId: string, stream: ProcessLogEntry['stream'], rawLine: string): void {
    const clean = rawLine.replace(/\r/g, '').trimEnd();
    if (!clean) return;
    this.processLogs.push({
      id: `log-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      modelId,
      stream,
      line: clean,
    });
    if (this.processLogs.length > MAX_LOG_ENTRIES) {
      this.processLogs.splice(0, this.processLogs.length - MAX_LOG_ENTRIES);
    }
  }

  public getLogs(modelId?: string): ProcessLogEntry[] {
    if (!modelId || modelId === 'all') {
      return [...this.processLogs];
    }
    return this.processLogs.filter((l) => l.modelId === modelId);
  }

  public clearLogs(): void {
    this.processLogs = [];
  }

  private getSafeFilePath(filename: string): string {
    const resolved = path.resolve(OMNIRUN_MODELS_DIR, filename);
    if (!resolved.startsWith(OMNIRUN_MODELS_DIR + path.sep)) {
      throw new Error(`Unsafe model filename "${filename}".`);
    }
    return resolved;
  }

  public getStorageBreakdown(): StorageBreakdown {
    const config = getConfig();
    const files: StorageBreakdown['files'] = [];
    let totalBytes = 0;

    if (fs.existsSync(OMNIRUN_MODELS_DIR)) {
      try {
        const entries = fs.readdirSync(OMNIRUN_MODELS_DIR, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const full = path.resolve(OMNIRUN_MODELS_DIR, entry.name);
          if (!full.startsWith(OMNIRUN_MODELS_DIR + path.sep)) continue;
          const stat = fs.statSync(full);
          totalBytes += stat.size;
          const referencedBy = config.models
            .filter((m) => m.file === entry.name || m.mmproj_file === entry.name)
            .map((m) => m.id);
          files.push({
            name: entry.name,
            sizeBytes: stat.size,
            referencedBy,
          });
        }
      } catch {
        // ignore read error
      }
    }

    files.sort((a, b) => b.sizeBytes - a.sizeBytes);
    return {
      modelsDir: OMNIRUN_MODELS_DIR,
      totalBytes,
      fileCount: files.length,
      files,
    };
  }

  public deleteCachedModel(modelId: string): { deletedFiles: string[]; freedBytes: number } {
    const active = this.activeProcesses.get(modelId);
    if (active) {
      throw new Error(`Model "${modelId}" is currently running. Unload it before deleting cached files.`);
    }
    const dl = this.downloadStates.get(modelId);
    if (dl?.status === 'downloading') {
      throw new Error(`Model "${modelId}" is currently downloading.`);
    }

    const config = getConfig();
    const model = config.models.find((m) => m.id === modelId);
    if (!model) {
      throw new Error(`Configured model "${modelId}" not found.`);
    }

    const targets = [model.file];
    if (model.mmproj_file) {
      const sharedWithOther = config.models.some(
        (other) =>
          other.id !== modelId &&
          (other.file === model.mmproj_file || other.mmproj_file === model.mmproj_file)
      );
      if (!sharedWithOther) {
        targets.push(model.mmproj_file);
      }
    }

    const deletedFiles: string[] = [];
    let freedBytes = 0;

    for (const filename of targets) {
      const shared = config.models.some(
        (other) =>
          other.id !== modelId && (other.file === filename || other.mmproj_file === filename)
      );
      if (shared) continue;

      const filePath = this.getSafeFilePath(filename);
      if (fs.existsSync(filePath)) {
        const size = fs.statSync(filePath).size;
        fs.unlinkSync(filePath);
        freedBytes += size;
        deletedFiles.push(filename);
      }
      const partPath = `${filePath}.part`;
      if (fs.existsSync(partPath)) {
        fs.unlinkSync(partPath);
      }
    }

    this.modelErrors.delete(modelId);
    this.downloadStates.delete(modelId);
    return { deletedFiles, freedBytes };
  }

  private readVerifiedSidecar(filePath: string): VerifiedSidecar | null {
    const sidecarPath = `${filePath}.verified.json`;
    if (!fs.existsSync(sidecarPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as VerifiedSidecar;
    } catch {
      return null;
    }
  }

  private writeVerifiedSidecar(filePath: string, data: VerifiedSidecar): void {
    const sidecarPath = `${filePath}.verified.json`;
    const tmpPath = `${sidecarPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, sidecarPath);
  }

  public getConfiguredModelsState(): ConfiguredModelState[] {
    const config = getConfig();
    const llamaBuild = this.cachedLlamaVersion?.buildNumber ?? null;

    return config.models.map((m) => {
      const localPath = this.getSafeFilePath(m.file);
      const exists = fs.existsSync(localPath);
      const partPath = `${localPath}.part`;
      let partialBytes = 0;
      const hasPartialDownload = !exists && fs.existsSync(partPath);
      if (hasPartialDownload) {
        try {
          partialBytes = fs.statSync(partPath).size;
        } catch {
          partialBytes = 0;
        }
      }

      let sizeBytes: number | null = null;
      if (exists) {
        try {
          sizeBytes = fs.statSync(localPath).size;
        } catch {
          sizeBytes = null;
        }
      }

      let mmprojDownloaded = false;
      let mmprojSizeBytes: number | null = null;
      if (m.mmproj_file) {
        const mmPath = this.getSafeFilePath(m.mmproj_file);
        mmprojDownloaded = fs.existsSync(mmPath);
        if (mmprojDownloaded) {
          try {
            mmprojSizeBytes = fs.statSync(mmPath).size;
          } catch {
            mmprojSizeBytes = null;
          }
        }
      }

      const active = this.activeProcesses.get(m.id);
      const dl = this.downloadStates.get(m.id);
      const lastErr = this.modelErrors.get(m.id) || null;
      const sidecar = exists ? this.readVerifiedSidecar(localPath) : null;
      const compatibility = exists ? inspectGgufFile(localPath, m.ctx_size, llamaBuild) : null;
      const estimatedVramMb =
        m.vram_estimate_mb ??
        (sizeBytes !== null ? estimateModelVramMb(sizeBytes, m.ctx_size, m.n_gpu_layers) : undefined);

      let status: ConfiguredModelState['status'] = exists ? 'downloaded' : 'not_downloaded';
      if (dl?.status === 'downloading') status = 'downloading';
      else if (active) status = active.status;
      else if (lastErr || dl?.status === 'error') status = 'error';

      return {
        ...m,
        localPath,
        downloaded: exists,
        sizeBytes,
        mmprojDownloaded,
        mmprojSizeBytes,
        status,
        downloadProgress: dl?.progress ?? (exists ? 100 : 0),
        bytesDownloaded: dl?.bytesDownloaded ?? (sizeBytes ?? partialBytes),
        totalBytes: dl?.totalBytes ?? sizeBytes,
        port: active?.port ?? null,
        pid: active?.pid ?? null,
        error: dl?.error ?? lastErr,
        hasPartialDownload,
        partialBytes,
        checksumVerified: Boolean(sidecar?.sha256),
        verifiedSha256: sidecar?.sha256 ?? null,
        signatureVerified: sidecar?.signatureVerified ?? null,
        estimatedVramMb,
        activeRequests: this.queueManager.getActiveCount(m.id),
        queuedRequests: this.queueManager.getQueuedCount(m.id),
        healthStatus: active?.healthStatus,
        restartCount: this.restartCounts.get(m.id) ?? 0,
        compatibility,
      };
    });
  }

  public getOllamaModelsState(): OllamaModelInfo[] {
    const discovered = getDiscoveredOllamaModels();
    return discovered.map((m) => {
      const active = this.activeProcesses.get(m.id);
      const err = this.modelErrors.get(m.id) || null;
      return {
        ...m,
        status: active ? active.status : err ? 'error' : 'downloaded',
        port: active?.port ?? null,
        pid: active?.pid ?? null,
        error: err,
      };
    });
  }

  public getActiveProcesses(): ActiveProcessInfo[] {
    return Array.from(this.activeProcesses.values()).map((p) => ({
      modelId: p.modelId,
      port: p.port,
      pid: p.pid,
      status: p.status,
      startedAt: p.startedAt,
      modelPath: p.modelPath,
      ctxSize: p.ctxSize,
      ...(p.mmprojPath ? { mmprojPath: p.mmprojPath } : {}),
      ...(p.embeddings ? { embeddings: true } : {}),
      estimatedVramMb: p.estimatedVramMb,
      activeRequests: this.queueManager.getActiveCount(p.modelId),
      queuedRequests: this.queueManager.getQueuedCount(p.modelId),
      lastUsedAt: new Date(p.lastUsedAtMs).toISOString(),
      lastHealthCheckAt: p.lastHealthCheckAt,
      healthStatus: p.healthStatus,
      restartCount: p.restartCount,
    }));
  }

  public getSchedulerState(): ModelSchedulerState {
    const rt = getConfig().runtime ?? getDefaultRuntimeConfig();
    const models = this.getActiveProcesses();
    const vramAllocatedMb = models.reduce((sum, m) => sum + (m.estimatedVramMb ?? 0), 0);
    return {
      maxConcurrentModels: rt.max_concurrent_models,
      loadedModelsCount: models.length,
      vramBudgetMb: this.vramBudgetMb,
      vramAllocatedMb,
      vramReserveMb: rt.vram_reserve_mb,
      autoEvictLru: rt.auto_evict_lru,
      evictionsCount: this.evictionsCount,
      totalRestarts: this.totalRestarts,
      queue: this.queueManager.getSnapshot(),
      models,
    };
  }

  public async acquireInferenceSlot(
    modelId: string,
    signal?: AbortSignal
  ): Promise<() => void> {
    this.syncRuntimeConfig();
    const config = getConfig();
    const rt = config.runtime ?? getDefaultRuntimeConfig();
    const modelCfg = config.models.find((m) => m.id === modelId);
    const maxConcurrency = modelCfg?.max_concurrency ?? rt.max_concurrency_per_model;

    try {
      const release = await this.queueManager.acquire(modelId, {
        maxConcurrency,
        timeoutMs: Math.min(30_000, rt.request_timeout_ms),
        signal,
      });
      const proc = this.activeProcesses.get(modelId);
      if (proc) {
        proc.lastUsedAtMs = Date.now();
      }
      this.syncObservabilityGauges();
      return () => {
        release();
        this.syncObservabilityGauges();
      };
    } catch (err) {
      if (err instanceof QueueBackpressureError) {
        observability.recordQueueRejection(modelId);
      }
      throw err;
    }
  }

  public async getCompatibilityReport(): Promise<ModelMigrationReport> {
    const llamaVersion = await this.refreshLlamaVersion();
    const states = this.getConfiguredModelsState();
    const resumablePartials: ModelMigrationReport['resumablePartials'] = [];
    let compatibleCount = 0;
    let warningCount = 0;

    if (fs.existsSync(OMNIRUN_MODELS_DIR)) {
      for (const entry of fs.readdirSync(OMNIRUN_MODELS_DIR, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.part')) continue;
        const full = path.resolve(OMNIRUN_MODELS_DIR, entry.name);
        if (!full.startsWith(OMNIRUN_MODELS_DIR + path.sep)) continue;
        let expectedSha256: string | null = null;
        const metaPath = `${full}.meta.json`;
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { expectedSha256?: string };
            expectedSha256 = meta.expectedSha256 ?? null;
          } catch {
            // ignore
          }
        }
        resumablePartials.push({
          filename: entry.name.replace(/\.part$/, ''),
          bytesDownloaded: fs.statSync(full).size,
          expectedSha256,
        });
      }
    }

    const models = states.map((m) => {
      if (m.compatibility) {
        if (m.compatibility.compatible) compatibleCount += 1;
        if (m.compatibility.warnings.length > 0) warningCount += 1;
      }
      return {
        modelId: m.id,
        file: m.file,
        downloaded: m.downloaded,
        compatibility: m.compatibility ?? null,
      };
    });

    return {
      scannedFiles: states.filter((m) => m.downloaded).length,
      compatibleCount,
      warningCount,
      resumablePartials,
      migratedLegacyFiles: [],
      llamaVersion,
      models,
    };
  }

  public async migrateModelCache(): Promise<ModelMigrationReport> {
    const migratedLegacyFiles: string[] = [];
    if (fs.existsSync(OMNIRUN_MODELS_DIR)) {
      for (const entry of fs.readdirSync(OMNIRUN_MODELS_DIR, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = path.resolve(OMNIRUN_MODELS_DIR, entry.name);
        if (!full.startsWith(OMNIRUN_MODELS_DIR + path.sep)) continue;

        // Migrate legacy .gguf.tmp partial downloads into resumable .gguf.part files
        if (entry.name.endsWith('.gguf.tmp')) {
          const nextName = entry.name.replace(/\.gguf\.tmp$/, '.gguf.part');
          const dest = path.resolve(OMNIRUN_MODELS_DIR, nextName);
          if (dest.startsWith(OMNIRUN_MODELS_DIR + path.sep) && !fs.existsSync(dest)) {
            fs.renameSync(full, dest);
            migratedLegacyFiles.push(`${entry.name} -> ${nextName}`);
          }
        }

        // Backfill verification metadata for existing valid GGUF files without sidecar
        if (entry.name.endsWith('.gguf')) {
          const sidecar = this.readVerifiedSidecar(full);
          if (!sidecar) {
            const info = inspectGgufFile(full);
            if (info?.validHeader) {
              const sha256 = await computeFileSha256(full);
              this.writeVerifiedSidecar(full, {
                sha256,
                verifiedAt: new Date().toISOString(),
                signatureVerified: null,
              });
              migratedLegacyFiles.push(`indexed sha256 for ${entry.name}`);
            }
          }
        }
      }
    }

    const report = await this.getCompatibilityReport();
    return {
      ...report,
      migratedLegacyFiles,
    };
  }

  public getActiveProcess(modelId: string): ActiveLlamaProcess | undefined {
    return this.activeProcesses.get(modelId);
  }

  public getFirstLoadedModel(): ActiveLlamaProcess | undefined {
    for (const proc of this.activeProcesses.values()) {
      if (proc.status === 'loaded') return proc;
    }
    return undefined;
  }

  private async isPortAvailable(port: number): Promise<boolean> {
    for (const proc of this.activeProcesses.values()) {
      if (proc.port === port) return false;
    }
    return new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => {
        srv.close(() => resolve(true));
      });
      srv.listen(port, '127.0.0.1');
    });
  }

  private async allocatePort(): Promise<number> {
    for (let port = PORT_MIN; port <= PORT_MAX; port++) {
      if (await this.isPortAvailable(port)) {
        return port;
      }
    }
    throw new Error(`No free ports available in range ${PORT_MIN}-${PORT_MAX}.`);
  }

  private async fetchHuggingFaceExpectedSha256(
    repo: string,
    filename: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    try {
      const treeUrl = new URL(`https://huggingface.co/api/models/${repo}/tree/main`);
      if (treeUrl.hostname !== 'huggingface.co') return null;
      const res = await fetch(treeUrl.toString(), {
        headers: { Accept: 'application/json' },
        signal: signal ?? AbortSignal.timeout(4000),
      });
      if (!res.ok) return null;
      const items = (await res.json()) as Array<{
        path?: string;
        lfs?: { oid?: string };
      }>;
      const match = items.find((i) => i.path === filename);
      const oid = match?.lfs?.oid?.trim().toLowerCase();
      return oid && /^[a-f0-9]{64}$/.test(oid) ? oid : null;
    } catch {
      return null;
    }
  }

  private async downloadHuggingFaceFile(
    modelId: string,
    repo: string,
    filename: string,
    externalSignal?: AbortSignal,
    integrity: { expectedSha256?: string; signature?: string } = {}
  ): Promise<string> {
    if (externalSignal?.aborted) {
      throw new DownloadCancelledError();
    }

    fs.mkdirSync(OMNIRUN_MODELS_DIR, { recursive: true });
    const targetPath = this.getSafeFilePath(filename);
    if (fs.existsSync(targetPath)) {
      return targetPath;
    }

    const url = new URL(`https://huggingface.co/${repo}/resolve/main/${filename}`);
    if (url.hostname !== 'huggingface.co') {
      throw new Error('Only huggingface.co downloads are permitted.');
    }

    let ownController: AbortController | null = null;
    let signal = externalSignal;
    if (!signal) {
      ownController = new AbortController();
      signal = ownController.signal;
      this.downloadAbortControllers.set(modelId, ownController);
    }

    const partPath = `${targetPath}.part`;
    const partMetaPath = `${partPath}.meta.json`;
    let existingBytes = 0;
    if (fs.existsSync(partPath)) {
      try {
        existingBytes = fs.statSync(partPath).size;
      } catch {
        existingBytes = 0;
      }
    }

    const expectedSha256 =
      integrity.expectedSha256?.toLowerCase() ||
      (await this.fetchHuggingFaceExpectedSha256(repo, filename, signal)) ||
      undefined;

    try {
      fs.writeFileSync(
        partMetaPath,
        JSON.stringify(
          {
            repo,
            filename,
            expectedSha256: expectedSha256 ?? null,
            updatedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        'utf8'
      );
    } catch {
      // non-fatal metadata write
    }

    this.appendLog(
      modelId,
      'system',
      existingBytes > 0
        ? `Resuming ${repo}/${filename} from byte ${existingBytes}...`
        : `Downloading ${repo}/${filename}...`
    );
    this.modelErrors.delete(modelId);
    this.downloadStates.set(modelId, {
      progress: 0,
      bytesDownloaded: existingBytes,
      totalBytes: null,
      status: 'downloading',
      error: null,
    });

    try {
      const reqHeaders: Record<string, string> = {};
      if (existingBytes > 0) {
        reqHeaders.Range = `bytes=${existingBytes}-`;
      }

      let res = await fetch(url.toString(), {
        headers: reqHeaders,
        redirect: 'follow',
        signal,
      });

      // Handle 416 Range Not Satisfiable (already complete or server mismatch)
      if (res.status === 416 && existingBytes > 0) {
        existingBytes = 0;
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        res = await fetch(url.toString(), { redirect: 'follow', signal });
      }

      if (!res.ok || !res.body) {
        throw new Error(`Hugging Face download failed (${res.status} ${res.statusText}).`);
      }

      const isResumed = res.status === 206 && existingBytes > 0;
      const contentLenHeader = res.headers.get('content-length');
      const remainingBytes = contentLenHeader ? Number(contentLenHeader) : null;
      const totalBytes =
        remainingBytes !== null
          ? isResumed
            ? existingBytes + remainingBytes
            : remainingBytes
          : null;

      let bytesDownloaded = isResumed ? existingBytes : 0;

      const nodeStream = Readable.fromWeb(
        res.body as unknown as import('node:stream/web').ReadableStream
      );
      nodeStream.on('data', (chunk: Buffer) => {
        if (signal.aborted) return;
        bytesDownloaded += chunk.length;
        const progress =
          totalBytes && totalBytes > 0
            ? Math.min(99, Math.round((bytesDownloaded / totalBytes) * 100))
            : 0;
        this.downloadStates.set(modelId, {
          progress,
          bytesDownloaded,
          totalBytes,
          status: 'downloading',
          error: null,
        });
      });

      const fileStream = fs.createWriteStream(partPath, {
        flags: isResumed ? 'a' : 'w',
      });
      await pipeline(nodeStream, fileStream, { signal });
      if (signal.aborted) {
        throw new DownloadCancelledError();
      }

      // Verify GGUF magic header + SHA-256 checksum + optional Ed25519 signature BEFORE atomic promote
      this.appendLog(modelId, 'system', `Verifying integrity & SHA-256 checksum for ${filename}...`);
      const actualSha256 = await computeFileSha256(partPath);

      if (expectedSha256 && actualSha256 !== expectedSha256) {
        try {
          fs.unlinkSync(partPath);
          if (fs.existsSync(partMetaPath)) fs.unlinkSync(partMetaPath);
        } catch {
          // ignore cleanup
        }
        throw new Error(
          `SHA-256 checksum mismatch for ${filename} (expected ${expectedSha256.slice(
            0,
            12
          )}..., got ${actualSha256.slice(0, 12)}...).`
        );
      }

      let signatureVerified: boolean | null = null;
      const pubKeyPem = process.env.OMNIRUN_MODEL_SIGNING_PUBKEY?.trim();
      if (integrity.signature) {
        if (!pubKeyPem) {
          throw new Error(
            `Model "${modelId}" defines an Ed25519 signature, but OMNIRUN_MODEL_SIGNING_PUBKEY is not configured.`
          );
        }
        signatureVerified = verifyEd25519Signature(actualSha256, integrity.signature, pubKeyPem);
        if (!signatureVerified) {
          try {
            fs.unlinkSync(partPath);
            if (fs.existsSync(partMetaPath)) fs.unlinkSync(partMetaPath);
          } catch {
            // ignore
          }
          throw new Error(`Ed25519 signature verification failed for ${filename}.`);
        }
      }

      // Atomic promote from .part to final path
      fs.renameSync(partPath, targetPath);
      try {
        if (fs.existsSync(partMetaPath)) fs.unlinkSync(partMetaPath);
      } catch {
        // ignore
      }

      this.writeVerifiedSidecar(targetPath, {
        sha256: actualSha256,
        verifiedAt: new Date().toISOString(),
        signatureVerified,
      });

      this.downloadStates.delete(modelId);
      this.appendLog(
        modelId,
        'system',
        `Verified & atomically saved ${filename} (sha256=${actualSha256.slice(0, 12)}...)`
      );
      observability.log('info', 'model-download', `Verified & saved ${filename}`, {
        modelId,
        sha256: actualSha256,
        resumed: isResumed,
        signatureVerified,
      });
      return targetPath;
    } catch (err) {
      const wasCancelled =
        signal.aborted ||
        err instanceof DownloadCancelledError ||
        (err instanceof Error &&
          (err.name === 'AbortError' ||
            (err as { code?: string }).code === 'ABORT_ERR'));

      if (wasCancelled) {
        // Preserve .part file on safe cancellation so next download resumes cleanly
        this.downloadStates.delete(modelId);
        this.modelErrors.delete(modelId);
        throw new DownloadCancelledError();
      }

      const message = err instanceof Error ? err.message : 'Download failed.';
      this.appendLog(modelId, 'stderr', message);
      this.downloadStates.set(modelId, {
        progress: 0,
        bytesDownloaded: fs.existsSync(partPath) ? fs.statSync(partPath).size : 0,
        totalBytes: null,
        status: 'error',
        error: message,
      });
      throw err;
    } finally {
      if (ownController && this.downloadAbortControllers.get(modelId) === ownController) {
        this.downloadAbortControllers.delete(modelId);
      }
    }
  }

  public async downloadHuggingFaceModel(model: OmniRunModelConfig): Promise<string> {
    const existingPromise = this.downloadPromises.get(model.id);
    if (existingPromise) return existingPromise;

    const controller = new AbortController();
    this.downloadAbortControllers.set(model.id, controller);

    const promise = (async () => {
      try {
        const modelPath = await this.downloadHuggingFaceFile(
          model.id,
          model.repo,
          model.file,
          controller.signal,
          { expectedSha256: model.sha256, signature: model.signature }
        );
        if (model.mmproj_file) {
          await this.downloadHuggingFaceFile(
            model.id,
            model.repo,
            model.mmproj_file,
            controller.signal
          );
        }
        return modelPath;
      } finally {
        if (this.downloadAbortControllers.get(model.id) === controller) {
          this.downloadAbortControllers.delete(model.id);
        }
        this.downloadPromises.delete(model.id);
      }
    })();

    this.downloadPromises.set(model.id, promise);
    return promise;
  }

  public cancelDownload(modelId: string, opts: { purgePartial?: boolean } = {}): boolean {
    const controller = this.downloadAbortControllers.get(modelId);
    const activeDl = this.downloadStates.get(modelId);
    if (!controller && activeDl?.status !== 'downloading') {
      if (opts.purgePartial) {
        const model = getConfig().models.find((m) => m.id === modelId);
        if (model) {
          const partPath = `${this.getSafeFilePath(model.file)}.part`;
          const metaPath = `${partPath}.meta.json`;
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
          if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
          return true;
        }
      }
      return false;
    }

    this.appendLog(
      modelId,
      'system',
      opts.purgePartial
        ? 'Download cancelled and partial file purged.'
        : 'Download paused safely (partial file kept for resume).'
    );
    this.downloadStates.delete(modelId);
    this.modelErrors.delete(modelId);

    if (controller && !controller.signal.aborted) {
      controller.abort(new DownloadCancelledError());
    }

    if (opts.purgePartial) {
      const model = getConfig().models.find((m) => m.id === modelId);
      if (model) {
        setTimeout(() => {
          try {
            const partPath = `${this.getSafeFilePath(model.file)}.part`;
            const metaPath = `${partPath}.meta.json`;
            if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
            if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
          } catch {
            // ignore
          }
        }, 250);
      }
    }
    return true;
  }

  private async waitForHealth(
    port: number,
    child: ChildProcess,
    stderrLines: string[]
  ): Promise<void> {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        const tail = stderrLines.slice(-6).join('\n');
        throw new Error(
          `llama-server exited prematurely (code ${child.exitCode})${tail ? `: ${tail}` : ''}`
        );
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          return;
        }
      } catch {
        // Still booting
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`Timed out waiting for llama-server health check on port ${port}.`);
  }

  public async loadModel(
    modelId: string,
    opts?: { minCtx?: number }
  ): Promise<ActiveProcessInfo> {
    if (this.runtimeMode !== 'local' || !this.llamaServerPath) {
      throw new Error(
        'Cannot load local models in Cloud Sandbox mode. Install llama.cpp (llama-server) locally to run GGUF inference.'
      );
    }

    const existing = this.activeProcesses.get(modelId);
    if (existing && existing.status === 'loaded') {
      return {
        modelId: existing.modelId,
        port: existing.port,
        pid: existing.pid,
        status: existing.status,
        startedAt: existing.startedAt,
        modelPath: existing.modelPath,
        ctxSize: existing.ctxSize,
        ...(existing.mmprojPath ? { mmprojPath: existing.mmprojPath } : {}),
        ...(existing.embeddings ? { embeddings: true } : {}),
      };
    }

    const inflight = this.loadPromises.get(modelId);
    if (inflight) return inflight;

    const promise = (async () => {
      this.modelErrors.delete(modelId);

      const config = getConfig();
      const hfModel = config.models.find((m) => m.id === modelId);
      const ollamaModel = getDiscoveredOllamaModels().find((m) => m.id === modelId);

      let modelPath = '';
      let mmprojPath: string | undefined;
      let embeddings = false;
      let ctxSize = 4096;
      let nGpuLayers = -1;
      let systemPrompt: string | undefined;

      if (hfModel) {
        modelPath = this.getSafeFilePath(hfModel.file);
        if (!fs.existsSync(modelPath)) {
          modelPath = await this.downloadHuggingFaceModel(hfModel);
        }
        if (hfModel.mmproj_file) {
          const mmPath = this.getSafeFilePath(hfModel.mmproj_file);
          if (!fs.existsSync(mmPath)) {
            await this.downloadHuggingFaceFile(hfModel.id, hfModel.repo, hfModel.mmproj_file);
          }
          mmprojPath = mmPath;
        }
        embeddings = Boolean(hfModel.embeddings);
        ctxSize = Math.max(hfModel.ctx_size, opts?.minCtx ?? 0);
        nGpuLayers = hfModel.n_gpu_layers;
        systemPrompt = hfModel.system_prompt;
      } else if (ollamaModel) {
        if (!fs.existsSync(ollamaModel.blobPath)) {
          throw new Error(`Ollama blob file missing on disk: ${ollamaModel.blobPath}`);
        }
        modelPath = ollamaModel.blobPath;
        // Builder-grade context — mirrors the Eyght agent's BUILDER_PREFIXES
        // recipe: heavyweight builders (qwen3/qwen4/eyght-35b/eyght-v1th,
        // eyght-ministral, inkling, muse-glimmer) get 32k upfront like the
        // agent's num_ctx=32768; smaller models keep the 8k default.
        const omId = ollamaModel.id.toLowerCase();
        const isBuilder =
          /(^|\/)(qwen3|qwen4|eyght-35b|eyght-v1th|eyght-ministral|inkling|muse-glimmer)/.test(omId);
        const defaultCtx = isBuilder ? 32768 : 8192;
        ctxSize = Math.max(defaultCtx, opts?.minCtx ?? defaultCtx);
        nGpuLayers = -1;
      } else {
        throw new Error(`Unknown local model "${modelId}".`);
      }

      const rt = config.runtime ?? getDefaultRuntimeConfig();
      const fileSizeBytes = fs.existsSync(modelPath) ? fs.statSync(modelPath).size : 0;
      const estimatedVramMb =
        hfModel?.vram_estimate_mb ?? estimateModelVramMb(fileSizeBytes, ctxSize, nGpuLayers);
      const priority = hfModel?.priority ?? 50;
      const maxConcurrency = hfModel?.max_concurrency ?? rt.max_concurrency_per_model;

      // GPU/VRAM-aware scheduling: evaluate VRAM budget & evict LRU idle models if needed
      const hwMatrix = await detectHardwareMatrix();
      const primaryAccel = hwMatrix.accelerators[0];
      const detectedTotalVramMb = primaryAccel ? primaryAccel.vramTotalMB : 0;
      this.vramBudgetMb = Math.max(0, detectedTotalVramMb - rt.vram_reserve_mb);

      const loadedEntries = Array.from(this.activeProcesses.values()).map((p) => ({
        modelId: p.modelId,
        estimatedVramMb: p.estimatedVramMb,
        lastUsedAtMs: p.lastUsedAtMs,
        activeRequests: this.queueManager.getActiveCount(p.modelId),
        priority: p.priority,
      }));

      const plan = planModelEvictions({
        loaded: loadedEntries,
        incomingModelId: modelId,
        incomingVramMb: estimatedVramMb,
        maxConcurrentModels: rt.max_concurrent_models,
        vramBudgetMb: this.vramBudgetMb,
        autoEvictLru: rt.auto_evict_lru,
      });

      if (!plan.canFit) {
        throw new Error(plan.reason);
      }

      for (const evictId of plan.evictModelIds) {
        this.appendLog(
          modelId,
          'system',
          `VRAM scheduler evicting idle LRU model "${evictId}" to fit "${modelId}" (~${estimatedVramMb} MB).`
        );
        observability.log(
          'info',
          'scheduler',
          `Evicting idle model "${evictId}" to schedule "${modelId}"`,
          { evictId, incomingModelId: modelId, estimatedVramMb }
        );
        await this.unloadModel(evictId);
        this.evictionsCount += 1;
      }

      const port = await this.allocatePort();
      const args = [
        '-m',
        modelPath,
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '-c',
        String(ctxSize),
        '-ngl',
        String(nGpuLayers),
        '--parallel',
        String(maxConcurrency),
        '--no-webui',
      ];
      if (mmprojPath) {
        args.push('--mmproj', mmprojPath);
      }
      if (embeddings) {
        args.push('--embeddings');
      }

      this.appendLog(
        modelId,
        'system',
        `Spawning llama-server on 127.0.0.1:${port} (parallel=${maxConcurrency}, estVram=${estimatedVramMb}MB)${
          mmprojPath ? ' (--mmproj enabled)' : ''
        }${embeddings ? ' (--embeddings enabled)' : ''}`
      );

      const child = spawn(this.llamaServerPath!, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      if (!child.pid) {
        throw new Error(`Failed to spawn llama-server for ${modelId}.`);
      }

      const stderrLines: string[] = [];
      child.stdout?.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          this.appendLog(modelId, 'stdout', line);
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const lines = chunk.toString('utf8').split('\n').filter(Boolean);
        for (const line of lines) {
          this.appendLog(modelId, 'stderr', line);
        }
        stderrLines.push(...lines);
        if (stderrLines.length > 40) stderrLines.splice(0, stderrLines.length - 40);
      });

      const procInfo: ActiveLlamaProcess = {
        modelId,
        port,
        pid: child.pid,
        process: child,
        status: 'starting',
        startedAt: new Date().toISOString(),
        lastUsedAtMs: Date.now(),
        modelPath,
        mmprojPath,
        embeddings,
        systemPrompt,
        ctxSize,
        estimatedVramMb,
        priority,
        maxConcurrency,
        healthStatus: 'starting',
        lastHealthCheckAt: null,
        consecutiveHealthFailures: 0,
        restartCount: this.restartCounts.get(modelId) ?? 0,
      };
      this.activeProcesses.set(modelId, procInfo);

      child.once('exit', (code, signal) => {
        this.appendLog(
          modelId,
          'system',
          `Process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`
        );
        const current = this.activeProcesses.get(modelId);
        if (current && current.pid === child.pid) {
          const wasIntentional = Boolean(current.intentionalStop);
          const wasLoaded = current.status === 'loaded';
          this.activeProcesses.delete(modelId);
          this.syncObservabilityGauges();
          if (!wasIntentional && code !== 0 && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
            this.modelErrors.set(modelId, `Process exited unexpectedly with code ${code ?? 'unknown'}`);
            observability.recordCrashReport(
              'processCrash',
              new Error(`llama-server (${modelId}) exited with code ${code ?? 'unknown'}`)
            );
            if (wasLoaded) {
              const latestRt = getConfig().runtime ?? getDefaultRuntimeConfig();
              this.scheduleAutoRecovery(modelId, latestRt.max_restarts);
            }
          }
        }
      });

      try {
        await this.waitForHealth(port, child, stderrLines);
        procInfo.status = 'loaded';
        procInfo.healthStatus = 'healthy';
        procInfo.lastHealthCheckAt = new Date().toISOString();
        this.restartCounts.set(modelId, 0);
        this.syncObservabilityGauges();
        this.appendLog(modelId, 'system', `Health check passed on :${port} (pid=${child.pid})`);
        observability.log('info', 'llama-manager', `Model "${modelId}" loaded on :${port}`, {
          pid: child.pid,
          estimatedVramMb,
          maxConcurrency,
        });
        return {
          modelId: procInfo.modelId,
          port: procInfo.port,
          pid: procInfo.pid,
          status: procInfo.status,
          startedAt: procInfo.startedAt,
          modelPath: procInfo.modelPath,
          ctxSize: procInfo.ctxSize,
          ...(procInfo.mmprojPath ? { mmprojPath: procInfo.mmprojPath } : {}),
          ...(procInfo.embeddings ? { embeddings: true } : {}),
          estimatedVramMb: procInfo.estimatedVramMb,
          healthStatus: procInfo.healthStatus,
          restartCount: procInfo.restartCount,
        };
      } catch (err) {
        if (err instanceof DownloadCancelledError) {
          this.modelErrors.delete(modelId);
          throw err;
        }
        const message = err instanceof Error ? err.message : 'Failed to start llama-server.';
        this.modelErrors.set(modelId, message);
        this.appendLog(modelId, 'stderr', message);
        await this.unloadModel(modelId);
        throw err;
      } finally {
        this.loadPromises.delete(modelId);
      }
    })();

    this.loadPromises.set(modelId, promise);
    return promise;
  }

  public async unloadModel(modelId: string): Promise<boolean> {
    const recovery = this.recoveryTimers.get(modelId);
    if (recovery) {
      clearTimeout(recovery);
      this.recoveryTimers.delete(modelId);
    }
    const proc = this.activeProcesses.get(modelId);
    if (!proc) return false;

    proc.intentionalStop = true;
    this.appendLog(modelId, 'system', `Stopping llama-server (pid=${proc.pid})...`);
    this.activeProcesses.delete(modelId);
    await this.terminateChild(proc.process);
    this.syncObservabilityGauges();
    return true;
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.killed) return;
    await new Promise<void>((resolve) => {
      const forceTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 3000);

      child.once('exit', () => {
        clearTimeout(forceTimer);
        resolve();
      });

      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(forceTimer);
        resolve();
      }
    });
  }

  public async shutdownAll(): Promise<void> {
    if (this.healthMonitorTimer) {
      clearInterval(this.healthMonitorTimer);
      this.healthMonitorTimer = null;
    }
    for (const timer of this.recoveryTimers.values()) {
      clearTimeout(timer);
    }
    this.recoveryTimers.clear();
    for (const modelId of Array.from(this.downloadAbortControllers.keys())) {
      this.cancelDownload(modelId);
    }
    const procs = Array.from(this.activeProcesses.values());
    for (const p of procs) {
      p.intentionalStop = true;
    }
    this.activeProcesses.clear();
    await Promise.all(procs.map((p) => this.terminateChild(p.process)));
    this.syncObservabilityGauges();
  }

  public async ensureModelReadyForInference(
    requestedModel?: string,
    opts?: { minCtx?: number }
  ): Promise<ActiveLlamaProcess> {
    if (this.runtimeMode !== 'local') {
      throw new Error('llama-server is not available in Cloud Sandbox mode.');
    }

    const minCtx = opts?.minCtx ?? 0;

    if (requestedModel && requestedModel !== 'auto') {
      const active = this.activeProcesses.get(requestedModel);
      if (active && active.status === 'loaded') {
        if (minCtx > 0 && active.ctxSize < minCtx) {
          // reload with the larger context the caller needs
          await this.unloadModel(requestedModel);
        } else {
          return active;
        }
      }
      await this.loadModel(requestedModel, { minCtx });
      const loaded = this.activeProcesses.get(requestedModel);
      if (!loaded) throw new Error(`Failed to load model "${requestedModel}".`);
      return loaded;
    }

    const loaded = this.getFirstLoadedModel();
    if (loaded && (!minCtx || loaded.ctxSize >= minCtx)) return loaded;

    const config = getConfig();
    const firstDownloaded = this.getConfiguredModelsState().find((m) => m.downloaded);
    const targetId =
      firstDownloaded?.id ?? config.models[0]?.id ?? getDiscoveredOllamaModels()[0]?.id;

    if (!targetId) {
      throw new Error('No local models configured or detected on disk.');
    }

    await this.loadModel(targetId, { minCtx });
    const active = this.activeProcesses.get(targetId);
    if (!active) throw new Error(`Failed to load model "${targetId}".`);
    return active;
  }

  public async ensureEmbeddingModelReady(requestedModel?: string): Promise<ActiveLlamaProcess> {
    if (this.runtimeMode !== 'local') {
      throw new Error('llama-server is not available in Cloud Sandbox mode.');
    }

    if (requestedModel && requestedModel !== 'auto') {
      return this.ensureModelReadyForInference(requestedModel);
    }

    for (const proc of this.activeProcesses.values()) {
      if (proc.status === 'loaded' && proc.embeddings) return proc;
    }

    const config = getConfig();
    const embedConfig = config.models.find((m) => m.embeddings);
    if (embedConfig) {
      return this.ensureModelReadyForInference(embedConfig.id);
    }

    return this.ensureModelReadyForInference();
  }

  public buildLocalMessages(
    messages: ChatMessage[],
    systemPrompt?: string
  ): Array<{
    role: ChatMessage['role'];
    content:
      | string
      | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
  }> {
    const normalized = messages.map((msg) => {
      if (typeof msg.content === 'string') {
        return { role: msg.role, content: msg.content };
      }

      const parts: Array<
        { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
      > = [];

      for (const part of msg.content) {
        if (part.type === 'text') {
          parts.push({ type: 'text', text: part.text });
        } else if (part.type === 'image_url') {
          parts.push({ type: 'image_url', image_url: { url: part.image_url.url } });
        } else if (part.type === 'file') {
          if (part.file.mimeType.startsWith('image/')) {
            const url = part.file.data.startsWith('data:')
              ? part.file.data
              : `data:${part.file.mimeType};base64,${part.file.data}`;
            parts.push({ type: 'image_url', image_url: { url } });
          } else if (part.file.mimeType === 'application/pdf') {
            parts.push({
              type: 'text',
              text: `[Attached PDF: ${part.file.name}]`,
            });
          } else {
            parts.push({
              type: 'text',
              text: `[Attached file: ${part.file.name}]\n\`\`\`\n${part.file.data}\n\`\`\``,
            });
          }
        }
      }

      const hasImages = parts.some((p) => p.type === 'image_url');
      if (!hasImages) {
        const joined = parts
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map((p) => p.text)
          .join('\n\n');
        return { role: msg.role, content: joined };
      }

      return { role: msg.role, content: parts };
    });

    if (!systemPrompt) return normalized;
    const hasSystem = normalized.some((m) => m.role === 'system');
    if (hasSystem) return normalized;
    return [{ role: 'system', content: systemPrompt }, ...normalized];
  }
}

export const llamaManager = new LlamaManager();
