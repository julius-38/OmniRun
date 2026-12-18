import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  TrainDatasetInfo,
  TrainDatasetPreviewRow,
  TrainExecutionMode,
  TrainHyperparameters,
  TrainJobStatus,
  TrainLogEntry,
  TrainMetricPoint,
  TrainStatusPayload,
} from '../lib/types';
import { llamaManager } from './llamaManager';
import { getHardwareProfile } from './telemetry';

function isLargeParamModel(modelId: string): boolean {
  return /\b(1[0-9]|[2-9]\d+)b\b/i.test(modelId);
}

const execFileAsync = promisify(execFile);

const DATASETS_DIR = path.resolve(os.homedir(), '.omnirun', 'datasets');
const TRAIN_JOBS_DIR = path.resolve(os.homedir(), '.omnirun', 'train-jobs');
const TRAINED_MODELS_DIR = path.resolve(os.homedir(), '.omnirun', 'trained');
const TRAINER_SCRIPT_PATH = path.resolve(process.cwd(), 'trainer', 'train.py');
const MAX_LOG_ENTRIES = 300;
const MAX_DATASET_BYTES = 25 * 1024 * 1024;

function resolveWithinDir(baseDir: string, relativeName: string): string {
  const resolved = path.resolve(baseDir, relativeName);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error(`Unsafe path outside "${baseDir}".`);
  }
  return resolved;
}

function sanitizeSlug(raw: string, fallback: string): string {
  const clean = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return clean.slice(0, 64) || fallback;
}

interface WorkerStepMessage {
  step?: unknown;
  total_steps?: unknown;
  loss?: unknown;
  lr?: unknown;
  vram_gb?: unknown;
  event?: unknown;
  stage?: unknown;
  message?: unknown;
  output_dir?: unknown;
  gguf_path?: unknown;
  error?: unknown;
}

class TrainManager {
  private emitter = new EventEmitter();
  private datasets = new Map<string, TrainDatasetInfo>();
  private latestDataset: TrainDatasetInfo | null = null;

  private status: TrainJobStatus = 'idle';
  private mode: TrainExecutionMode = 'cloud-sandbox-sim';
  private stage = 'Idle';
  private currentJob: TrainHyperparameters | null = null;
  private jobJsonPath: string | null = null;
  private cliCommand: string | null = null;
  private outputDir: string | null = null;
  private ggufPath: string | null = null;
  private metrics: TrainMetricPoint[] = [];
  private logs: TrainLogEntry[] = [];
  private error: string | null = null;
  private startedAt: string | null = null;
  private finishedAt: string | null = null;

  private activeChild: ChildProcess | null = null;
  private simTimer: ReturnType<typeof setInterval> | null = null;
  private stopRequested = false;

  constructor() {
    this.emitter.setMaxListeners(50);
  }

  public getStatusPayload(): TrainStatusPayload {
    return {
      status: this.status,
      mode: this.mode,
      stage: this.stage,
      currentJob: this.currentJob,
      jobJsonPath: this.jobJsonPath,
      cliCommand: this.cliCommand,
      outputDir: this.outputDir,
      ggufPath: this.ggufPath,
      dataset: this.latestDataset,
      metrics: [...this.metrics],
      logs: [...this.logs],
      error: this.error,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    };
  }

  public subscribe(listener: (event: string, data: unknown) => void): () => void {
    const onMetric = (data: TrainMetricPoint) => listener('metric', data);
    const onLog = (data: TrainLogEntry) => listener('log', data);
    const onStatus = (data: TrainStatusPayload) => listener('status', data);

    this.emitter.on('metric', onMetric);
    this.emitter.on('log', onLog);
    this.emitter.on('status', onStatus);

    return () => {
      this.emitter.off('metric', onMetric);
      this.emitter.off('log', onLog);
      this.emitter.off('status', onStatus);
    };
  }

  private emitStatus(): void {
    this.emitter.emit('status', this.getStatusPayload());
  }

  private appendLog(stream: TrainLogEntry['stream'], rawLine: string): void {
    const clean = rawLine.replace(/\r/g, '').trimEnd();
    if (!clean) return;
    const entry: TrainLogEntry = {
      id: `tlog-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      stream,
      line: clean,
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
    }
    this.emitter.emit('log', entry);
  }

  private pushMetric(point: TrainMetricPoint): void {
    this.metrics.push(point);
    this.emitter.emit('metric', point);
  }

  public uploadDataset(params: { filename: string; content: string }): TrainDatasetInfo {
    const content = params.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('Dataset file content is empty.');
    }
    const sizeBytes = Buffer.byteLength(content, 'utf8');
    if (sizeBytes > MAX_DATASET_BYTES) {
      throw new Error('Dataset exceeds the 25 MB upload limit.');
    }

    const lines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (lines.length === 0) {
      throw new Error('No JSONL rows found in uploaded dataset.');
    }

    const previewRows: TrainDatasetPreviewRow[] = [];
    for (let i = 0; i < lines.length; i++) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines[i]);
      } catch {
        throw new Error(`Invalid JSON syntax on line ${i + 1}.`);
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Line ${i + 1} must be a JSON object.`);
      }

      const obj = parsed as { messages?: unknown; text?: unknown };
      let previewMessages: Array<{ role: string; content: string }> = [];

      if (Array.isArray(obj.messages)) {
        previewMessages = obj.messages
          .filter(
            (m): m is { role?: unknown; content?: unknown } =>
              Boolean(m && typeof m === 'object')
          )
          .map((m) => ({
            role: typeof m.role === 'string' && m.role.trim() ? m.role.trim() : 'user',
            content:
              typeof m.content === 'string'
                ? m.content.slice(0, 320)
                : JSON.stringify(m.content ?? '').slice(0, 320),
          }));
        if (previewMessages.length === 0) {
          throw new Error(`Line ${i + 1} has an empty "messages" array.`);
        }
      } else if (typeof obj.text === 'string' && obj.text.trim()) {
        previewMessages = [{ role: 'text', content: obj.text.slice(0, 320) }];
      } else {
        throw new Error(
          `Line ${i + 1} must include a "messages" array (e.g. {"messages": [{"role": "user", "content": "..."}]}).`
        );
      }

      if (previewRows.length < 3) {
        previewRows.push({
          index: i + 1,
          messageCount: previewMessages.length,
          messages: previewMessages,
        });
      }
    }

    fs.mkdirSync(DATASETS_DIR, { recursive: true });
    const baseName = sanitizeSlug(
      path.basename(params.filename || 'dataset.jsonl', '.jsonl'),
      'dataset'
    );
    const datasetId = `ds-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const safeFilename = `${baseName}.jsonl`;
    const storedName = `${datasetId}-${safeFilename}`;
    const filePath = resolveWithinDir(DATASETS_DIR, storedName);

    fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');

    const info: TrainDatasetInfo = {
      datasetId,
      filename: safeFilename,
      path: filePath,
      rowCount: lines.length,
      sizeBytes,
      uploadedAt: new Date().toISOString(),
      previewRows,
    };

    this.datasets.set(datasetId, info);
    this.latestDataset = info;
    this.emitStatus();
    return info;
  }

  private async detectLocalPythonTrainer(): Promise<{
    available: boolean;
    pythonBin: string | null;
    reason: string;
  }> {
    if (llamaManager.runtimeMode !== 'local') {
      return {
        available: false,
        pythonBin: null,
        reason: 'Cloud Sandbox mode active (no local llama-server runtime).',
      };
    }

    let hasNvidiaGpu = false;
    try {
      const { stdout } = await execFileAsync(
        'nvidia-smi',
        ['--query-gpu=name', '--format=csv,noheader'],
        { timeout: 1500 }
      );
      hasNvidiaGpu = Boolean(stdout.trim());
    } catch {
      hasNvidiaGpu = false;
    }

    if (!hasNvidiaGpu) {
      return {
        available: false,
        pythonBin: null,
        reason: 'No CUDA GPU detected via nvidia-smi; running Cloud Sandbox simulation.',
      };
    }

    const candidates = [
      process.env.OMNIRUN_PYTHON_BIN?.trim(),
      'python3',
      'python',
    ].filter((c): c is string => Boolean(c));

    for (const bin of candidates) {
      try {
        await execFileAsync(
          bin,
          ['-c', 'import torch, transformers, peft, trl, bitsandbytes'],
          { timeout: 4000 }
        );
        return {
          available: true,
          pythonBin: bin,
          reason: `Local Python trainer ready (${bin})`,
        };
      } catch {
        // try next interpreter
      }
    }

    return {
      available: false,
      pythonBin: null,
      reason:
        'Python training dependencies (torch/transformers/peft/trl/bitsandbytes) not found; running Cloud Sandbox simulation.',
    };
  }

  public async startTraining(rawParams: Partial<TrainHyperparameters>): Promise<TrainStatusPayload> {
    if (this.status === 'running') {
      throw new Error('A training job is already running. Stop it before starting a new one.');
    }

    const dataset =
      (rawParams.datasetId ? this.datasets.get(rawParams.datasetId) : undefined) ??
      this.latestDataset;

    if (!dataset || !fs.existsSync(dataset.path)) {
      throw new Error('Upload a valid .jsonl dataset before starting training.');
    }

    const baseModel = String(rawParams.baseModel ?? '').trim();
    if (!baseModel || baseModel.length > 200 || /[\r\n\0]/.test(baseModel)) {
      throw new Error('A valid Hugging Face base model repo ID is required.');
    }

    const jobName = sanitizeSlug(
      String(rawParams.jobName ?? `${baseModel.split('/').pop() || 'model'}-lora`),
      `omnirun-lora-${Date.now()}`
    );

    const hwProfile = await getHardwareProfile();
    const loraR = Math.min(128, Math.max(4, Math.round(Number(rawParams.loraR ?? 16) || 16)));
    const loraAlpha = Math.min(
      256,
      Math.max(4, Math.round(Number(rawParams.loraAlpha ?? loraR * 2) || loraR * 2))
    );
    const learningRate = Math.min(
      1e-2,
      Math.max(1e-6, Number(rawParams.learningRate ?? 2e-4) || 2e-4)
    );
    const epochs = Math.min(50, Math.max(0.1, Number(rawParams.epochs ?? 1) || 1));
    const batchSize = Math.min(
      64,
      Math.max(1, Math.round(Number(rawParams.batchSize ?? hwProfile.batch_size) || hwProfile.batch_size))
    );
    const maxSeqLength = Math.min(
      32768,
      Math.max(
        128,
        Math.round(Number(rawParams.maxSeqLength ?? hwProfile.max_seq_length) || hwProfile.max_seq_length)
      )
    );
    const useLiger = rawParams.useLiger !== false;
    const defaultCpuOffload =
      hwProfile.tier === 'mid-vram' && isLargeParamModel(baseModel)
        ? true
        : hwProfile.cpu_offload;
    const cpuOffload =
      typeof rawParams.cpuOffload === 'boolean' ? rawParams.cpuOffload : defaultCpuOffload;
    const allowFullMerge =
      typeof rawParams.allowFullMerge === 'boolean'
        ? rawParams.allowFullMerge
        : hwProfile.allow_full_merge;
    const convertToGguf = rawParams.convertToGguf !== false;

    const hyperparams: TrainHyperparameters = {
      jobName,
      baseModel,
      datasetId: dataset.datasetId,
      loraR,
      loraAlpha,
      learningRate,
      epochs,
      batchSize,
      maxSeqLength,
      useLiger,
      cpuOffload,
      allowFullMerge,
      convertToGguf,
    };

    const jobId = `job-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const jobDir = resolveWithinDir(TRAIN_JOBS_DIR, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.mkdirSync(TRAINED_MODELS_DIR, { recursive: true });

    const outputDir = resolveWithinDir(TRAINED_MODELS_DIR, jobName);
    const jobJsonPath = resolveWithinDir(jobDir, 'job.json');

    const jobConfig = {
      job_name: jobName,
      base_model: baseModel,
      dataset_path: dataset.path,
      output_dir: outputDir,
      use_liger: useLiger,
      cpu_offload: cpuOffload,
      allow_full_merge: allowFullMerge,
      lora_r: loraR,
      lora_alpha: loraAlpha,
      learning_rate: learningRate,
      epochs,
      batch_size: batchSize,
      max_seq_length: maxSeqLength,
      convert_to_gguf: convertToGguf,
      gguf_quant: 'q8_0',
    };

    fs.writeFileSync(jobJsonPath, `${JSON.stringify(jobConfig, null, 2)}\n`, 'utf8');

    this.stopRequested = false;
    this.status = 'running';
    this.stage = 'Starting';
    this.currentJob = hyperparams;
    this.jobJsonPath = jobJsonPath;
    this.cliCommand = `python3 trainer/train.py --config "${jobJsonPath}"`;
    this.outputDir = outputDir;
    this.ggufPath = null;
    this.metrics = [];
    this.logs = [];
    this.error = null;
    this.startedAt = new Date().toISOString();
    this.finishedAt = null;

    const envCheck = await this.detectLocalPythonTrainer();
    if (envCheck.available && envCheck.pythonBin && fs.existsSync(TRAINER_SCRIPT_PATH)) {
      this.mode = 'local-python';
      this.emitStatus();
      this.spawnPythonWorker(envCheck.pythonBin, jobJsonPath);
    } else {
      this.mode = 'cloud-sandbox-sim';
      this.emitStatus();
      this.appendLog('system', envCheck.reason);
      this.startSimulatedRun(hyperparams, dataset, outputDir);
    }

    return this.getStatusPayload();
  }

  private spawnPythonWorker(pythonBin: string, jobJsonPath: string): void {
    this.appendLog(
      'system',
      `Spawning ${pythonBin} trainer/train.py --config ${jobJsonPath}`
    );

    const child = spawn(pythonBin, [TRAINER_SCRIPT_PATH, '--config', jobJsonPath], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
      },
    });

    this.activeChild = child;
    let stdoutBuffer = '';

    const handleWorkerLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;

      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const msg = JSON.parse(trimmed) as WorkerStepMessage;
          if (typeof msg.step === 'number' && typeof msg.loss === 'number') {
            const point: TrainMetricPoint = {
              step: msg.step,
              totalSteps: Number(msg.total_steps ?? msg.step) || msg.step,
              loss: Number(msg.loss),
              lr: Number(msg.lr ?? this.currentJob?.learningRate ?? 0),
              vramGb: Number(msg.vram_gb ?? 0),
              timestamp: new Date().toISOString(),
            };
            this.stage = `Training step ${point.step}/${point.totalSteps}`;
            this.pushMetric(point);
            this.emitStatus();
            return;
          }
          if (msg.event === 'status') {
            const stageMsg = typeof msg.message === 'string' ? msg.message : String(msg.stage ?? '');
            if (typeof msg.stage === 'string') {
              this.stage = msg.stage;
            }
            this.appendLog('system', stageMsg);
            this.emitStatus();
            return;
          }
          if (msg.event === 'completed') {
            if (typeof msg.output_dir === 'string') this.outputDir = msg.output_dir;
            if (typeof msg.gguf_path === 'string') this.ggufPath = msg.gguf_path;
            this.appendLog(
              'system',
              `Training complete. Merged weights saved to ${this.outputDir}${
                this.ggufPath ? ` (GGUF: ${this.ggufPath})` : ''
              }`
            );
            return;
          }
          if (msg.event === 'error' && typeof msg.error === 'string') {
            this.error = msg.error;
            this.appendLog('stderr', msg.error);
            return;
          }
        } catch {
          // treat as standard log line
        }
      }

      this.appendLog('stdout', trimmed);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) {
        handleWorkerLine(line);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) {
          this.appendLog('stderr', line);
        }
      }
    });

    child.once('error', (err) => {
      if (this.activeChild === child) {
        this.activeChild = null;
      }
      this.status = 'error';
      this.stage = 'Worker Error';
      this.error = err.message;
      this.finishedAt = new Date().toISOString();
      this.appendLog('stderr', `Failed to spawn Python worker: ${err.message}`);
      this.emitStatus();
    });

    child.once('exit', (code, signal) => {
      if (stdoutBuffer.trim()) {
        handleWorkerLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      if (this.activeChild === child) {
        this.activeChild = null;
      }
      this.finishedAt = new Date().toISOString();

      if (this.stopRequested) {
        this.status = 'stopped';
        this.stage = 'Stopped';
        this.emitStatus();
        return;
      }

      if (code === 0) {
        this.status = 'completed';
        this.stage = 'Completed';
      } else {
        this.status = 'error';
        this.stage = 'Failed';
        if (!this.error) {
          this.error = `Training worker exited with code ${code ?? 'unknown'}${
            signal ? ` (${signal})` : ''
          }`;
        }
      }
      this.emitStatus();
    });
  }

  private startSimulatedRun(
    params: TrainHyperparameters,
    dataset: TrainDatasetInfo,
    outputDir: string
  ): void {
    const totalSteps = Math.max(
      16,
      Math.min(48, Math.ceil((dataset.rowCount * params.epochs) / Math.max(1, params.batchSize)) * 4)
    );
    let step = 0;

    const baseVram = params.maxSeqLength >= 4096 ? 11.4 : params.maxSeqLength >= 2048 ? 8.6 : 6.8;
    const ligerSaving = params.useLiger ? 1.5 : 0;
    const offloadSaving = params.cpuOffload ? 2.4 : 0;
    const targetVram = Math.max(3.2, Number((baseVram - ligerSaving - offloadSaving).toFixed(2)));

    this.stage = 'loading_model';
    this.appendLog(
      'system',
      `[Cloud Sandbox Preview] job.json written · Dataset: ${dataset.filename} (${dataset.rowCount} rows)`
    );
    this.appendLog(
      'system',
      `[Cloud Sandbox Preview] 4-bit NF4 + LoRA r=${params.loraR} · Liger=${params.useLiger} · CPU Offload=${params.cpuOffload}`
    );
    this.emitStatus();

    this.simTimer = setInterval(() => {
      if (this.stopRequested || this.status !== 'running') {
        if (this.simTimer) {
          clearInterval(this.simTimer);
          this.simTimer = null;
        }
        return;
      }

      step += 1;
      const progress = step / totalSteps;
      const decay = 2.15 * Math.exp(-2.3 * progress) + 0.42;
      const jitter = Math.sin(step * 1.7) * 0.045;
      const loss = Number(Math.max(0.18, decay + jitter).toFixed(4));
      const cosine = 0.5 * (1 + Math.cos(Math.PI * progress));
      const lr = Number((params.learningRate * Math.max(0.05, cosine)).toExponential(3));
      const vramGb = Number(
        (targetVram + Math.min(0.45, step * 0.03) + Math.cos(step) * 0.04).toFixed(2)
      );

      const point: TrainMetricPoint = {
        step,
        totalSteps,
        loss,
        lr,
        vramGb,
        timestamp: new Date().toISOString(),
      };
      this.stage = `Training step ${step}/${totalSteps}`;
      this.pushMetric(point);

      if (step === 1 || step % 5 === 0 || step === totalSteps) {
        this.appendLog(
          'stdout',
          JSON.stringify({
            step,
            total_steps: totalSteps,
            loss,
            lr,
            vram_gb: vramGb,
          })
        );
      }

      if (step >= totalSteps) {
        if (this.simTimer) {
          clearInterval(this.simTimer);
          this.simTimer = null;
        }
        this.status = 'completed';
        this.stage = 'Completed';
        this.finishedAt = new Date().toISOString();
        this.ggufPath = params.convertToGguf
          ? path.join(outputDir, `${params.jobName}.q8_0.gguf`)
          : null;
        this.appendLog(
          'system',
          `[Cloud Sandbox Preview] LoRA merge simulated. Export job.json and run locally to write ${outputDir}.`
        );
      }

      this.emitStatus();
    }, 360);
  }

  public async stopTraining(): Promise<TrainStatusPayload> {
    if (this.status !== 'running') {
      return this.getStatusPayload();
    }

    this.stopRequested = true;
    this.appendLog('system', 'Stopping active training job...');

    if (this.simTimer) {
      clearInterval(this.simTimer);
      this.simTimer = null;
      this.status = 'stopped';
      this.stage = 'Stopped';
      this.finishedAt = new Date().toISOString();
      this.emitStatus();
      return this.getStatusPayload();
    }

    const child = this.activeChild;
    if (child && child.exitCode === null && !child.killed) {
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

    this.status = 'stopped';
    this.stage = 'Stopped';
    this.finishedAt = new Date().toISOString();
    this.emitStatus();
    return this.getStatusPayload();
  }

  public async shutdown(): Promise<void> {
    if (this.status === 'running') {
      await this.stopTraining();
    }
  }
}

export const trainManager = new TrainManager();
