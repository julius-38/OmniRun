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
  OllamaModelInfo,
  OmniRunModelConfig,
  ProcessLogEntry,
  QuantizationStatus,
  QuantizeFormat,
  RuntimeMode,
  StorageBreakdown,
} from '../lib/types';
import { getConfig, saveConfigObject } from './config';
import { getDiscoveredOllamaModels } from './ollamaScanner';

const OMNIRUN_MODELS_DIR = path.resolve(os.homedir(), '.omnirun', 'models');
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
  modelPath: string;
  mmprojPath?: string;
  embeddings?: boolean;
  systemPrompt?: string;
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

  public getConfiguredModelsState(): ConfiguredModelState[] {
    const config = getConfig();
    return config.models.map((m) => {
      const localPath = this.getSafeFilePath(m.file);
      const exists = fs.existsSync(localPath);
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
        bytesDownloaded: dl?.bytesDownloaded ?? (sizeBytes ?? 0),
        totalBytes: dl?.totalBytes ?? sizeBytes,
        port: active?.port ?? null,
        pid: active?.pid ?? null,
        error: dl?.error ?? lastErr,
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
      ...(p.mmprojPath ? { mmprojPath: p.mmprojPath } : {}),
      ...(p.embeddings ? { embeddings: true } : {}),
    }));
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

  private async downloadHuggingFaceFile(
    modelId: string,
    repo: string,
    filename: string,
    externalSignal?: AbortSignal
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

    this.appendLog(modelId, 'system', `Downloading ${repo}/${filename}...`);
    this.modelErrors.delete(modelId);
    this.downloadStates.set(modelId, {
      progress: 0,
      bytesDownloaded: 0,
      totalBytes: null,
      status: 'downloading',
      error: null,
    });

    const partPath = `${targetPath}.part`;

    try {
      const res = await fetch(url.toString(), { redirect: 'follow', signal });
      if (!res.ok || !res.body) {
        throw new Error(`Hugging Face download failed (${res.status} ${res.statusText}).`);
      }

      const totalHeader = res.headers.get('content-length');
      const totalBytes = totalHeader ? Number(totalHeader) : null;
      let bytesDownloaded = 0;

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

      const fileStream = fs.createWriteStream(partPath);
      await pipeline(nodeStream, fileStream, { signal });
      if (signal.aborted) {
        throw new DownloadCancelledError();
      }
      fs.renameSync(partPath, targetPath);

      this.downloadStates.delete(modelId);
      this.appendLog(modelId, 'system', `Saved ${filename} to ${targetPath}`);
      return targetPath;
    } catch (err) {
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        // ignore cleanup failure
      }

      const wasCancelled =
        signal.aborted ||
        err instanceof DownloadCancelledError ||
        (err instanceof Error &&
          (err.name === 'AbortError' ||
            (err as { code?: string }).code === 'ABORT_ERR'));

      if (wasCancelled) {
        this.downloadStates.delete(modelId);
        this.modelErrors.delete(modelId);
        throw new DownloadCancelledError();
      }

      const message = err instanceof Error ? err.message : 'Download failed.';
      this.appendLog(modelId, 'stderr', message);
      this.downloadStates.set(modelId, {
        progress: 0,
        bytesDownloaded: 0,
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
          controller.signal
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

  public cancelDownload(modelId: string): boolean {
    const controller = this.downloadAbortControllers.get(modelId);
    const activeDl = this.downloadStates.get(modelId);
    if (!controller && activeDl?.status !== 'downloading') {
      return false;
    }

    this.appendLog(modelId, 'system', 'Download stopped by user.');
    this.downloadStates.delete(modelId);
    this.modelErrors.delete(modelId);

    if (controller && !controller.signal.aborted) {
      controller.abort(new DownloadCancelledError());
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

  public async loadModel(modelId: string): Promise<ActiveProcessInfo> {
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
        ctxSize = hfModel.ctx_size;
        nGpuLayers = hfModel.n_gpu_layers;
        systemPrompt = hfModel.system_prompt;
      } else if (ollamaModel) {
        if (!fs.existsSync(ollamaModel.blobPath)) {
          throw new Error(`Ollama blob file missing on disk: ${ollamaModel.blobPath}`);
        }
        modelPath = ollamaModel.blobPath;
        ctxSize = 4096;
        nGpuLayers = -1;
      } else {
        throw new Error(`Unknown local model "${modelId}".`);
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
        `Spawning llama-server on 127.0.0.1:${port}${mmprojPath ? ' (--mmproj enabled)' : ''}${embeddings ? ' (--embeddings enabled)' : ''}`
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
        modelPath,
        mmprojPath,
        embeddings,
        systemPrompt,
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
          this.activeProcesses.delete(modelId);
          if (code !== 0 && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
            this.modelErrors.set(modelId, `Process exited with code ${code ?? 'unknown'}`);
          }
        }
      });

      try {
        await this.waitForHealth(port, child, stderrLines);
        procInfo.status = 'loaded';
        this.appendLog(modelId, 'system', `Health check passed on :${port} (pid=${child.pid})`);
        return {
          modelId: procInfo.modelId,
          port: procInfo.port,
          pid: procInfo.pid,
          status: procInfo.status,
          startedAt: procInfo.startedAt,
          modelPath: procInfo.modelPath,
          ...(procInfo.mmprojPath ? { mmprojPath: procInfo.mmprojPath } : {}),
          ...(procInfo.embeddings ? { embeddings: true } : {}),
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
    const proc = this.activeProcesses.get(modelId);
    if (!proc) return false;

    this.appendLog(modelId, 'system', `Stopping llama-server (pid=${proc.pid})...`);
    this.activeProcesses.delete(modelId);
    await this.terminateChild(proc.process);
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
    for (const modelId of Array.from(this.downloadAbortControllers.keys())) {
      this.cancelDownload(modelId);
    }
    const procs = Array.from(this.activeProcesses.values());
    this.activeProcesses.clear();
    await Promise.all(procs.map((p) => this.terminateChild(p.process)));
  }

  public async ensureModelReadyForInference(requestedModel?: string): Promise<ActiveLlamaProcess> {
    if (this.runtimeMode !== 'local') {
      throw new Error('llama-server is not available in Cloud Sandbox mode.');
    }

    if (requestedModel && requestedModel !== 'auto') {
      const active = this.activeProcesses.get(requestedModel);
      if (active && active.status === 'loaded') return active;
      await this.loadModel(requestedModel);
      const loaded = this.activeProcesses.get(requestedModel);
      if (!loaded) throw new Error(`Failed to load model "${requestedModel}".`);
      return loaded;
    }

    const loaded = this.getFirstLoadedModel();
    if (loaded) return loaded;

    const config = getConfig();
    const firstDownloaded = this.getConfiguredModelsState().find((m) => m.downloaded);
    const targetId =
      firstDownloaded?.id ?? config.models[0]?.id ?? getDiscoveredOllamaModels()[0]?.id;

    if (!targetId) {
      throw new Error('No local models configured or detected on disk.');
    }

    await this.loadModel(targetId);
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
