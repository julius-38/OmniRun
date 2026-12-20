import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dump as yamlDump, load as yamlLoad } from 'js-yaml';
import type {
  MergeConfigInput,
  MergeStatusPayload,
  OmniRunModelConfig,
  TrainJobStatus,
  TrainLogEntry,
} from '../lib/types';
import { getConfig, saveConfigObject } from './config';
import { llamaManager } from './llamaManager';

const OMNIRUN_DATA_DIR = process.env.OMNIRUN_DATA_DIR?.trim()
  ? path.resolve(process.env.OMNIRUN_DATA_DIR.trim())
  : path.resolve(os.homedir(), '.omnirun');
const MERGES_DIR = path.join(OMNIRUN_DATA_DIR, 'merges');
const OMNIRUN_MODELS_DIR = path.join(OMNIRUN_DATA_DIR, 'models');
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

export function detectMergekitBinary(): string | null {
  const explicit = process.env.MERGEKIT_YAML_BIN?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (isExecutableFile(resolved)) {
      return resolved;
    }
  }

  const envPath = process.env.PATH || '';
  const pathDirs = envPath.split(path.delimiter).filter(Boolean);
  const binNames =
    process.platform === 'win32'
      ? ['mergekit-yaml.exe', 'mergekit-yaml']
      : ['mergekit-yaml'];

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

function findConvertScript(): string | null {
  const candidates: string[] = [];
  if (process.env.LLAMA_CONVERT_SCRIPT?.trim()) {
    candidates.push(path.resolve(process.env.LLAMA_CONVERT_SCRIPT.trim()));
  }
  if (llamaManager.llamaServerPath) {
    const dir = path.dirname(llamaManager.llamaServerPath);
    candidates.push(
      path.join(dir, 'convert_hf_to_gguf.py'),
      path.resolve(dir, '..', 'convert_hf_to_gguf.py'),
      path.resolve(dir, '..', '..', 'convert_hf_to_gguf.py')
    );
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, 'convert_hf_to_gguf.py'));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export function buildMergekitYaml(input: MergeConfigInput): string {
  const dtype = input.dtype === 'float16' ? 'float16' : 'bfloat16';
  const baseModel = input.baseModel.trim();
  const cleanModels = input.models
    .map((m) => ({
      model: m.model.trim(),
      weight: Number.isFinite(m.weight) ? Math.max(0, Math.min(2, m.weight)) : 0.5,
      density: Number.isFinite(m.density) ? Math.max(0.05, Math.min(1, m.density)) : 0.5,
    }))
    .filter((m) => m.model.length > 0);

  if (input.method === 'slerp') {
    const first = cleanModels[0]?.model || baseModel;
    const second = cleanModels[1]?.model || cleanModels[0]?.model || baseModel;
    const tVal = Number.isFinite(input.slerpT) ? Math.max(0, Math.min(1, input.slerpT)) : 0.5;
    const doc = {
      models: [{ model: first }, { model: second }],
      merge_method: 'slerp',
      base_model: baseModel || first,
      parameters: input.useLayerGradient
        ? {
            t: [
              { filter: 'self_attn', value: [0, 0.5, 0.3, 0.7, 1] },
              { filter: 'mlp', value: [1, 0.5, 0.7, 0.3, 0] },
              { value: Number(tVal.toFixed(2)) },
            ],
          }
        : {
            t: Number(tVal.toFixed(2)),
          },
      dtype,
    };
    return yamlDump(doc, { indent: 2, lineWidth: 100, noRefs: true });
  }

  if (input.method === 'ties') {
    const doc = {
      models: cleanModels.map((m) => ({
        model: m.model,
        parameters: {
          density: Number(m.density.toFixed(2)),
          weight: Number(m.weight.toFixed(2)),
        },
      })),
      merge_method: 'ties',
      base_model: baseModel,
      parameters: {
        normalize: true,
        int8_mask: true,
      },
      dtype,
    };
    return yamlDump(doc, { indent: 2, lineWidth: 100, noRefs: true });
  }

  const doc = {
    models: cleanModels.map((m) => ({
      model: m.model,
      parameters: {
        density: Number(m.density.toFixed(2)),
        weight: Number(m.weight.toFixed(2)),
      },
    })),
    merge_method: 'dare_ties',
    base_model: baseModel,
    parameters: {
      normalize: true,
    },
    dtype,
  };
  return yamlDump(doc, { indent: 2, lineWidth: 100, noRefs: true });
}

class MergeManager {
  private emitter = new EventEmitter();
  private status: TrainJobStatus = 'idle';
  private mode: 'local-mergekit' | 'cloud-sandbox-sim' = 'cloud-sandbox-sim';
  private stage = 'Idle';
  private mergekitBin: string | null = detectMergekitBinary();
  private jobName: string | null = null;
  private yamlPath: string | null = null;
  private outputDir: string | null = null;
  private ggufPath: string | null = null;
  private registeredModelId: string | null = null;
  private cliCommand: string | null = null;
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

  public getStatusPayload(): MergeStatusPayload {
    this.mergekitBin = detectMergekitBinary();
    return {
      status: this.status,
      mode: this.mode,
      stage: this.stage,
      mergekitAvailable: Boolean(this.mergekitBin),
      jobName: this.jobName,
      yamlPath: this.yamlPath,
      outputDir: this.outputDir,
      ggufPath: this.ggufPath,
      registeredModelId: this.registeredModelId,
      cliCommand: this.cliCommand,
      logs: [...this.logs],
      error: this.error,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    };
  }

  public subscribe(listener: (event: string, data: unknown) => void): () => void {
    const onLog = (data: TrainLogEntry) => listener('log', data);
    const onStatus = (data: MergeStatusPayload) => listener('status', data);

    this.emitter.on('log', onLog);
    this.emitter.on('status', onStatus);

    return () => {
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
      id: `mlog-${crypto.randomUUID().slice(0, 8)}`,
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

  public async startMerge(rawInput: Partial<MergeConfigInput>): Promise<MergeStatusPayload> {
    if (this.status === 'running') {
      throw new Error('A MergeKit job is already running. Stop it before starting a new one.');
    }

    const method =
      rawInput.method === 'slerp' || rawInput.method === 'ties' || rawInput.method === 'dare_ties'
        ? rawInput.method
        : 'slerp';
    const baseModel = String(rawInput.baseModel ?? '').trim();
    const models = Array.isArray(rawInput.models) ? rawInput.models : [];

    if (!baseModel && method !== 'slerp') {
      throw new Error('A base model repo ID or local path is required for TIES / DARE-TIES.');
    }
    if (models.filter((m) => typeof m?.model === 'string' && m.model.trim()).length < 2) {
      throw new Error('Specify at least two source models to merge.');
    }

    const jobName = sanitizeSlug(String(rawInput.jobName ?? ''), `merge-${method}-${Date.now()}`);
    const input: MergeConfigInput = {
      jobName,
      method,
      baseModel: baseModel || String(models[0]?.model ?? '').trim(),
      models: models.map((m) => ({
        model: String(m.model ?? '').trim(),
        weight: Number(m.weight ?? 0.5),
        density: Number(m.density ?? 0.5),
      })),
      slerpT: Number(rawInput.slerpT ?? 0.5),
      useLayerGradient: rawInput.useLayerGradient !== false,
      dtype: rawInput.dtype === 'float16' ? 'float16' : 'bfloat16',
      cuda: rawInput.cuda === true,
      convertToGguf: rawInput.convertToGguf === true,
      registerInConfig: rawInput.registerInConfig !== false,
      customYaml: typeof rawInput.customYaml === 'string' ? rawInput.customYaml : undefined,
    };

    let yamlText = input.customYaml?.trim()
      ? `${input.customYaml.trim()}\n`
      : buildMergekitYaml(input);

    let parsedYaml: unknown;
    try {
      parsedYaml = yamlLoad(yamlText);
    } catch (err) {
      throw new Error(
        `Invalid MergeKit YAML: ${err instanceof Error ? err.message : 'syntax error'}`
      );
    }
    if (!parsedYaml || typeof parsedYaml !== 'object' || Array.isArray(parsedYaml)) {
      throw new Error('MergeKit YAML must evaluate to a valid YAML mapping.');
    }
    yamlText = yamlDump(parsedYaml, { indent: 2, lineWidth: 100, noRefs: true });

    const jobDir = resolveWithinDir(MERGES_DIR, jobName);
    const outputDir = resolveWithinDir(jobDir, 'merged');
    const yamlPath = resolveWithinDir(jobDir, 'merge.yaml');
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(yamlPath, yamlText, 'utf8');

    const args = [
      yamlPath,
      outputDir,
      '--lazy-unpickle',
      '--copy-tokenizer',
      '--low-cpu-memory',
      ...(input.cuda ? ['--cuda'] : []),
    ];

    this.mergekitBin = detectMergekitBinary();
    this.stopRequested = false;
    this.status = 'running';
    this.stage = 'Starting MergeKit';
    this.jobName = jobName;
    this.yamlPath = yamlPath;
    this.outputDir = outputDir;
    this.ggufPath = null;
    this.registeredModelId = null;
    this.cliCommand = `mergekit-yaml "${yamlPath}" "${outputDir}" --lazy-unpickle --copy-tokenizer --low-cpu-memory${
      input.cuda ? ' --cuda' : ''
    }`;
    this.logs = [];
    this.error = null;
    this.startedAt = new Date().toISOString();
    this.finishedAt = null;

    if (this.mergekitBin) {
      this.mode = 'local-mergekit';
      this.emitStatus();
      this.spawnMergekit(this.mergekitBin, args, input, outputDir, jobName);
    } else {
      this.mode = 'cloud-sandbox-sim';
      this.emitStatus();
      this.startSimulatedMerge(input, yamlPath, outputDir, jobName);
    }

    return this.getStatusPayload();
  }

  private spawnMergekit(
    bin: string,
    args: string[],
    input: MergeConfigInput,
    outputDir: string,
    jobName: string
  ): void {
    this.appendLog('system', `Executing: ${bin} ${args.join(' ')}`);

    const child = spawn(bin, args, {
      cwd: path.dirname(args[0]),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    this.activeChild = child;

    const handleOutput = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        const clean = line.trimEnd();
        if (!clean) continue;
        this.appendLog(stream, clean);
        if (/executing graph|layer|tensor/i.test(clean)) {
          this.stage = clean.slice(0, 72);
          this.emitStatus();
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => handleOutput('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => handleOutput('stderr', chunk));

    child.once('error', (err) => {
      if (this.activeChild === child) this.activeChild = null;
      this.status = 'error';
      this.stage = 'MergeKit Error';
      this.error = err.message;
      this.finishedAt = new Date().toISOString();
      this.appendLog('stderr', `MergeKit process error: ${err.message}`);
      this.emitStatus();
    });

    child.once('exit', (code, signal) => {
      void (async () => {
        if (this.activeChild === child) this.activeChild = null;
        if (this.stopRequested) {
          this.status = 'stopped';
          this.stage = 'Stopped';
          this.finishedAt = new Date().toISOString();
          this.emitStatus();
          return;
        }
        if (code !== 0) {
          this.status = 'error';
          this.stage = 'Failed';
          this.error = `mergekit-yaml exited with code ${code ?? 'unknown'}${
            signal ? ` (${signal})` : ''
          }`;
          this.finishedAt = new Date().toISOString();
          this.emitStatus();
          return;
        }

        this.appendLog('system', `MergeKit finished successfully. Output: ${outputDir}`);
        if (input.convertToGguf) {
          await this.runPostMergeGguf(outputDir, jobName, input.registerInConfig);
        }
        this.status = 'completed';
        this.stage = 'Completed';
        this.finishedAt = new Date().toISOString();
        this.emitStatus();
      })();
    });
  }

  private async runPostMergeGguf(
    outputDir: string,
    jobName: string,
    registerInConfig: boolean
  ): Promise<void> {
    const convertScript = findConvertScript();
    if (!convertScript) {
      this.appendLog(
        'system',
        'convert_hf_to_gguf.py not found; skipped GGUF conversion (merged Hugging Face weights saved).'
      );
      return;
    }

    fs.mkdirSync(OMNIRUN_MODELS_DIR, { recursive: true });
    const ggufFilename = `${jobName}.q8_0.gguf`;
    const ggufTarget = resolveWithinDir(OMNIRUN_MODELS_DIR, ggufFilename);
    const pythonBin = process.env.OMNIRUN_PYTHON_BIN?.trim() || 'python3';

    this.stage = 'Converting to GGUF';
    this.emitStatus();
    this.appendLog('system', `Running ${path.basename(convertScript)} -> ${ggufTarget}`);

    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        pythonBin,
        [convertScript, outputDir, '--outfile', ggufTarget, '--outtype', 'q8_0'],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
        }
      );
      this.activeChild = child;
      child.stdout?.on('data', (c: Buffer) => {
        for (const l of c.toString('utf8').split('\n')) {
          if (l.trim()) this.appendLog('stdout', l);
        }
      });
      child.stderr?.on('data', (c: Buffer) => {
        for (const l of c.toString('utf8').split('\n')) {
          if (l.trim()) this.appendLog('stderr', l);
        }
      });
      child.once('error', reject);
      child.once('exit', (code) => {
        if (this.activeChild === child) this.activeChild = null;
        if (code === 0) resolve();
        else reject(new Error(`convert_hf_to_gguf.py exited with code ${code ?? 'unknown'}`));
      });
    });

    this.ggufPath = ggufTarget;
    if (registerInConfig && fs.existsSync(ggufTarget)) {
      const latestConfig = getConfig();
      let candidateId = `${jobName}-merged`.slice(0, 48);
      let suffix = 2;
      while (latestConfig.models.some((m) => m.id === candidateId)) {
        candidateId = `${jobName}-merged-${suffix}`.slice(0, 48);
        suffix += 1;
      }
      const entry: OmniRunModelConfig = {
        id: candidateId,
        repo: `local/mergekit-${jobName}`,
        file: ggufFilename,
        n_gpu_layers: -1,
        ctx_size: 4096,
      };
      saveConfigObject({
        ...latestConfig,
        models: [...latestConfig.models, entry],
      });
      this.registeredModelId = candidateId;
      this.appendLog('system', `Registered quantized merge as "${candidateId}" in omnirun.yaml`);
    }
  }

  private startSimulatedMerge(
    input: MergeConfigInput,
    yamlPath: string,
    outputDir: string,
    jobName: string
  ): void {
    const steps: Array<{ stage: string; line: string }> = [
      {
        stage: 'Validating YAML',
        line: `[Cloud Sandbox Preview] Saved merge.yaml -> ${yamlPath}`,
      },
      {
        stage: 'Planning Tensor Graph',
        line: `[mergekit] Planning ${input.method.toUpperCase()} graph across ${input.models.length} models (dtype=${input.dtype}, low_cpu_memory=True)`,
      },
      {
        stage: 'Merging Embeddings',
        line: '[mergekit] Merging model.embed_tokens.weight (lazy unpickle)',
      },
      ...[0, 4, 8, 12, 16, 20, 24, 28, 31].map((layerIdx) => ({
        stage: `Merging Layer ${layerIdx}/31`,
        line: `[mergekit] Executing ${input.method} on model.layers.${layerIdx}.{self_attn,mlp} (${input.cuda ? 'CUDA' : 'CPU 64GB-RAM profile'})`,
      })),
      {
        stage: 'Saving Shards & Tokenizer',
        line: `[mergekit] Copy tokenizer + save safetensors shards -> ${outputDir}`,
      },
      ...(input.convertToGguf
        ? [
            {
              stage: 'GGUF Preview',
              line: `[OmniRun] Sandbox preview: run locally with LLAMA_CONVERT_SCRIPT to write ~/.omnirun/models/${jobName}.q8_0.gguf`,
            },
          ]
        : []),
    ];

    let idx = 0;
    this.appendLog('system', 'mergekit-yaml not installed locally; running Cloud Sandbox layer simulation.');
    this.emitStatus();

    this.simTimer = setInterval(() => {
      if (this.stopRequested || this.status !== 'running') {
        if (this.simTimer) {
          clearInterval(this.simTimer);
          this.simTimer = null;
        }
        return;
      }

      const current = steps[idx];
      if (!current) {
        if (this.simTimer) {
          clearInterval(this.simTimer);
          this.simTimer = null;
        }
        this.status = 'completed';
        this.stage = 'Completed';
        this.finishedAt = new Date().toISOString();
        this.appendLog('system', `[Cloud Sandbox Preview] Merge plan ready. Run locally: ${this.cliCommand}`);
        this.emitStatus();
        return;
      }

      this.stage = current.stage;
      this.appendLog('stdout', current.line);
      idx += 1;
      this.emitStatus();
    }, 320);
  }

  public async stopMerge(): Promise<MergeStatusPayload> {
    if (this.status !== 'running') {
      return this.getStatusPayload();
    }
    this.stopRequested = true;
    this.appendLog('system', 'Stopping MergeKit process...');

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
      await this.stopMerge();
    }
  }
}

export const mergeManager = new MergeManager();
