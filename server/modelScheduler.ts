import type { RequestQueueSnapshot } from '../lib/types';

export class QueueBackpressureError extends Error {
  public readonly retryAfterSeconds: number;
  public readonly queueDepth: number;
  public readonly maxQueueDepth: number;

  constructor(modelId: string, queueDepth: number, maxQueueDepth: number, retryAfterSeconds = 5) {
    super(
      `Inference queue saturated for "${modelId}" (${queueDepth}/${maxQueueDepth} queued). Retry in ${retryAfterSeconds}s.`
    );
    this.name = 'QueueBackpressureError';
    this.retryAfterSeconds = retryAfterSeconds;
    this.queueDepth = queueDepth;
    this.maxQueueDepth = maxQueueDepth;
  }
}

export interface SchedulableModelEntry {
  modelId: string;
  estimatedVramMb: number;
  lastUsedAtMs: number;
  activeRequests: number;
  priority: number;
}

export interface EvictionPlan {
  canFit: boolean;
  evictModelIds: string[];
  reason: string;
}

/**
 * Pure GPU/VRAM-aware LRU eviction planner.
 * Computes the minimal set of idle models to evict so a new model fits within
 * both `maxConcurrentModels` and `vramBudgetMb` without disrupting in-flight requests.
 */
export function planModelEvictions(params: {
  loaded: SchedulableModelEntry[];
  incomingModelId: string;
  incomingVramMb: number;
  maxConcurrentModels: number;
  vramBudgetMb: number;
  autoEvictLru: boolean;
}): EvictionPlan {
  const {
    loaded,
    incomingModelId,
    incomingVramMb,
    maxConcurrentModels,
    vramBudgetMb,
    autoEvictLru,
  } = params;

  const alreadyLoaded = loaded.some((m) => m.modelId === incomingModelId);
  if (alreadyLoaded) {
    return { canFit: true, evictModelIds: [], reason: 'Model is already resident.' };
  }

  let currentCount = loaded.length;
  let currentVram = loaded.reduce((sum, m) => sum + m.estimatedVramMb, 0);

  const fits = (count: number, vram: number) =>
    count + 1 <= maxConcurrentModels && (vramBudgetMb <= 0 || vram + incomingVramMb <= vramBudgetMb);

  if (fits(currentCount, currentVram)) {
    return { canFit: true, evictModelIds: [], reason: 'Fits within current concurrency and VRAM budget.' };
  }

  if (!autoEvictLru) {
    return {
      canFit: false,
      evictModelIds: [],
      reason: `Cannot load "${incomingModelId}" (${incomingVramMb} MB): limit reached and auto_evict_lru is disabled.`,
    };
  }

  // Only idle models are eligible for eviction; sort by lowest priority first, then oldest lastUsedAtMs
  const candidates = loaded
    .filter((m) => m.activeRequests === 0 && m.modelId !== incomingModelId)
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.lastUsedAtMs - b.lastUsedAtMs;
    });

  const evictModelIds: string[] = [];
  for (const cand of candidates) {
    evictModelIds.push(cand.modelId);
    currentCount -= 1;
    currentVram = Math.max(0, currentVram - cand.estimatedVramMb);
    if (fits(currentCount, currentVram)) {
      return {
        canFit: true,
        evictModelIds,
        reason: `Evicting ${evictModelIds.length} idle model(s) to free VRAM/slot capacity.`,
      };
    }
  }

  // Even after evicting all idle models, check if remaining active models block us
  if (currentCount === 0 && vramBudgetMb > 0 && incomingVramMb > vramBudgetMb) {
    // Allow loading a single model even if its estimate slightly exceeds detected budget
    // (llama.cpp can partially offload layers to system RAM)
    return {
      canFit: true,
      evictModelIds,
      reason: `Evicting all idle models; "${incomingModelId}" (${incomingVramMb} MB) may spill layers to host RAM.`,
    };
  }

  return {
    canFit: false,
    evictModelIds: [],
    reason: `All ${loaded.length} resident model(s) have active in-flight requests; cannot evict to load "${incomingModelId}".`,
  };
}

interface Waiter {
  modelId: string;
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * Bounded per-model concurrency semaphore with global queue backpressure and abort support.
 */
export class InferenceQueueManager {
  private activeByModel = new Map<string, number>();
  private queuedByModel = new Map<string, Waiter[]>();
  private maxConcurrencyByModel = new Map<string, number>();
  private totalActive = 0;
  private totalQueued = 0;
  private totalCompleted = 0;
  private totalRejected = 0;

  private maxQueueDepth = 32;
  private defaultMaxConcurrencyPerModel = 4;

  public configure(opts: {
    maxQueueDepth?: number;
    defaultMaxConcurrencyPerModel?: number;
  }): void {
    if (typeof opts.maxQueueDepth === 'number' && opts.maxQueueDepth >= 1) {
      this.maxQueueDepth = Math.floor(opts.maxQueueDepth);
    }
    if (
      typeof opts.defaultMaxConcurrencyPerModel === 'number' &&
      opts.defaultMaxConcurrencyPerModel >= 1
    ) {
      this.defaultMaxConcurrencyPerModel = Math.floor(opts.defaultMaxConcurrencyPerModel);
    }
  }

  public getActiveCount(modelId: string): number {
    return this.activeByModel.get(modelId) ?? 0;
  }

  public getQueuedCount(modelId: string): number {
    return this.queuedByModel.get(modelId)?.length ?? 0;
  }

  public async acquire(
    modelId: string,
    opts: {
      maxConcurrency?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<() => void> {
    const limit = Math.max(1, opts.maxConcurrency ?? this.defaultMaxConcurrencyPerModel);
    this.maxConcurrencyByModel.set(modelId, limit);

    if (opts.signal?.aborted) {
      throw new Error('Request cancelled before acquiring inference slot.');
    }

    const currentActive = this.activeByModel.get(modelId) ?? 0;
    if (currentActive < limit) {
      return this.grantSlot(modelId);
    }

    if (this.totalQueued >= this.maxQueueDepth) {
      this.totalRejected += 1;
      throw new QueueBackpressureError(modelId, this.totalQueued, this.maxQueueDepth, 5);
    }

    await new Promise<void>((resolve, reject) => {
      const queue = this.queuedByModel.get(modelId) ?? [];
      this.queuedByModel.set(modelId, queue);

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        removeFromQueue();
        cleanup();
        reject(new Error('Inference request cancelled while waiting in queue.'));
      };

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        opts.signal?.removeEventListener('abort', onAbort);
      };

      const removeFromQueue = () => {
        const idx = queue.indexOf(waiter);
        if (idx !== -1) {
          queue.splice(idx, 1);
          this.totalQueued = Math.max(0, this.totalQueued - 1);
        }
      };

      const waiter: Waiter = {
        modelId,
        resolve: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
        reject: (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
        cleanup,
      };

      if (opts.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      if (opts.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          removeFromQueue();
          cleanup();
          this.totalRejected += 1;
          reject(
            new QueueBackpressureError(modelId, this.totalQueued, this.maxQueueDepth, 3)
          );
        }, opts.timeoutMs);
        timer.unref?.();
      }

      queue.push(waiter);
      this.totalQueued += 1;
    });

    return this.grantSlot(modelId);
  }

  private grantSlot(modelId: string): () => void {
    this.activeByModel.set(modelId, (this.activeByModel.get(modelId) ?? 0) + 1);
    this.totalActive += 1;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = Math.max(0, (this.activeByModel.get(modelId) ?? 1) - 1);
      if (next === 0) {
        this.activeByModel.delete(modelId);
      } else {
        this.activeByModel.set(modelId, next);
      }
      this.totalActive = Math.max(0, this.totalActive - 1);
      this.totalCompleted += 1;
      this.pumpQueue(modelId);
    };
  }

  private pumpQueue(modelId: string): void {
    const queue = this.queuedByModel.get(modelId);
    if (!queue || queue.length === 0) return;

    const limit = this.maxConcurrencyByModel.get(modelId) ?? this.defaultMaxConcurrencyPerModel;
    const active = this.activeByModel.get(modelId) ?? 0;
    if (active >= limit) return;

    const waiter = queue.shift();
    if (!waiter) return;
    this.totalQueued = Math.max(0, this.totalQueued - 1);
    if (queue.length === 0) {
      this.queuedByModel.delete(modelId);
    }
    waiter.resolve();
  }

  public getSnapshot(): RequestQueueSnapshot {
    const perModel: RequestQueueSnapshot['perModel'] = {};
    const keys = new Set<string>([
      ...this.activeByModel.keys(),
      ...this.queuedByModel.keys(),
      ...this.maxConcurrencyByModel.keys(),
    ]);
    for (const modelId of keys) {
      const active = this.activeByModel.get(modelId) ?? 0;
      const queued = this.queuedByModel.get(modelId)?.length ?? 0;
      if (active > 0 || queued > 0) {
        perModel[modelId] = {
          active,
          queued,
          maxConcurrency:
            this.maxConcurrencyByModel.get(modelId) ?? this.defaultMaxConcurrencyPerModel,
        };
      }
    }
    return {
      totalActive: this.totalActive,
      totalQueued: this.totalQueued,
      maxQueueDepth: this.maxQueueDepth,
      maxConcurrencyPerModel: this.defaultMaxConcurrencyPerModel,
      totalCompleted: this.totalCompleted,
      totalRejected: this.totalRejected,
      perModel,
    };
  }
}
