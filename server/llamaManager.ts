import { spawn, type ChildProcess } from 'node:child_process';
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
  RuntimeMode,
} from '../lib/types';
import { getConfig } from './config';
import { getDiscoveredOllamaModels } from './ollamaScanner';

const OMNIRUN_MODELS_DIR = path.resolve(os.homedir(), '.omnirun', 'models');
const PORT_MIN = 11500;
const PORT_MAX = 11599;

interface ActiveLlamaProcess {
  modelId: string;
  port: number;
  pid: number;
  process: ChildProcess;
  status: 'starting' | 'loaded';
  startedAt: string;
  modelPath: string;
  systemPrompt?: string;
}

interface DownloadState {
  progress: number;
  bytesDownloaded: number;
  totalBytes: number | null;
  status: 'downloading' | 'error';
  error: string | null;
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

class LlamaManager {
  public runtimeMode: RuntimeMode = 'cloud-sandbox';
  public llamaServerPath: string | null = null;
  private activeProcesses = new Map<string, ActiveLlamaProcess>();
  private downloadStates = new Map<string, DownloadState>();
  private modelErrors = new Map<string, string>();
  private downloadPromises = new Map<string, Promise<string>>();
  private loadPromises = new Map<string, Promise<ActiveProcessInfo>>();

  constructor() {
    const detected = detectLlamaServerBinary();
    this.runtimeMode = detected.runtimeMode;
    this.llamaServerPath = detected.llamaServerPath;
  }

  public refreshDetection(): { runtimeMode: RuntimeMode; llamaServerPath: string | null } {
    const detected = detectLlamaServerBinary();
    this.runtimeMode = detected.runtimeMode;
    this.llamaServerPath = detected.llamaServerPath;
    return detected;
  }

  private getSafeModelLocalPath(model: OmniRunModelConfig): string {
    const resolved = path.resolve(OMNIRUN_MODELS_DIR, model.file);
    if (!resolved.startsWith(OMNIRUN_MODELS_DIR + path.sep)) {
      throw new Error(`Unsafe model filename "${model.file}".`);
    }
    return resolved;
  }

  public getConfiguredModelsState(): ConfiguredModelState[] {
    const config = getConfig();
    return config.models.map((m) => {
      const localPath = this.getSafeModelLocalPath(m);
      const exists = fs.existsSync(localPath);
      let sizeBytes: number | null = null;
      if (exists) {
        try {
          sizeBytes = fs.statSync(localPath).size;
        } catch {
          sizeBytes = null;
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

  public async downloadHuggingFaceModel(model: OmniRunModelConfig): Promise<string> {
    const existingPromise = this.downloadPromises.get(model.id);
    if (existingPromise) return existingPromise;

    const promise = (async () => {
      fs.mkdirSync(OMNIRUN_MODELS_DIR, { recursive: true });
      const targetPath = this.getSafeModelLocalPath(model);
      if (fs.existsSync(targetPath)) {
        return targetPath;
      }

      const url = new URL(`https://huggingface.co/${model.repo}/resolve/main/${model.file}`);
      if (url.hostname !== 'huggingface.co') {
        throw new Error('Only huggingface.co downloads are permitted.');
      }

      this.modelErrors.delete(model.id);
      this.downloadStates.set(model.id, {
        progress: 0,
        bytesDownloaded: 0,
        totalBytes: null,
        status: 'downloading',
        error: null,
      });

      const partPath = `${targetPath}.part`;

      try {
        const res = await fetch(url.toString(), { redirect: 'follow' });
        if (!res.ok || !res.body) {
          throw new Error(`Hugging Face download failed (${res.status} ${res.statusText}).`);
        }

        const totalHeader = res.headers.get('content-length');
        const totalBytes = totalHeader ? Number(totalHeader) : null;
        let bytesDownloaded = 0;

        const nodeStream = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);
        nodeStream.on('data', (chunk: Buffer) => {
          bytesDownloaded += chunk.length;
          const progress =
            totalBytes && totalBytes > 0
              ? Math.min(99, Math.round((bytesDownloaded / totalBytes) * 100))
              : 0;
          this.downloadStates.set(model.id, {
            progress,
            bytesDownloaded,
            totalBytes,
            status: 'downloading',
            error: null,
          });
        });

        const fileStream = fs.createWriteStream(partPath);
        await pipeline(nodeStream, fileStream);
        fs.renameSync(partPath, targetPath);

        this.downloadStates.delete(model.id);
        return targetPath;
      } catch (err) {
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch {
          // ignore cleanup failure
        }
        const message = err instanceof Error ? err.message : 'Download failed.';
        this.downloadStates.set(model.id, {
          progress: 0,
          bytesDownloaded: 0,
          totalBytes: null,
          status: 'error',
          error: message,
        });
        throw err;
      } finally {
        this.downloadPromises.delete(model.id);
      }
    })();

    this.downloadPromises.set(model.id, promise);
    return promise;
  }

  private async waitForHealth(port: number, child: ChildProcess, stderrLines: string[]): Promise<void> {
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
      let ctxSize = 4096;
      let nGpuLayers = -1;
      let systemPrompt: string | undefined;

      if (hfModel) {
        modelPath = this.getSafeModelLocalPath(hfModel);
        if (!fs.existsSync(modelPath)) {
          modelPath = await this.downloadHuggingFaceModel(hfModel);
        }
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

      const child = spawn(this.llamaServerPath!, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      if (!child.pid) {
        throw new Error(`Failed to spawn llama-server for ${modelId}.`);
      }

      const stderrLines: string[] = [];
      child.stderr?.on('data', (chunk: Buffer) => {
        const lines = chunk.toString('utf8').split('\n').filter(Boolean);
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
        systemPrompt,
      };
      this.activeProcesses.set(modelId, procInfo);

      child.once('exit', (code, signal) => {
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
        return {
          modelId: procInfo.modelId,
          port: procInfo.port,
          pid: procInfo.pid,
          status: procInfo.status,
          startedAt: procInfo.startedAt,
          modelPath: procInfo.modelPath,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to start llama-server.';
        this.modelErrors.set(modelId, message);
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

  public buildLocalMessages(
    messages: ChatMessage[],
    systemPrompt?: string
  ): Array<{ role: ChatMessage['role']; content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> }> {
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
