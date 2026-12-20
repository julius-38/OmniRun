import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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

const OMNIRUN_DATA_DIR = process.env.OMNIRUN_DATA_DIR?.trim()
  ? path.resolve(process.env.OMNIRUN_DATA_DIR.trim())
  : path.resolve(os.homedir(), '.omnirun');
const DATASETS_DIR = path.join(OMNIRUN_DATA_DIR, 'datasets');
const LOCAL_DATASET_ROOT = process.env.OMNIRUN_LOCAL_DATASET_DIR?.trim()
  ? path.resolve(process.env.OMNIRUN_LOCAL_DATASET_DIR.trim())
  : path.resolve('D:\\', 'eyght-sandbox');
const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const IMPORT_EXTENSIONS = new Set(['.jsonl', '.json', '.csv']);
const IMPORT_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '__pycache__',
  'venv',
  '.venv',
  'site-packages',
  'models',
]);
const TRAIN_JOBS_DIR = path.join(OMNIRUN_DATA_DIR, 'train-jobs');
const TRAINED_MODELS_DIR = path.join(OMNIRUN_DATA_DIR, 'trained');
const TRAINER_SCRIPT_PATH = path.resolve(process.cwd(), 'trainer', 'train.py');
const GRPO_SCRIPT_PATH = path.resolve(process.cwd(), 'trainer', 'grpo_train.py');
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
  private registeredModelId: string | null = null;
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
    // Detect the local GPU trainer once at boot so the UI shows the real mode
    // (local-python vs cloud-sandbox-sim) instead of the default.
    void this.detectLocalPythonTrainer().then((check) => {
      if (check.available && this.mode === 'cloud-sandbox-sim') {
        this.mode = 'local-python';
        this.cliCommand = check.pythonBin;
        this.appendLog('system', check.reason);
      } else if (!check.available) {
        this.appendLog('system', `Local trainer not detected: ${check.reason}`);
      }
    });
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
      registeredModelId: this.registeredModelId,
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
      } else if (typeof obj.text === 'string' && obj.text.trim()) {
        previewMessages = [{ role: 'text', content: obj.text.slice(0, 320) }];
      } else {
        // Accept any JSON row shape (alpaca instruction/output, raw, etc.) -
        // train.py's prepare_row handles: messages, text, or the full object.
        const o = parsed as Record<string, unknown>;
        if (typeof o.instruction === 'string' && o.instruction.trim()) {
          const inputTxt = typeof o.input === 'string' ? o.input : '';
          previewMessages = [
            { role: 'user', content: String(o.instruction).slice(0, 320) },
            {
              role: 'assistant',
              content: String(o.output ?? o.response ?? '').slice(0, 320),
            },
            ...(inputTxt.trim() ? [{ role: 'input', content: inputTxt.slice(0, 320) }] : []),
          ];
        } else {
          previewMessages = [
            { role: 'raw', content: JSON.stringify(parsed).slice(0, 320) },
          ];
        }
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

  // ---- Import datasets straight from a local folder (e.g. eyght-sandbox) ----
  // Zero-copy: training reads the file from its original path, so even
  // multi-GB datasets import instantly with no 25 MB upload limit.

  public listLocalDatasetFiles(): {
    root: string;
    exists: boolean;
    files: Array<{ path: string; name: string; folder: string; sizeBytes: number }>;
  } {
    const root = path.resolve(LOCAL_DATASET_ROOT);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      return { root, exists: false, files: [] };
    }

    const files: Array<{ path: string; name: string; folder: string; sizeBytes: number }> = [];
    const walk = (dir: string, depth: number) => {
      if (files.length >= 300 || depth > 3) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (files.length >= 300) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const lower = entry.name.toLowerCase();
          if (IMPORT_SKIP_DIRS.has(lower) || lower.startsWith('dedup_backup')) continue;
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (!IMPORT_EXTENSIONS.has(ext)) continue;
          if (IMPORT_SKIP_DIRS.has(entry.name.toLowerCase())) continue;
          try {
            const stat = fs.statSync(full);
            if (stat.size > MAX_IMPORT_FILE_BYTES) continue;
            files.push({
              path: full,
              name: entry.name,
              folder: path.relative(root, dir) || '.',
              sizeBytes: stat.size,
            });
          } catch {
            // unreadable - skip
          }
        }
      }
    };
    walk(root, 0);
    files.sort((a, b) => a.name.localeCompare(b.name));
    return { root, exists: true, files };
  }

  private buildImportPreviewRow(
    obj: Record<string, unknown>,
    index: number
  ): TrainDatasetPreviewRow {
    let messages: Array<{ role: string; content: string }> = [];
    if (Array.isArray(obj.messages)) {
      messages = obj.messages
        .filter((m): m is { role?: unknown; content?: unknown } => Boolean(m && typeof m === 'object'))
        .map((m) => ({
          role: typeof m.role === 'string' && m.role.trim() ? m.role.trim() : 'user',
          content:
            typeof m.content === 'string'
              ? m.content.slice(0, 320)
              : JSON.stringify(m.content ?? '').slice(0, 320),
        }));
    } else if (typeof obj.text === 'string' && obj.text.trim()) {
      messages = [{ role: 'text', content: obj.text.slice(0, 320) }];
    } else {
      // alpaca-style or custom shapes: show a raw snippet - train.py's
      // prepare_row accepts any JSON row (falls back to the full object).
      messages = [{ role: 'raw', content: JSON.stringify(obj).slice(0, 320) }];
    }
    return { index, messageCount: messages.length, messages };
  }

  public async importLocalDataset(params: {
    absPath?: string;
    absPaths?: string[];
  }): Promise<TrainDatasetInfo> {
    const root = path.resolve(LOCAL_DATASET_ROOT);
    const requested = (params.absPaths ?? [params.absPath ?? ''])
      .filter(Boolean)
      .map((p) => path.resolve(p));
    if (requested.length === 0) {
      throw new Error('At least one dataset path is required.');
    }
    for (const abs of requested) {
      if (!abs.toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
        throw new Error(`Dataset path must be inside ${root}.`);
      }
      const ext = path.extname(abs).toLowerCase();
      if (!IMPORT_EXTENSIONS.has(ext)) {
        throw new Error(`Only .jsonl / .json / .csv datasets can be imported.`);
      }
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        throw new Error(`Dataset file not found: ${abs}`);
      }
      if (fs.statSync(abs).size > MAX_IMPORT_FILE_BYTES) {
        throw new Error('Dataset exceeds the 2 GB import limit.');
      }
    }

    // MULTI-SELECT: combine several datasets into one training file.
    if (requested.length > 1) {
      return this.combineLocalDatasets(requested);
    }

    const abs = requested[0];
    const ext = path.extname(abs).toLowerCase();
    const sizeBytes = fs.statSync(abs).size;

    // Preview: read the first 256 KB and parse up to 3 JSON lines.
    const previewRows: TrainDatasetPreviewRow[] = [];
    const previewBuf = Buffer.alloc(Math.min(sizeBytes, 256 * 1024));
    const fh = await fs.promises.open(abs, 'r');
    try {
      await fh.read(previewBuf, 0, previewBuf.length, 0);
    } finally {
      await fh.close();
    }
    const previewText = previewBuf.toString('utf8');
    for (const line of previewText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || previewRows.length >= 3) break;
      if (trimmed.length > 200_000) break; // single-line mega JSON - skip preview
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          previewRows.push(
            this.buildImportPreviewRow(parsed as Record<string, unknown>, previewRows.length + 1)
          );
        }
      } catch {
        // non-JSON line (csv header etc.) - skip
      }
    }

    // Row count: .jsonl / .csv count lines by streaming; .json arrays parse
    // fully when small enough (big ones train fine, we just skip the count).
    let rowCount = 0;
    if (ext === '.json') {
      if (sizeBytes <= 50 * 1024 * 1024) {
        try {
          const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
          if (Array.isArray(parsed)) rowCount = parsed.length;
        } catch {
          rowCount = 0;
        }
      }
    } else {
      rowCount = await new Promise<number>((resolve) => {
        let count = 0;
        let stream: fs.ReadStream;
        try {
          stream = fs.createReadStream(abs, { highWaterMark: 1024 * 1024 });
        } catch {
          resolve(0);
          return;
        }
        stream.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          for (let i = 0; i < buf.length; i++) {
            if (buf[i] === 10) count += 1;
          }
        });
        stream.on('end', () => resolve(count));
        stream.on('error', () => resolve(count));
      });
    }

    const datasetId = `ds-import-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const info: TrainDatasetInfo = {
      datasetId,
      filename: path.basename(abs),
      path: abs, // zero-copy: train.py reads straight from eyght-sandbox
      rowCount,
      sizeBytes,
      uploadedAt: new Date().toISOString(),
      previewRows,
    };

    this.datasets.set(datasetId, info);
    this.latestDataset = info;
    this.appendLog(
      'system',
      `Imported dataset from local folder: ${info.filename} (${(sizeBytes / 1024 / 1024).toFixed(1)} MB)`
    );
    this.emitStatus();
    return info;
  }

  // Combine several local datasets into one training file (multi-select).
  private async combineLocalDatasets(paths: string[]): Promise<TrainDatasetInfo> {
    fs.mkdirSync(DATASETS_DIR, { recursive: true });
    const datasetId = `ds-import-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const names = paths.map((p) => path.basename(p, path.extname(p)));
    const comboName = `${names.join('+')}`.slice(0, 60);
    const outPath = resolveWithinDir(DATASETS_DIR, `${datasetId}-${comboName}.jsonl`);

    const previewRows: TrainDatasetPreviewRow[] = [];
    let rowCount = 0;
    let totalBytes = 0;
    const buildPreview = (obj: Record<string, unknown>, index: number) =>
      this.buildImportPreviewRow(obj, index);

    for (const src of paths) {
      const ext = path.extname(src).toLowerCase();
      let rows: string[] = [];

      if (ext === '.json' && fs.statSync(src).size <= 50 * 1024 * 1024) {
        // a .json array file - each element becomes a JSONL row
        try {
          const parsed = JSON.parse(fs.readFileSync(src, 'utf8')) as unknown;
          if (Array.isArray(parsed)) {
            rows = parsed.map((el) => JSON.stringify(el));
          }
        } catch {
          rows = [];
        }
      }

      if (rows.length === 0) {
        const text = fs.readFileSync(src, 'utf8');
        rows = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      }

      for (const row of rows) {
        const trimmed = row.trim();
        if (!trimmed) continue;
        if (totalBytes > 200 * 1024 * 1024) {
          throw new Error('Combined dataset exceeds the 200 MB limit.');
        }
        rowCount += 1;
        totalBytes += Buffer.byteLength(trimmed, 'utf8') + 1;
        if (previewRows.length < 3) {
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              previewRows.push(buildPreview(parsed as Record<string, unknown>, previewRows.length + 1));
            }
          } catch {
            // non-JSON line - no preview
          }
        }
      }

      fs.appendFileSync(outPath, `${rows.map((r) => r.trim()).filter(Boolean).join('\n')}\n`);
    }

    if (rowCount === 0) {
      try {
        if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      } catch {
        // ignore
      }
      throw new Error('No usable rows found in the selected datasets.');
    }

    const info: TrainDatasetInfo = {
      datasetId,
      filename: `${comboName}.jsonl`,
      path: outPath,
      rowCount,
      sizeBytes: totalBytes,
      uploadedAt: new Date().toISOString(),
      previewRows,
    };
    this.datasets.set(datasetId, info);
    this.latestDataset = info;
    this.appendLog(
      'system',
      `Imported combined dataset (${paths.length} files, ${rowCount.toLocaleString()} rows): ${comboName}.jsonl`
    );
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
          // torch cold-import on Windows takes 5-10s - a tight timeout here
          // falsely falls back to the Cloud Sandbox simulation.
          { timeout: 30_000 }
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

  public async startTraining(
    rawParams: Partial<TrainHyperparameters> & {
      steps?: number;
      numGenerations?: number;
    }
  ): Promise<TrainStatusPayload> {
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
    const trainMode: 'sft' | 'grpo' = rawParams.mode === 'grpo' ? 'grpo' : 'sft';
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
      mode: trainMode,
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
      mode: trainMode,
      steps: Math.max(
        10,
        Math.round(Number(rawParams.steps ?? 200) || 200)
      ),
      num_generations: Math.max(
        2,
        Math.round(Number(rawParams.numGenerations ?? 4) || 4)
      ),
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
    const trainerScript = trainMode === 'grpo' ? GRPO_SCRIPT_PATH : TRAINER_SCRIPT_PATH;
    this.cliCommand = `python3 ${trainMode === 'grpo' ? 'trainer/grpo_train.py' : 'trainer/train.py'} --config "${jobJsonPath}"`;
    this.outputDir = outputDir;
    this.ggufPath = null;
    this.metrics = [];
    this.logs = [];
    this.error = null;
    this.startedAt = new Date().toISOString();
    this.finishedAt = null;

    const envCheck = await this.detectLocalPythonTrainer();
    if (envCheck.available && envCheck.pythonBin && fs.existsSync(trainerScript)) {
      this.mode = 'local-python';
      this.emitStatus();
      this.spawnPythonWorker(envCheck.pythonBin, jobJsonPath, trainerScript);
    } else {
      this.mode = 'cloud-sandbox-sim';
      this.emitStatus();
      this.appendLog('system', envCheck.reason);
      this.startSimulatedRun(hyperparams, dataset, outputDir);
    }

    return this.getStatusPayload();
  }

  // After training completes: ensure a GGUF exists (convert if needed) and
  // register the model in omnirun.yaml so it appears in Model Manager + chat.
  private async finalizeTrainedModel(): Promise<void> {
    try {
      const outputDir = this.outputDir;
      if (!outputDir || !fs.existsSync(path.join(outputDir, 'config.json'))) {
        return;
      }
      const modelId = this.currentJob?.jobName ?? path.basename(outputDir);

      if (!this.ggufPath || !fs.existsSync(this.ggufPath)) {
        // GRPO saves a plain HF model dir - convert it with the OmniRun wrapper
        this.stage = 'Exporting GGUF';
        this.appendLog('system', 'Converting the trained model to GGUF...');
        this.emitStatus();

        let converterDir: string | null = null;
        let probeDir = llamaManager.llamaServerPath
          ? path.dirname(path.resolve(llamaManager.llamaServerPath))
          : null;
        for (let i = 0; probeDir && i < 6; i++) {
          if (fs.existsSync(path.join(probeDir, 'convert_hf_to_gguf.py'))) {
            converterDir = probeDir;
            break;
          }
          const parent = path.dirname(probeDir);
          if (parent === probeDir) break;
          probeDir = parent;
        }
        if (!converterDir) {
          this.appendLog('stderr', 'Auto-add skipped: convert_hf_to_gguf.py not found.');
          return;
        }

        const pythonBin = process.env.OMNIRUN_PYTHON_BIN?.trim() || 'python';
        const modelsDir = path.join(OMNIRUN_DATA_DIR, 'models');
        fs.mkdirSync(modelsDir, { recursive: true });
        const ggufPath = path.join(modelsDir, `${modelId}.gguf`);
        const wrapper = path.resolve(process.cwd(), 'trainer', 'convert_to_gguf.py');

        await new Promise<void>((resolve, reject) => {
          const conv = spawn(
            pythonBin,
            [wrapper, outputDir, '--outfile', ggufPath, '--outtype', 'f16'],
            {
              stdio: ['ignore', 'pipe', 'pipe'],
              env: {
                ...process.env,
                OMNIRUN_LLAMA_CPP_DIR: converterDir as string,
              },
            }
          );
          let errTail = '';
          conv.stdout?.on('data', (c: Buffer) => {
            const t = c.toString('utf8').trim();
            if (t) this.appendLog('stdout', t.slice(0, 300));
          });
          conv.stderr?.on('data', (c: Buffer) => {
            const t = c.toString('utf8').trim();
            if (t) {
              errTail = `${errTail}${t}`.slice(-500);
              this.appendLog('stderr', t.slice(0, 300));
            }
          });
          conv.once('error', reject);
          conv.once('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`GGUF conversion failed (code ${code}): ${errTail.slice(-250)}`));
          });
        });
        this.ggufPath = ggufPath;
      } else {
        // SFT already produced a GGUF (train.py convert step) - put it in the
        // shared models dir so llama-server can load it.
        const modelsDir = path.join(OMNIRUN_DATA_DIR, 'models');
        fs.mkdirSync(modelsDir, { recursive: true });
        const target = path.join(modelsDir, `${modelId}.gguf`);
        if (path.resolve(this.ggufPath) !== path.resolve(target)) {
          fs.copyFileSync(this.ggufPath, target);
          this.ggufPath = target;
        }
      }

      // register in omnirun.yaml (local/ pattern - same as the merge studio)
      const { getConfig, saveConfigObject } = await import('./config');
      const config = getConfig();
      const nextModels = [
        ...config.models.filter((m) => m.id !== modelId),
        {
          id: modelId,
          repo: `local/trained-${modelId}`,
          file: `${modelId}.gguf`,
          n_gpu_layers: -1,
          ctx_size: 2048,
          system_prompt: `You are ${modelId}, a locally trained model.`,
        },
      ];
      saveConfigObject({ ...config, models: nextModels });

      this.stage = 'Completed';
      this.registeredModelId = modelId;
      this.appendLog(
        'system',
        `Auto-added "${modelId}" - it is now in the Model Manager and ready to Load/chat.`
      );
      this.emitStatus();
    } catch (err) {
      this.stage = 'Completed';
      this.appendLog(
        'stderr',
        `Auto-add failed (trained model still saved at ${this.outputDir}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      this.emitStatus();
    }
  }

  private spawnPythonWorker(
    pythonBin: string,
    jobJsonPath: string,
    trainerScript: string
  ): void {
    this.appendLog(
      'system',
      `Spawning ${pythonBin} ${path.basename(trainerScript)} --config ${jobJsonPath}`
    );

    const child = spawn(pythonBin, [trainerScript, '--config', jobJsonPath], {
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
            // AUTO-ADD: make every finished trained model instantly usable -
            // convert GRPO outputs to GGUF, register in omnirun.yaml.
            void this.finalizeTrainedModel();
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
