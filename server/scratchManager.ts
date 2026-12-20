import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import readline from 'node:readline';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ScratchCorpusInfo,
  ScratchHyperparameters,
  ScratchMetricPoint,
  ScratchPresetId,
  ScratchStatusPayload,
  TrainExecutionMode,
  TrainJobStatus,
  TrainLogEntry,
} from '../lib/types';
import { llamaManager } from './llamaManager';
import { getConfig, saveConfigObject } from './config';

const execFileAsync = promisify(execFile);

const OMNIRUN_DATA_DIR = process.env.OMNIRUN_DATA_DIR?.trim()
  ? path.resolve(process.env.OMNIRUN_DATA_DIR.trim())
  : path.resolve(os.homedir(), '.omnirun');
const SCRATCH_CORPORA_DIR = path.join(OMNIRUN_DATA_DIR, 'scratch-corpora');
const SCRATCH_JOBS_DIR = path.join(OMNIRUN_DATA_DIR, 'scratch-jobs');
const SCRATCH_MODELS_DIR = path.join(OMNIRUN_DATA_DIR, 'scratch');
const SCRATCH_SCRIPT_PATH = path.resolve(process.cwd(), 'trainer', 'scratch_train.py');
const MAX_CORPUS_BYTES = 25 * 1024 * 1024;
const MAX_LOG_ENTRIES = 300;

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

interface ScratchWorkerJson {
  step?: unknown;
  total_steps?: unknown;
  loss?: unknown;
  perplexity?: unknown;
  tok_per_sec?: unknown;
  sample_text?: unknown;
  event?: unknown;
  stage?: unknown;
  message?: unknown;
  output_dir?: unknown;
  param_count?: unknown;
  error?: unknown;
}

export function estimateLlamaParamCount(params: {
  hiddenSize: number;
  numHiddenLayers: number;
  vocabSize: number;
}): number {
  const h = params.hiddenSize;
  const l = params.numHiddenLayers;
  const v = params.vocabSize;
  const inter = Math.ceil((h * 8) / 3 / 64) * 64;
  const embed = v * h;
  const attn = 4 * h * h;
  const mlp = 3 * h * inter;
  const norms = 2 * h;
  return embed + l * (attn + mlp + norms) + h;
}

class ScratchManager {
  private emitter = new EventEmitter();
  private corpora = new Map<string, ScratchCorpusInfo>();
  private latestCorpus: ScratchCorpusInfo | null = null;

  private status: TrainJobStatus = 'idle';
  private mode: TrainExecutionMode = 'cloud-sandbox-sim';
  private stage = 'Idle';
  private currentJob: ScratchHyperparameters | null = null;
  private jobJsonPath: string | null = null;
  private cliCommand: string | null = null;
  private outputDir: string | null = null;
  private ggufPath: string | null = null;
  private registeredModelId: string | null = null;
  private paramCount: number | null = null;
  private metrics: ScratchMetricPoint[] = [];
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

  public getStatusPayload(): ScratchStatusPayload {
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
      paramCount: this.paramCount,
      corpus: this.latestCorpus,
      metrics: [...this.metrics],
      logs: [...this.logs],
      error: this.error,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    };
  }

  public subscribe(listener: (event: string, data: unknown) => void): () => void {
    const onMetric = (data: ScratchMetricPoint) => listener('metric', data);
    const onLog = (data: TrainLogEntry) => listener('log', data);
    const onStatus = (data: ScratchStatusPayload) => listener('status', data);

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
      id: `slog-${crypto.randomUUID().slice(0, 8)}`,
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

  private pushMetric(point: ScratchMetricPoint): void {
    this.metrics.push(point);
    this.emitter.emit('metric', point);
  }

  // Import a dataset straight from the local folder (e.g. eyght-sandbox)
  // and convert it into a plain-text training corpus for scratch training.
  // Handles chat "messages" rows, alpaca instruction/output rows, and plain
  // "text" rows - same shapes the Train Studio accepts.
  public async importLocalCorpus(params: {
    absPath: string;
  }): Promise<ScratchCorpusInfo> {
    const root = process.env.OMNIRUN_LOCAL_DATASET_DIR?.trim()
      ? path.resolve(process.env.OMNIRUN_LOCAL_DATASET_DIR.trim())
      : path.resolve('D:\\', 'eyght-sandbox');
    const abs = path.resolve(params.absPath);
    if (!abs.toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
      throw new Error(`Dataset path must be inside ${root}.`);
    }
    const ext = path.extname(abs).toLowerCase();
    if (!['.jsonl', '.json', '.csv', '.txt'].includes(ext)) {
      throw new Error('Only .jsonl / .json / .csv / .txt files can be imported.');
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Dataset file not found: ${abs}`);
    }
    const sizeBytes = fs.statSync(abs).size;
    if (sizeBytes > 2 * 1024 * 1024 * 1024) {
      throw new Error('Dataset exceeds the 2 GB import limit.');
    }

    // Build the corpus text by streaming the file line by line.
    const parts: string[] = [];
    let lineIdx = 0;
    let usedRows = 0;
    let truncated = false;
    const readStream = fs.createReadStream(abs, {
      encoding: 'utf8',
      highWaterMark: 1024 * 512,
    });
    const rl = readline.createInterface({ input: readStream });

    const rowToText = (obj: Record<string, unknown>): string | null => {
      if (Array.isArray(obj.messages)) {
        const turns = (obj.messages as Array<{ role?: unknown; content?: unknown }>)
          .map((m) => {
            const role =
              typeof m.role === 'string' && m.role.trim() ? m.role.trim().toLowerCase() : 'user';
            const content =
              typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
            if (role === 'assistant') return `Assistant: ${content}`;
            if (role === 'system') return content;
            return `User: ${content}`;
          })
          .filter(Boolean);
        return turns.join('\n');
      }
      if (typeof obj.instruction === 'string' && obj.instruction.trim()) {
        const inputTxt = typeof obj.input === 'string' && obj.input.trim() ? `\nInput: ${obj.input}` : '';
        const outputTxt = typeof obj.output === 'string' ? `\nAnswer: ${obj.output}` : '';
        return `Question: ${obj.instruction}${inputTxt}${outputTxt}`;
      }
      if (typeof obj.text === 'string' && obj.text.trim()) {
        return obj.text;
      }
      return null;
    };

    let totalChars = 0;
    for await (const rawLine of rl) {
      lineIdx += 1;
      const line = rawLine.trim();
      if (!line) continue;
      if (totalChars > 20 * 1024 * 1024) {
        truncated = true;
        break;
      }
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const text = rowToText(parsed as Record<string, unknown>);
          if (text && text.trim()) {
            parts.push(text);
            usedRows += 1;
            totalChars += text.length;
          }
        }
      } catch {
        // not a JSON row - use the raw line as corpus text
        parts.push(line);
        usedRows += 1;
        totalChars += line.length;
      }
    }

    if (usedRows === 0) {
      throw new Error('No usable training rows found in that dataset.');
    }

    let content = parts.join('\n\n');
    if (truncated) {
      content += '\n\n[corpus truncated at 20 MB]';
    }

    return this.uploadCorpus({
      filename: `${path.basename(abs, path.extname(abs))}.txt`,
      content,
    });
  }

  public uploadCorpus(params: { filename: string; content: string }): ScratchCorpusInfo {
    const content = params.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('Training corpus .txt file is empty.');
    }
    const sizeBytes = Buffer.byteLength(content, 'utf8');
    if (sizeBytes > MAX_CORPUS_BYTES) {
      throw new Error('Training corpus exceeds the 25 MB upload limit.');
    }

    fs.mkdirSync(SCRATCH_CORPORA_DIR, { recursive: true });
    const baseName = sanitizeSlug(
      path.basename(params.filename || 'corpus.txt', '.txt'),
      'corpus'
    );
    const corpusId = `corp-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const safeFilename = `${baseName}.txt`;
    const filePath = resolveWithinDir(SCRATCH_CORPORA_DIR, `${corpusId}-${safeFilename}`);
    fs.writeFileSync(filePath, content, 'utf8');

    const lineCount = content.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
    const info: ScratchCorpusInfo = {
      corpusId,
      filename: safeFilename,
      path: filePath,
      sizeBytes,
      charCount: content.length,
      lineCount,
      previewText: content.slice(0, 600),
      uploadedAt: new Date().toISOString(),
    };

    this.corpora.set(corpusId, info);
    this.latestCorpus = info;
    this.emitStatus();
    return info;
  }

  private async detectLocalScratchPython(): Promise<{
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
        reason: 'No CUDA GPU detected via nvidia-smi; running Cloud Sandbox preview.',
      };
    }

    const candidates = [
      process.env.OMNIRUN_PYTHON_BIN?.trim(),
      'python3',
      'python',
    ].filter((c): c is string => Boolean(c));

    for (const bin of candidates) {
      try {
        await execFileAsync(bin, ['-c', 'import torch, transformers, tokenizers'], {
          // torch cold-import on Windows takes 5-10s - a tight timeout here
          // falsely falls back to the Cloud Sandbox simulation.
          timeout: 30_000,
        });
        return {
          available: true,
          pythonBin: bin,
          reason: `Local Scratch Trainer ready (${bin})`,
        };
      } catch {
        // try next interpreter
      }
    }

    return {
      available: false,
      pythonBin: null,
      reason:
        'Python packages (torch/transformers/tokenizers) not found; running Cloud Sandbox preview.',
    };
  }

  public async startTraining(
    rawParams: Partial<ScratchHyperparameters>
  ): Promise<ScratchStatusPayload> {
    if (this.status === 'running') {
      throw new Error('A scratch training job is already running. Stop it first.');
    }

    const corpus =
      (rawParams.corpusId ? this.corpora.get(rawParams.corpusId) : undefined) ??
      this.latestCorpus;

    if (!corpus || !fs.existsSync(corpus.path)) {
      throw new Error('Upload a .txt training corpus before starting scratch training.');
    }

    const preset: ScratchPresetId =
      rawParams.preset === 'nano' ||
      rawParams.preset === 'micro' ||
      rawParams.preset === 'small' ||
      rawParams.preset === 'custom'
        ? rawParams.preset
        : 'nano';

    const hiddenSize = Math.min(2048, Math.max(128, Math.round(Number(rawParams.hiddenSize ?? 256) || 256)));
    const numHiddenLayers = Math.min(
      24,
      Math.max(2, Math.round(Number(rawParams.numHiddenLayers ?? 6) || 6))
    );
    let numAttentionHeads = Math.min(
      32,
      Math.max(2, Math.round(Number(rawParams.numAttentionHeads ?? 4) || 4))
    );
    while (hiddenSize % numAttentionHeads !== 0 && numAttentionHeads > 1) {
      numAttentionHeads -= 1;
    }

    const vocabSize = Math.min(64000, Math.max(512, Math.round(Number(rawParams.vocabSize ?? 8192) || 8192)));
    const contextLength = Math.min(
      2048,
      Math.max(64, Math.round(Number(rawParams.contextLength ?? 256) || 256))
    );
    const steps = Math.min(20000, Math.max(50, Math.round(Number(rawParams.steps ?? 1000) || 1000)));
    const batchSize = Math.min(64, Math.max(1, Math.round(Number(rawParams.batchSize ?? 8) || 8)));
    const learningRate = Math.min(1e-2, Math.max(1e-5, Number(rawParams.learningRate ?? 5e-4) || 5e-4));

    const jobName = sanitizeSlug(
      String(rawParams.jobName ?? `tiny-llama-${preset}`),
      `tiny-llama-${Date.now()}`
    );

    const hyperparams: ScratchHyperparameters = {
      jobName,
      preset,
      corpusId: corpus.corpusId,
      hiddenSize,
      numHiddenLayers,
      numAttentionHeads,
      vocabSize,
      contextLength,
      steps,
      batchSize,
      learningRate,
    };

    const jobId = `sjob-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const jobDir = resolveWithinDir(SCRATCH_JOBS_DIR, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.mkdirSync(SCRATCH_MODELS_DIR, { recursive: true });

    const outputDir = resolveWithinDir(SCRATCH_MODELS_DIR, jobName);
    const jobJsonPath = resolveWithinDir(jobDir, 'scratch_job.json');

    const jobConfig = {
      job_name: jobName,
      preset,
      corpus_path: corpus.path,
      output_dir: outputDir,
      hidden_size: hiddenSize,
      num_hidden_layers: numHiddenLayers,
      num_attention_heads: numAttentionHeads,
      vocab_size: vocabSize,
      context_length: contextLength,
      steps,
      batch_size: batchSize,
      learning_rate: learningRate,
    };

    fs.writeFileSync(jobJsonPath, `${JSON.stringify(jobConfig, null, 2)}\n`, 'utf8');

    this.stopRequested = false;
    this.status = 'running';
    this.stage = 'Starting Scratch Trainer';
    this.currentJob = hyperparams;
    this.jobJsonPath = jobJsonPath;
    this.cliCommand = `python3 trainer/scratch_train.py --config "${jobJsonPath}"`;
    this.outputDir = outputDir;
    this.paramCount = estimateLlamaParamCount({ hiddenSize, numHiddenLayers, vocabSize });
    this.metrics = [];
    this.logs = [];
    this.error = null;
    this.startedAt = new Date().toISOString();
    this.finishedAt = null;

    const envCheck = await this.detectLocalScratchPython();
    if (envCheck.available && envCheck.pythonBin && fs.existsSync(SCRATCH_SCRIPT_PATH)) {
      this.mode = 'local-python';
      this.emitStatus();
      this.spawnPythonWorker(envCheck.pythonBin, jobJsonPath, jobName);
    } else {
      this.mode = 'cloud-sandbox-sim';
      this.emitStatus();
      this.appendLog('system', envCheck.reason);
      this.startSimulatedRun(hyperparams, corpus, outputDir);
    }

    return this.getStatusPayload();
  }

  private spawnPythonWorker(pythonBin: string, jobJsonPath: string, jobName: string): void {
    this.appendLog(
      'system',
      `Spawning ${pythonBin} trainer/scratch_train.py --config ${jobJsonPath}`
    );

    const child = spawn(pythonBin, [SCRATCH_SCRIPT_PATH, '--config', jobJsonPath], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
    });

    this.activeChild = child;
    let stdoutBuffer = '';

    const handleWorkerLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const msg = JSON.parse(trimmed) as ScratchWorkerJson;
          if (typeof msg.step === 'number' && typeof msg.loss === 'number') {
            const point: ScratchMetricPoint = {
              step: msg.step,
              totalSteps: Number(msg.total_steps ?? msg.step) || msg.step,
              loss: Number(msg.loss),
              perplexity: Number(msg.perplexity ?? Math.exp(Math.min(Number(msg.loss), 20))),
              tokPerSec: Number(msg.tok_per_sec ?? 0),
              ...(typeof msg.sample_text === 'string' ? { sampleText: msg.sample_text } : {}),
              timestamp: new Date().toISOString(),
            };
            this.stage = `Step ${point.step}/${point.totalSteps}`;
            this.pushMetric(point);
            this.emitStatus();
            return;
          }
          if (msg.event === 'status') {
            if (typeof msg.stage === 'string') this.stage = msg.stage;
            if (typeof msg.message === 'string') this.appendLog('system', msg.message);
            this.emitStatus();
            return;
          }
          if (msg.event === 'completed') {
            if (typeof msg.output_dir === 'string') this.outputDir = msg.output_dir;
            if (typeof msg.param_count === 'number') this.paramCount = msg.param_count;
            this.appendLog('system', `Scratch model saved to ${this.outputDir}`);
            return;
          }
          if (msg.event === 'error' && typeof msg.error === 'string') {
            this.error = msg.error;
            this.appendLog('stderr', msg.error);
            return;
          }
        } catch {
          // fall through
        }
      }
      this.appendLog('stdout', trimmed);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) handleWorkerLine(line);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) this.appendLog('stderr', line);
      }
    });

    child.once('error', (err) => {
      if (this.activeChild === child) this.activeChild = null;
      this.status = 'error';
      this.stage = 'Worker Error';
      this.error = err.message;
      this.finishedAt = new Date().toISOString();
      this.appendLog('stderr', `Failed to spawn scratch trainer: ${err.message}`);
      this.emitStatus();
    });

    child.once('exit', (code, signal) => {
      if (stdoutBuffer.trim()) {
        handleWorkerLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      if (this.activeChild === child) this.activeChild = null;
      this.finishedAt = new Date().toISOString();

      if (this.stopRequested) {
        this.status = 'stopped';
        this.stage = 'Stopped';
      } else if (code === 0) {
        this.status = 'completed';
        this.stage = 'Completed';
        // AUTO-ADD: convert the finished model to GGUF and register it in
        // omnirun.yaml so it appears in the Model Manager + chat instantly.
        void this.autoRegisterScratchModel(jobName);
      } else {
        this.status = 'error';
        this.stage = 'Failed';
        if (!this.error) {
          this.error = `Scratch trainer exited with code ${code ?? 'unknown'}${
            signal ? ` (${signal})` : ''
          }`;
        }
      }
      this.emitStatus();
    });
  }

  // Convert the finished HF model dir to GGUF with llama.cpp's
  // convert_hf_to_gguf.py and register it as a usable OmniRun model.
  private async autoRegisterScratchModel(jobName: string): Promise<void> {
    const outputDir = this.outputDir;
    if (!outputDir || !fs.existsSync(path.join(outputDir, 'config.json'))) {
      this.appendLog('stderr', 'Auto-register skipped: model output missing.');
      return;
    }

    this.stage = 'Exporting GGUF';
    this.appendLog('system', 'Converting the trained model to GGUF...');
    this.emitStatus();

    try {
      // find llama.cpp + use OmniRun's converter wrapper (falls back to the
      // standard ByteLevel pre-tokenizer for custom-trained BPE vocabs)
      let converter: string | null = null;
      let probeDir = llamaManager.llamaServerPath
        ? path.dirname(path.resolve(llamaManager.llamaServerPath))
        : null;
      for (let i = 0; probeDir && i < 6; i++) {
        if (fs.existsSync(path.join(probeDir, 'convert_hf_to_gguf.py'))) {
          converter = path.join(probeDir, 'convert_hf_to_gguf.py');
          break;
        }
        const parent = path.dirname(probeDir);
        if (parent === probeDir) break;
        probeDir = parent;
      }
      const pythonBin =
        process.env.OMNIRUN_PYTHON_BIN?.trim() || 'python';
      if (!converter) {
        throw new Error('convert_hf_to_gguf.py not found near llama-server.');
      }
      const wrapper = path.resolve(process.cwd(), 'trainer', 'convert_to_gguf.py');
      process.env.OMNIRUN_LLAMA_CPP_DIR = path.dirname(converter);

      fs.mkdirSync(path.join(OMNIRUN_DATA_DIR, 'models'), { recursive: true });
      const ggufPath = path.join(OMNIRUN_DATA_DIR, 'models', `${jobName}.gguf`);

      await new Promise<void>((resolve, reject) => {
        const conv = spawn(
          pythonBin,
          [
            wrapper,
            outputDir,
            '--outfile',
            ggufPath,
            '--outtype',
            'f16',
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] }
        );
        let errTail = '';
        conv.stdout?.on('data', (c: Buffer) => {
          const t = c.toString('utf8').trim();
          if (t) this.appendLog('stdout', t.slice(0, 400));
        });
        conv.stderr?.on('data', (c: Buffer) => {
          const t = c.toString('utf8').trim();
          if (t) {
            errTail = `${errTail}${t}`.slice(-600);
            this.appendLog('stderr', t.slice(0, 400));
          }
        });
        conv.once('error', (err) => reject(err));
        conv.once('exit', (convCode) => {
          if (convCode === 0) resolve();
          else reject(new Error(`GGUF conversion failed (code ${convCode}): ${errTail.slice(-300)}`));
        });
      });

      // register the model in omnirun.yaml (same local/ pattern the merge
      // studio uses) so it shows up in Model Manager, chat and Agent Build
      const config = getConfig();
      const modelId = jobName;
      const nextModels = [
        ...config.models.filter((m) => m.id !== modelId),
        {
          id: modelId,
          repo: `local/scratch-${jobName}`,
          file: `${jobName}.gguf`,
          n_gpu_layers: -1,
          ctx_size: 2048,
          system_prompt: `You are ${jobName}, a tiny language model trained from scratch locally by the user.`,
        },
      ];
      saveConfigObject({ ...config, models: nextModels });

      this.ggufPath = ggufPath;
      this.registeredModelId = modelId;
      this.stage = 'Completed';
      this.appendLog(
        'system',
        `Auto-added "${modelId}" as a GGUF model - it is now in the Model Manager and ready to Load/chat.`
      );
      this.emitStatus();
    } catch (err) {
      this.stage = 'Completed';
      this.appendLog(
        'stderr',
        `Auto-add failed (the trained model is still saved at ${outputDir}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      this.emitStatus();
    }
  }

  private buildProgressiveSample(progress: number, corpusPreview: string): string {
    const cleanCorpus = corpusPreview.replace(/\s+/g, ' ').trim();
    const words = cleanCorpus.split(' ').filter(Boolean);
    const slice = words.slice(0, 14).join(' ') || 'Once upon a time there was a small model';

    if (progress < 0.12) {
      return 'xkq z9# mpa ;; rt7 vvq -- n0! bbb qzx // t8m lp...';
    }
    if (progress < 0.3) {
      return `the th ${words[0] || 'model'} a to the an ${words[1] || 'in'} is th of..`;
    }
    if (progress < 0.55) {
      return `${words.slice(0, 4).join(' ')} and the ${words[4] || 'system'} to be of ${words[2] || 'data'} with`;
    }
    if (progress < 0.8) {
      return `${words.slice(0, 8).join(' ')} while learning structure from local tokens.`;
    }
    return `${slice} — coherent next-token continuation learned from scratch.`;
  }

  private startSimulatedRun(
    params: ScratchHyperparameters,
    corpus: ScratchCorpusInfo,
    outputDir: string
  ): void {
    const totalSteps = params.steps;
    const stepDelta = Math.max(25, Math.round(totalSteps / 20));
    let currentStep = 0;

    this.stage = 'Training BPE Tokenizer';
    this.appendLog(
      'system',
      `[Cloud Sandbox Preview] Trained BPE vocab (${params.vocabSize} tokens) on ${corpus.filename}`
    );
    this.appendLog(
      'system',
      `[Cloud Sandbox Preview] Initialized ${((this.paramCount ?? 15e6) / 1e6).toFixed(1)}M LlamaForCausalLM with random weights`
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

      const prevBucket = Math.floor(currentStep / 100);
      currentStep = Math.min(totalSteps, currentStep === 0 ? Math.min(50, stepDelta) : currentStep + stepDelta);
      const nextBucket = Math.floor(currentStep / 100);

      const progress = currentStep / totalSteps;
      const loss = Number(
        Math.max(1.35, 7.6 * Math.exp(-2.1 * progress) + 1.45 + Math.sin(currentStep * 0.17) * 0.08).toFixed(4)
      );
      const perplexity = Number(Math.exp(Math.min(loss, 20)).toFixed(2));
      const baseTokSec =
        params.preset === 'small' ? 7400 : params.preset === 'micro' ? 12800 : 18500;
      const tokPerSec = Math.round(baseTokSec + Math.cos(currentStep) * 420);

      const shouldIncludeSample =
        currentStep <= Math.min(50, stepDelta) ||
        nextBucket > prevBucket ||
        currentStep >= totalSteps;

      const sampleText = shouldIncludeSample
        ? this.buildProgressiveSample(progress, corpus.previewText)
        : undefined;

      const point: ScratchMetricPoint = {
        step: currentStep,
        totalSteps,
        loss,
        perplexity,
        tokPerSec,
        ...(sampleText ? { sampleText } : {}),
        timestamp: new Date().toISOString(),
      };

      this.stage = `Step ${currentStep}/${totalSteps}`;
      this.pushMetric(point);
      this.appendLog(
        'stdout',
        JSON.stringify({
          step: currentStep,
          total_steps: totalSteps,
          loss,
          perplexity,
          tok_per_sec: tokPerSec,
          ...(sampleText ? { sample_text: sampleText } : {}),
        })
      );

      if (currentStep >= totalSteps) {
        if (this.simTimer) {
          clearInterval(this.simTimer);
          this.simTimer = null;
        }
        this.status = 'completed';
        this.stage = 'Completed';
        this.finishedAt = new Date().toISOString();
        this.appendLog(
          'system',
          `[Cloud Sandbox Preview] Export scratch_job.json and run locally to save HF model to ${outputDir}.`
        );
      }

      this.emitStatus();
    }, 340);
  }

  public async stopTraining(): Promise<ScratchStatusPayload> {
    if (this.status !== 'running') {
      return this.getStatusPayload();
    }

    this.stopRequested = true;
    this.appendLog('system', 'Stopping scratch training job...');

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

export const scratchManager = new ScratchManager();
