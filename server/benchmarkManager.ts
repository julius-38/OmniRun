import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type {
  BenchmarkConfigInput,
  BenchmarkExecutionMode,
  BenchmarkHistoryEntry,
  BenchmarkIterationResult,
  BenchmarkJobStatus,
  BenchmarkLiveSample,
  BenchmarkPromptPresetId,
  BenchmarkStatusPayload,
  BenchmarkSummary,
} from '../lib/types';
import { getConfig } from './config';
import { llamaManager } from './llamaManager';
import { getDiscoveredOllamaModels } from './ollamaScanner';
import { getHardwareProfile } from './telemetry';

const BENCHMARK_BASE_DIR = path.resolve(os.homedir(), '.omnirun', 'benchmarks');
const BENCHMARK_HISTORY_FILE = path.resolve(BENCHMARK_BASE_DIR, 'history.json');
const MAX_HISTORY_ENTRIES = 50;
const MAX_SAMPLES = 600;

export const BENCHMARK_PROMPTS: Record<
  Exclude<BenchmarkPromptPresetId, 'custom'>,
  { label: string; description: string; approxPromptTokens: number; prompt: string }
> = {
  'short-qa': {
    label: 'Short Q&A',
    description: 'Low-overhead prompt to isolate pure token generation throughput.',
    approxPromptTokens: 28,
    prompt:
      'Explain how KV caching accelerates autoregressive transformer decoding in three concise paragraphs.',
  },
  'code-gen': {
    label: 'Code Generation',
    description: 'Structured code synthesis testing sustained decode speed and syntax tokens.',
    approxPromptTokens: 56,
    prompt:
      'Write a production-grade TypeScript implementation of a lock-free ring buffer with fixed capacity, enqueue, dequeue, peek, and iterator support. Include brief inline comments explaining index wrapping.',
  },
  reasoning: {
    label: 'Multi-Step Reasoning',
    description: 'Analytical step-by-step problem solving with medium prompt length.',
    approxPromptTokens: 96,
    prompt:
      'A local inference server runs a 7B parameter GGUF model quantized to Q4_K_M on a GPU with 504 GB/s memory bandwidth. Walk through the roofline calculation for theoretical maximum decode tokens per second assuming ~4.4 GB of active weights per forward pass, then explain why prompt prefill is compute-bound while decode is memory-bandwidth-bound.',
  },
  'long-context': {
    label: 'Long-Context Prefill',
    description: 'Stress-tests prompt evaluation (pp tok/s) and cold TTFT with ~1,000+ input tokens.',
    approxPromptTokens: 1150,
    prompt: [
      'You are benchmarking prompt prefill latency and attention scaling over a technical specification.',
      'Read the following telemetry archive carefully, then produce a concise 5-bullet architectural summary comparing throughput, quantization trade-offs, and memory bandwidth bottlenecks:',
      '',
      ...Array.from({ length: 18 }, (_, i) => {
        const idx = i + 1;
        return `Log Segment ${idx.toString().padStart(2, '0')}: Node cluster-${idx} executed llama.cpp GGUF inference with flash-attention enabled, batch size 512, context window 8192, and Q4_K_M / Q8_0 tensor shards mapped via mmap. Observed prompt evaluation scaled linearly with matrix-multiply throughput while single-stream token generation stayed bounded by VRAM memory bandwidth and PCIe offload overhead across transformer blocks.`;
      }),
    ].join('\n'),
  },
};

const SIMULATED_STREAM_TEXT =
  'KV caching stores the projected Key and Value tensors computed for all prior tokens at every transformer layer so autoregressive decoding avoids recomputing the full prefix on each step. ' +
  'During the initial prefill phase, the prompt is processed in parallel as a dense matrix-matrix multiplication, making time-to-first-token primarily compute-bound on GPU tensor cores or CPU AVX pipelines. ' +
  'Once generation begins, each new token requires reading the model weights and accumulated KV cache from memory, shifting the bottleneck directly to memory bandwidth. ' +
  'Quantizing weights to Q4_K_M shrinks the per-step memory footprint by nearly 4x relative to FP16, multiplying decode tokens per second while keeping perplexity degradation minimal. ' +
  'Combining FlashAttention with contiguous KV block allocation further lowers inter-token latency jitter across long context windows and multi-turn sessions.';

type SseListener = (event: string, data: unknown) => void;

function assertInsideBenchmarkDir(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  if (resolved !== BENCHMARK_BASE_DIR && !resolved.startsWith(BENCHMARK_BASE_DIR + path.sep)) {
    throw new Error('Resolved benchmark path escapes ~/.omnirun/benchmarks.');
  }
  return resolved;
}

function ensureBenchmarkDir(): void {
  fs.mkdirSync(BENCHMARK_BASE_DIR, { recursive: true });
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function computeSummary(runs: BenchmarkIterationResult[]): BenchmarkSummary | null {
  if (runs.length === 0) return null;
  const ttfts = runs.map((r) => r.ttftMs);
  const genRates = runs.map((r) => r.genTokPerSec);
  const ppRates = runs.map((r) => r.promptTokPerSec).filter((v) => v > 0);
  const itls = runs.map((r) => r.meanItlMs);
  const p95Itls = runs.map((r) => r.p95ItlMs);
  const avg = (arr: number[]) =>
    arr.length === 0 ? 0 : arr.reduce((sum, v) => sum + v, 0) / arr.length;

  return {
    avgTtftMs: round1(avg(ttfts)),
    minTtftMs: round1(Math.min(...ttfts)),
    maxTtftMs: round1(Math.max(...ttfts)),
    avgGenTokPerSec: round2(avg(genRates)),
    peakGenTokPerSec: round2(Math.max(...genRates)),
    avgPromptTokPerSec: round1(avg(ppRates)),
    meanItlMs: round2(avg(itls)),
    p95ItlMs: round2(Math.max(...p95Itls)),
    totalCompletionTokens: runs.reduce((s, r) => s + r.completionTokens, 0),
    totalPromptTokens: runs.reduce((s, r) => s + r.promptTokens, 0),
  };
}

function parseBool(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v;
  return fallback;
}

function clampNumber(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function estimateSimulatedSpeed(modelId: string): {
  baseTtftMs: number;
  baseTokPerSec: number;
  basePromptTokPerSec: number;
} {
  const lower = modelId.toLowerCase();
  if (/(32b|34b|70b|72b)/.test(lower)) {
    return { baseTtftMs: 420, baseTokPerSec: 18.5, basePromptTokPerSec: 210 };
  }
  if (/(12b|13b|14b)/.test(lower)) {
    return { baseTtftMs: 245, baseTokPerSec: 36.2, basePromptTokPerSec: 460 };
  }
  if (/(7b|8b|9b)/.test(lower)) {
    return { baseTtftMs: 148, baseTokPerSec: 58.4, basePromptTokPerSec: 790 };
  }
  return { baseTtftMs: 74, baseTokPerSec: 94.5, basePromptTokPerSec: 1380 };
}

class BenchmarkManager {
  private status: BenchmarkJobStatus = 'idle';
  private mode: BenchmarkExecutionMode =
    llamaManager.runtimeMode === 'local' ? 'local-llama' : 'cloud-sandbox-sim';
  private stage = 'Idle';
  private currentConfig: BenchmarkConfigInput | null = null;
  private currentIteration = 0;
  private totalIterations = 0;
  private liveTtftMs: number | null = null;
  private liveGenTokPerSec = 0;
  private livePeakTokPerSec = 0;
  private livePromptTokPerSec: number | null = null;
  private liveTokensGenerated = 0;
  private liveElapsedMs = 0;
  private liveOutputText = '';
  private samples: BenchmarkLiveSample[] = [];
  private completedRuns: BenchmarkIterationResult[] = [];
  private summary: BenchmarkSummary | null = null;
  private history: BenchmarkHistoryEntry[] = [];
  private error: string | null = null;
  private startedAt: string | null = null;
  private finishedAt: string | null = null;

  private listeners = new Set<SseListener>();
  private activeAbortController: AbortController | null = null;
  private stopRequested = false;
  private sampleSeq = 0;

  constructor() {
    this.loadHistoryFromDisk();
  }

  private loadHistoryFromDisk(): void {
    try {
      const safePath = assertInsideBenchmarkDir(BENCHMARK_HISTORY_FILE);
      if (!fs.existsSync(safePath)) return;
      const raw = fs.readFileSync(safePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        this.history = (parsed as BenchmarkHistoryEntry[]).slice(0, MAX_HISTORY_ENTRIES);
      }
    } catch {
      this.history = [];
    }
  }

  private saveHistoryToDisk(): void {
    try {
      ensureBenchmarkDir();
      const safePath = assertInsideBenchmarkDir(BENCHMARK_HISTORY_FILE);
      fs.writeFileSync(safePath, JSON.stringify(this.history.slice(0, MAX_HISTORY_ENTRIES), null, 2), 'utf8');
    } catch {
      // ignore disk write issues
    }
  }

  public subscribe(listener: SseListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: string, data: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener(event, data);
      } catch {
        // ignore broken subscriber
      }
    }
  }

  public getStatusPayload(): BenchmarkStatusPayload {
    const detectedMode: BenchmarkExecutionMode =
      this.status === 'idle'
        ? llamaManager.runtimeMode === 'local'
          ? 'local-llama'
          : 'cloud-sandbox-sim'
        : this.mode;
    return {
      status: this.status,
      mode: detectedMode,
      stage: this.stage,
      currentConfig: this.currentConfig ? { ...this.currentConfig } : null,
      currentIteration: this.currentIteration,
      totalIterations: this.totalIterations,
      liveTtftMs: this.liveTtftMs,
      liveGenTokPerSec: this.liveGenTokPerSec,
      livePeakTokPerSec: this.livePeakTokPerSec,
      livePromptTokPerSec: this.livePromptTokPerSec,
      liveTokensGenerated: this.liveTokensGenerated,
      liveElapsedMs: this.liveElapsedMs,
      liveOutputText: this.liveOutputText,
      samples: [...this.samples],
      completedRuns: [...this.completedRuns],
      summary: this.summary ? { ...this.summary } : null,
      history: [...this.history],
      error: this.error,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    };
  }

  public clearHistory(entryId?: string): BenchmarkStatusPayload {
    if (entryId) {
      this.history = this.history.filter((h) => h.id !== entryId);
    } else {
      this.history = [];
    }
    this.saveHistoryToDisk();
    const payload = this.getStatusPayload();
    this.emit('status', payload);
    return payload;
  }

  private validateAndNormalizeInput(raw: Record<string, unknown>): {
    config: BenchmarkConfigInput;
    promptText: string;
    modelLabel: string;
  } {
    const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
    if (!modelId || modelId.length > 160) {
      throw new Error('Select a valid local llama.cpp or Ollama model to benchmark.');
    }

    const appConfig = getConfig();
    const configured = appConfig.models.find((m) => m.id === modelId);
    const ollama = getDiscoveredOllamaModels().find((m) => m.id === modelId);

    if (!configured && !ollama) {
      throw new Error(`Model "${modelId}" is not registered in omnirun.yaml or Ollama storage.`);
    }
    if (configured?.embeddings) {
      throw new Error(`Model "${modelId}" is an embedding model and cannot run text generation benchmarks.`);
    }

    const validPresets: BenchmarkPromptPresetId[] = [
      'short-qa',
      'code-gen',
      'reasoning',
      'long-context',
      'custom',
    ];
    const promptPreset: BenchmarkPromptPresetId =
      typeof raw.promptPreset === 'string' &&
      validPresets.includes(raw.promptPreset as BenchmarkPromptPresetId)
        ? (raw.promptPreset as BenchmarkPromptPresetId)
        : 'short-qa';

    let promptText = '';
    let customPrompt: string | undefined;
    if (promptPreset === 'custom') {
      const cleaned = typeof raw.customPrompt === 'string' ? raw.customPrompt.trim() : '';
      if (!cleaned) {
        throw new Error('Enter a custom prompt or pick a built-in benchmark preset.');
      }
      if (cleaned.length > 16_000) {
        throw new Error('Custom prompt exceeds the 16,000-character limit.');
      }
      promptText = cleaned;
      customPrompt = cleaned;
    } else {
      promptText = BENCHMARK_PROMPTS[promptPreset].prompt;
    }

    const config: BenchmarkConfigInput = {
      modelId,
      promptPreset,
      ...(customPrompt ? { customPrompt } : {}),
      maxTokens: Math.round(clampNumber(raw.maxTokens, 16, 2048, 128)),
      iterations: Math.round(clampNumber(raw.iterations, 1, 10, 3)),
      warmupRuns: Math.round(clampNumber(raw.warmupRuns, 0, 3, 1)),
      temperature: round2(clampNumber(raw.temperature, 0, 2, 0.2)),
      cachePrompt: parseBool(raw.cachePrompt, false),
    };

    const modelLabel = configured
      ? `${configured.id} (${configured.file})`
      : ollama
        ? ollama.id
        : modelId;

    return { config, promptText, modelLabel };
  }

  public async startBenchmark(raw: Record<string, unknown>): Promise<BenchmarkStatusPayload> {
    if (this.status === 'loading' || this.status === 'warmup' || this.status === 'running') {
      throw new Error('A benchmark run is already in progress. Stop it before starting a new one.');
    }

    const { config, promptText, modelLabel } = this.validateAndNormalizeInput(raw);
    const executionMode: BenchmarkExecutionMode =
      llamaManager.runtimeMode === 'local' ? 'local-llama' : 'cloud-sandbox-sim';

    this.mode = executionMode;
    this.currentConfig = config;
    this.status = executionMode === 'local-llama' ? 'loading' : 'running';
    this.stage =
      executionMode === 'local-llama'
        ? `Loading ${config.modelId} into llama-server...`
        : `Initializing sandbox benchmark simulation for ${config.modelId}...`;
    this.currentIteration = 0;
    this.totalIterations = config.iterations;
    this.liveTtftMs = null;
    this.liveGenTokPerSec = 0;
    this.livePeakTokPerSec = 0;
    this.livePromptTokPerSec = null;
    this.liveTokensGenerated = 0;
    this.liveElapsedMs = 0;
    this.liveOutputText = '';
    this.samples = [];
    this.completedRuns = [];
    this.summary = null;
    this.error = null;
    this.startedAt = new Date().toISOString();
    this.finishedAt = null;
    this.stopRequested = false;
    this.sampleSeq = 0;
    this.activeAbortController = new AbortController();

    const initialPayload = this.getStatusPayload();
    this.emit('status', initialPayload);

    void this.runBenchmarkLoop(config, promptText, modelLabel, executionMode);
    return initialPayload;
  }

  public async stopBenchmark(): Promise<BenchmarkStatusPayload> {
    this.stopRequested = true;
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort();
      } catch {
        // ignore
      }
      this.activeAbortController = null;
    }

    if (this.status === 'loading' || this.status === 'warmup' || this.status === 'running') {
      this.status = 'stopped';
      this.stage = 'Benchmark stopped by user';
      this.finishedAt = new Date().toISOString();
      this.summary = computeSummary(this.completedRuns);
      const payload = this.getStatusPayload();
      this.emit('status', payload);
      return payload;
    }

    return this.getStatusPayload();
  }

  public async shutdown(): Promise<void> {
    await this.stopBenchmark();
  }

  private async runBenchmarkLoop(
    config: BenchmarkConfigInput,
    promptText: string,
    modelLabel: string,
    executionMode: BenchmarkExecutionMode
  ): Promise<void> {
    try {
      let port: number | null = null;
      if (executionMode === 'local-llama') {
        const proc = await llamaManager.ensureModelReadyForInference(config.modelId);
        if (this.stopRequested) return;
        port = proc.port;
      }

      // Optional warmup passes (not recorded into measured stats)
      for (let w = 1; w <= config.warmupRuns; w++) {
        if (this.stopRequested) return;
        this.status = 'warmup';
        this.stage = `Warmup pass ${w} / ${config.warmupRuns} (priming weights & allocator)...`;
        this.emit('status', this.getStatusPayload());
        const warmupMax = Math.min(24, config.maxTokens);
        if (executionMode === 'local-llama' && port !== null) {
          await this.runSingleLocalPass({
            port,
            modelId: config.modelId,
            promptText,
            maxTokens: warmupMax,
            temperature: config.temperature,
            cachePrompt: config.cachePrompt,
            iteration: 0,
            recordLive: false,
          });
        } else {
          await this.runSingleSimulatedPass({
            config: { ...config, maxTokens: warmupMax },
            promptText,
            iteration: 0,
            recordLive: false,
          });
        }
      }

      // Measured iterations
      for (let iter = 1; iter <= config.iterations; iter++) {
        if (this.stopRequested) return;
        this.status = 'running';
        this.currentIteration = iter;
        this.liveTtftMs = null;
        this.liveGenTokPerSec = 0;
        this.livePromptTokPerSec = null;
        this.liveTokensGenerated = 0;
        this.liveElapsedMs = 0;
        this.liveOutputText = '';
        this.stage = `Running iteration ${iter} / ${config.iterations} (${config.maxTokens} max tokens)...`;
        this.emit('status', this.getStatusPayload());

        const result =
          executionMode === 'local-llama' && port !== null
            ? await this.runSingleLocalPass({
                port,
                modelId: config.modelId,
                promptText,
                maxTokens: config.maxTokens,
                temperature: config.temperature,
                cachePrompt: config.cachePrompt,
                iteration: iter,
                recordLive: true,
              })
            : await this.runSingleSimulatedPass({
                config,
                promptText,
                iteration: iter,
                recordLive: true,
              });

        if (this.stopRequested) return;

        this.completedRuns.push(result);
        this.summary = computeSummary(this.completedRuns);
        this.emit('iteration', result);
        this.emit('status', this.getStatusPayload());
      }

      if (this.stopRequested) return;

      this.summary = computeSummary(this.completedRuns);
      this.status = 'completed';
      this.stage = `Completed ${this.completedRuns.length} iteration${this.completedRuns.length === 1 ? '' : 's'}`;
      this.finishedAt = new Date().toISOString();

      if (this.summary) {
        const hwProfile = await getHardwareProfile();
        const hwLabel = hwProfile.gpuAvailable
          ? `${hwProfile.gpuName} (${hwProfile.vramGB} GB VRAM)`
          : `CPU / ${hwProfile.ramGB} GB RAM`;

        const entry: BenchmarkHistoryEntry = {
          id: `bench-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
          timestamp: this.finishedAt,
          modelId: config.modelId,
          modelLabel,
          mode: executionMode,
          promptPreset: config.promptPreset,
          maxTokens: config.maxTokens,
          iterations: config.iterations,
          warmupRuns: config.warmupRuns,
          cachePrompt: config.cachePrompt,
          hardwareLabel: hwLabel,
          summary: this.summary,
          runs: [...this.completedRuns],
        };
        this.history = [entry, ...this.history].slice(0, MAX_HISTORY_ENTRIES);
        this.saveHistoryToDisk();
      }

      this.emit('status', this.getStatusPayload());
    } catch (err) {
      if (this.stopRequested) return;
      this.status = 'error';
      this.error = err instanceof Error ? err.message : 'Benchmark execution failed.';
      this.stage = 'Benchmark failed';
      this.finishedAt = new Date().toISOString();
      this.emit('status', this.getStatusPayload());
    } finally {
      this.activeAbortController = null;
    }
  }

  private async runSingleLocalPass(params: {
    port: number;
    modelId: string;
    promptText: string;
    maxTokens: number;
    temperature: number;
    cachePrompt: boolean;
    iteration: number;
    recordLive: boolean;
  }): Promise<BenchmarkIterationResult> {
    const signal = this.activeAbortController?.signal;
    const tStart = performance.now();

    // Add a tiny non-repeating nonce prefix when cachePrompt is false to guarantee cold prefill measurement
    const content = params.cachePrompt
      ? params.promptText
      : `[bench-run-${params.iteration}-${Date.now() % 100000}]\n${params.promptText}`;

    const upstream = await fetch(`http://127.0.0.1:${params.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        model: params.modelId,
        messages: [{ role: 'user', content }],
        max_tokens: params.maxTokens,
        temperature: params.temperature,
        stream: true,
        stream_options: { include_usage: true },
        cache_prompt: params.cachePrompt,
      }),
    });

    if (!upstream.ok || !upstream.body) {
      const errText = await upstream.text().catch(() => '');
      throw new Error(
        `llama-server returned HTTP ${upstream.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`
      );
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let firstTokenAt: number | null = null;
    let lastTokenAt: number | null = null;
    let tokenCount = 0;
    let outputText = '';
    const itlList: number[] = [];
    const recentChunkTimes: number[] = [];
    let lastSampleEmitAt = 0;

    // Native llama.cpp timings / usage fields if present on final SSE payload
    let nativePromptTokens = 0;
    let nativeCompletionTokens = 0;
    let nativePromptMs = 0;
    let nativePromptPerSec = 0;
    let nativePredictedMs = 0;
    let nativePredictedPerSec = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') continue;

        let parsed: {
          choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
          timings?: {
            prompt_n?: number;
            prompt_ms?: number;
            prompt_per_second?: number;
            predicted_n?: number;
            predicted_ms?: number;
            predicted_per_second?: number;
          };
        };
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }

        if (parsed.usage) {
          if (typeof parsed.usage.prompt_tokens === 'number') {
            nativePromptTokens = parsed.usage.prompt_tokens;
          }
          if (typeof parsed.usage.completion_tokens === 'number') {
            nativeCompletionTokens = parsed.usage.completion_tokens;
          }
        }
        if (parsed.timings) {
          if (typeof parsed.timings.prompt_n === 'number') nativePromptTokens = parsed.timings.prompt_n;
          if (typeof parsed.timings.predicted_n === 'number') {
            nativeCompletionTokens = parsed.timings.predicted_n;
          }
          if (typeof parsed.timings.prompt_ms === 'number') nativePromptMs = parsed.timings.prompt_ms;
          if (typeof parsed.timings.prompt_per_second === 'number') {
            nativePromptPerSec = parsed.timings.prompt_per_second;
          }
          if (typeof parsed.timings.predicted_ms === 'number') {
            nativePredictedMs = parsed.timings.predicted_ms;
          }
          if (typeof parsed.timings.predicted_per_second === 'number') {
            nativePredictedPerSec = parsed.timings.predicted_per_second;
          }
        }

        const delta =
          parsed.choices?.[0]?.delta?.content ??
          parsed.choices?.[0]?.delta?.reasoning_content ??
          '';
        if (!delta) continue;

        const now = performance.now();
        tokenCount += 1;
        outputText += delta;

        if (firstTokenAt === null) {
          firstTokenAt = now;
          lastTokenAt = now;
          recentChunkTimes.push(now);
          const ttft = round1(firstTokenAt - tStart);
          if (params.recordLive) {
            this.liveTtftMs = ttft;
            this.liveTokensGenerated = tokenCount;
            this.liveElapsedMs = round1(now - tStart);
            this.liveOutputText = outputText.slice(-1600);
            const approxPromptToks = Math.max(8, Math.ceil(params.promptText.length / 4));
            this.livePromptTokPerSec = ttft > 0 ? round1((approxPromptToks / ttft) * 1000) : null;
            this.emit('ttft', {
              iteration: params.iteration,
              ttftMs: ttft,
              promptTokPerSec: this.livePromptTokPerSec,
            });
          }
        } else {
          const itl = now - (lastTokenAt ?? now);
          lastTokenAt = now;
          itlList.push(itl);
          recentChunkTimes.push(now);
          if (recentChunkTimes.length > 10) recentChunkTimes.shift();

          if (params.recordLive && (now - lastSampleEmitAt >= 40 || tokenCount <= 4)) {
            lastSampleEmitAt = now;
            const windowSpanMs =
              recentChunkTimes.length >= 2
                ? Math.max(1, recentChunkTimes[recentChunkTimes.length - 1] - recentChunkTimes[0])
                : Math.max(1, itl);
            const instantTps = round2(((recentChunkTimes.length - 1) / windowSpanMs) * 1000);
            const genElapsedMs = Math.max(1, now - firstTokenAt);
            const cumulativeTps = round2(((tokenCount - 1) / genElapsedMs) * 1000);

            this.liveGenTokPerSec = cumulativeTps;
            if (instantTps > this.livePeakTokPerSec) this.livePeakTokPerSec = instantTps;
            if (cumulativeTps > this.livePeakTokPerSec) this.livePeakTokPerSec = cumulativeTps;
            this.liveTokensGenerated = tokenCount;
            this.liveElapsedMs = round1(now - tStart);
            this.liveOutputText = outputText.slice(-1600);

            const sample: BenchmarkLiveSample = {
              seq: ++this.sampleSeq,
              iteration: params.iteration,
              tokenIndex: tokenCount,
              elapsedMs: this.liveElapsedMs,
              itlMs: round2(itl),
              instantTokPerSec: instantTps,
              cumulativeTokPerSec: cumulativeTps,
              timestamp: new Date().toISOString(),
            };
            this.samples.push(sample);
            if (this.samples.length > MAX_SAMPLES) {
              this.samples.splice(0, this.samples.length - MAX_SAMPLES);
            }
            this.emit('sample', {
              sample,
              liveTokensGenerated: this.liveTokensGenerated,
              liveGenTokPerSec: this.liveGenTokPerSec,
              livePeakTokPerSec: this.livePeakTokPerSec,
              liveElapsedMs: this.liveElapsedMs,
              delta,
            });
          }
        }
      }
    }

    const tEnd = performance.now();
    const totalMs = Math.max(1, tEnd - tStart);
    const measuredTtftMs =
      nativePromptMs > 0
        ? nativePromptMs
        : firstTokenAt !== null
          ? firstTokenAt - tStart
          : totalMs;
    const completionTokens = Math.max(nativeCompletionTokens, tokenCount);
    const promptTokens =
      nativePromptTokens > 0
        ? nativePromptTokens
        : Math.max(8, Math.ceil(params.promptText.length / 4));
    const genMs =
      nativePredictedMs > 0
        ? nativePredictedMs
        : firstTokenAt !== null
          ? Math.max(1, tEnd - firstTokenAt)
          : totalMs;
    const genTokPerSec =
      nativePredictedPerSec > 0
        ? nativePredictedPerSec
        : completionTokens > 1
          ? ((completionTokens - 1) / genMs) * 1000
          : (completionTokens / totalMs) * 1000;
    const promptTokPerSec =
      nativePromptPerSec > 0
        ? nativePromptPerSec
        : measuredTtftMs > 0
          ? (promptTokens / measuredTtftMs) * 1000
          : 0;
    const meanItlMs =
      itlList.length > 0
        ? itlList.reduce((s, v) => s + v, 0) / itlList.length
        : completionTokens > 0
          ? genMs / completionTokens
          : 0;
    const p95ItlMs = itlList.length > 0 ? percentile(itlList, 95) : meanItlMs;

    if (params.recordLive) {
      this.liveTtftMs = round1(measuredTtftMs);
      this.liveGenTokPerSec = round2(genTokPerSec);
      this.livePromptTokPerSec = round1(promptTokPerSec);
      this.liveTokensGenerated = completionTokens;
      this.liveElapsedMs = round1(totalMs);
      this.liveOutputText = outputText.slice(-1600);
    }

    return {
      iteration: params.iteration,
      ttftMs: round1(measuredTtftMs),
      totalMs: round1(totalMs),
      genMs: round1(genMs),
      promptTokens,
      completionTokens,
      promptTokPerSec: round1(promptTokPerSec),
      genTokPerSec: round2(genTokPerSec),
      meanItlMs: round2(meanItlMs),
      p95ItlMs: round2(p95ItlMs),
      outputPreview: outputText.slice(0, 260),
    };
  }

  private async runSingleSimulatedPass(params: {
    config: BenchmarkConfigInput;
    promptText: string;
    iteration: number;
    recordLive: boolean;
  }): Promise<BenchmarkIterationResult> {
    const profile = estimateSimulatedSpeed(params.config.modelId);
    const promptTokens = Math.max(12, Math.ceil(params.promptText.length / 4));
    const scalePromptFactor = Math.max(1, promptTokens / 64);
    const cacheFactor = params.config.cachePrompt && params.iteration > 1 ? 0.32 : 1.0;

    // Realistic TTFT based on prompt length & cache setting (kept brisk in sandbox so UI tests run smoothly)
    const realSimTtftMs = Math.min(
      950,
      Math.max(
        45,
        profile.baseTtftMs * (0.75 + 0.25 * Math.sqrt(scalePromptFactor)) * cacheFactor *
          (0.92 + Math.random() * 0.16)
      )
    );

    const sleepAbortable = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (this.stopRequested) {
          reject(new Error('Aborted'));
          return;
        }
        const timer = setTimeout(resolve, ms);
        this.activeAbortController?.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('Aborted'));
          },
          { once: true }
        );
      });

    const tStart = performance.now();
    await sleepAbortable(Math.min(480, realSimTtftMs));
    const firstTokenAt = performance.now();
    const measuredTtft = round1(firstTokenAt - tStart);

    const words = SIMULATED_STREAM_TEXT.split(/\s+/);
    const targetTokens = params.config.maxTokens;
    const itlList: number[] = [];
    let outputText = '';
    const promptTokPerSec = round1((promptTokens / Math.max(1, measuredTtft)) * 1000);

    if (params.recordLive) {
      this.liveTtftMs = measuredTtft;
      this.livePromptTokPerSec = promptTokPerSec;
      this.emit('ttft', {
        iteration: params.iteration,
        ttftMs: measuredTtft,
        promptTokPerSec,
      });
    }

    // Pace sandbox token emission (~14–26ms per tick) while reporting accurate simulated tok/s
    const targetItlMs = Math.max(8, Math.min(35, 1000 / profile.baseTokPerSec));
    const emitEvery = targetTokens > 160 ? Math.ceil(targetTokens / 110) : 1;
    let simGenMs = 0;

    for (let i = 1; i <= targetTokens; i++) {
      if (this.stopRequested) break;
      const jitter = 0.86 + Math.random() * 0.28;
      const stepItl = targetItlMs * jitter;
      simGenMs += stepItl;
      itlList.push(stepItl);

      const word = words[(i - 1) % words.length];
      const delta = (i === 1 ? '' : ' ') + word;
      outputText += delta;

      if (i % emitEvery === 0 || i === targetTokens) {
        await sleepAbortable(Math.min(35, Math.max(10, stepItl * emitEvery * 0.65)));
        if (params.recordLive) {
          const instantTps = round2(1000 / stepItl);
          const cumulativeTps = round2((i / Math.max(1, simGenMs)) * 1000);
          this.liveGenTokPerSec = cumulativeTps;
          if (instantTps > this.livePeakTokPerSec) this.livePeakTokPerSec = instantTps;
          if (cumulativeTps > this.livePeakTokPerSec) this.livePeakTokPerSec = cumulativeTps;
          this.liveTokensGenerated = i;
          this.liveElapsedMs = round1(measuredTtft + simGenMs);
          this.liveOutputText = outputText.slice(-1600);

          const sample: BenchmarkLiveSample = {
            seq: ++this.sampleSeq,
            iteration: params.iteration,
            tokenIndex: i,
            elapsedMs: this.liveElapsedMs,
            itlMs: round2(stepItl),
            instantTokPerSec: instantTps,
            cumulativeTokPerSec: cumulativeTps,
            timestamp: new Date().toISOString(),
          };
          this.samples.push(sample);
          if (this.samples.length > MAX_SAMPLES) {
            this.samples.splice(0, this.samples.length - MAX_SAMPLES);
          }
          this.emit('sample', {
            sample,
            liveTokensGenerated: this.liveTokensGenerated,
            liveGenTokPerSec: this.liveGenTokPerSec,
            livePeakTokPerSec: this.livePeakTokPerSec,
            liveElapsedMs: this.liveElapsedMs,
            delta,
          });
        }
      }
    }

    const totalMs = measuredTtft + simGenMs;
    const genTokPerSec = (targetTokens / Math.max(1, simGenMs)) * 1000;
    const meanItlMs = itlList.reduce((s, v) => s + v, 0) / Math.max(1, itlList.length);
    const p95ItlMs = percentile(itlList, 95);

    return {
      iteration: params.iteration,
      ttftMs: round1(measuredTtft),
      totalMs: round1(totalMs),
      genMs: round1(simGenMs),
      promptTokens,
      completionTokens: targetTokens,
      promptTokPerSec,
      genTokPerSec: round2(genTokPerSec),
      meanItlMs: round2(meanItlMs),
      p95ItlMs: round2(p95ItlMs),
      outputPreview: outputText.slice(0, 260),
    };
  }
}

export const benchmarkManager = new BenchmarkManager();
