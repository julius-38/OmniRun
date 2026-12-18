import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActiveAlert,
  AlertSeverity,
  CrashReportEntry,
  MetricsSnapshot,
  StructuredLogEntry,
  TraceSpan,
} from '../lib/types';

const OMNIRUN_HOME = path.resolve(os.homedir(), '.omnirun');
export const CRASHES_DIR = path.resolve(OMNIRUN_HOME, 'crashes');

const MAX_LOGS = 400;
const MAX_SPANS = 200;
const MAX_LATENCY_SAMPLES = 300;
const MAX_ALERTS = 100;

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

export const APP_VERSION = readPackageVersion();

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === 'localhost' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  if (/^127\./.test(lower) || /^10\./.test(lower) || /^169\.254\./.test(lower)) return true;
  if (/^192\.168\./.test(lower)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(lower)) return true;
  return false;
}

class ObservabilityEngine {
  private readonly startedAtMs = Date.now();
  private logs: StructuredLogEntry[] = [];
  private spans: TraceSpan[] = [];
  private alerts = new Map<string, ActiveAlert>();
  private latencySamplesMs: number[] = [];

  private draining = false;
  private inFlightHttpRequests = 0;

  private httpRequestsTotal = 0;
  private httpErrors5xxTotal = 0;
  private httpByStatus = new Map<number, number>();
  private inferenceRequestsTotal = 0;
  private inferenceTokensTotal = 0;
  private queueRejectionsTotal = 0;
  private modelRestartsTotal = 0;

  // Dynamic runtime gauges synced by server/scheduler
  private loadedModelsGauge = 0;
  private queueDepthGauge = 0;
  private activeInferenceGauge = 0;
  private vramUsedMbGauge = 0;

  private crashHooksInstalled = false;

  public log(
    level: StructuredLogEntry['level'],
    component: string,
    message: string,
    meta?: Record<string, unknown>,
    traceId?: string
  ): StructuredLogEntry {
    const entry: StructuredLogEntry = {
      id: `slog-${crypto.randomUUID().slice(0, 10)}`,
      timestamp: new Date().toISOString(),
      level,
      component,
      ...(traceId ? { traceId } : {}),
      message,
      ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
    };

    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) {
      this.logs.splice(0, this.logs.length - MAX_LOGS);
    }

    if (process.env.OMNIRUN_LOG_FORMAT === 'json') {
      const line = JSON.stringify(entry);
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    }

    return entry;
  }

  public getLogs(limit = 150, level?: StructuredLogEntry['level']): StructuredLogEntry[] {
    const filtered = level ? this.logs.filter((l) => l.level === level) : this.logs;
    return filtered.slice(-Math.max(1, Math.min(limit, MAX_LOGS))).reverse();
  }

  public startSpan(
    name: string,
    component: string,
    traceId?: string,
    attributes: Record<string, string | number | boolean> = {}
  ): {
    traceId: string;
    spanId: string;
    end: (
      status?: 'ok' | 'error',
      extraAttrs?: Record<string, string | number | boolean>
    ) => TraceSpan;
  } {
    const resolvedTraceId = traceId || crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const spanId = crypto.randomBytes(6).toString('hex');
    const startedAt = new Date().toISOString();
    const startNs = process.hrtime.bigint();

    return {
      traceId: resolvedTraceId,
      spanId,
      end: (status = 'ok', extraAttrs = {}) => {
        const durationMs =
          Math.round(Number(process.hrtime.bigint() - startNs) / 1e4) / 100;
        const span: TraceSpan = {
          spanId,
          traceId: resolvedTraceId,
          name,
          component,
          startedAt,
          durationMs,
          status,
          attributes: { ...attributes, ...extraAttrs },
        };
        this.spans.push(span);
        if (this.spans.length > MAX_SPANS) {
          this.spans.splice(0, this.spans.length - MAX_SPANS);
        }
        return span;
      },
    };
  }

  public getTraces(limit = 100): TraceSpan[] {
    return this.spans.slice(-Math.max(1, Math.min(limit, MAX_SPANS))).reverse();
  }

  public setDraining(draining: boolean): void {
    this.draining = draining;
    this.log(
      draining ? 'warn' : 'info',
      'lifecycle',
      draining
        ? `Server entering graceful drain mode (${this.inFlightHttpRequests} in-flight requests).`
        : 'Server active and accepting traffic.'
    );
  }

  public isDraining(): boolean {
    return this.draining;
  }

  public trackRequestStart(): void {
    this.inFlightHttpRequests += 1;
  }

  public trackRequestEnd(statusCode: number, durationMs: number): void {
    this.inFlightHttpRequests = Math.max(0, this.inFlightHttpRequests - 1);
    this.httpRequestsTotal += 1;
    this.httpByStatus.set(statusCode, (this.httpByStatus.get(statusCode) ?? 0) + 1);
    if (statusCode >= 500) {
      this.httpErrors5xxTotal += 1;
      if (this.httpRequestsTotal >= 20 && this.httpErrors5xxTotal / this.httpRequestsTotal > 0.1) {
        this.raiseAlert(
          'HIGH_5XX_RATE',
          'warning',
          'Elevated 5xx error rate',
          `${this.httpErrors5xxTotal} of ${this.httpRequestsTotal} HTTP requests returned 5xx.`
        );
      }
    }
    this.latencySamplesMs.push(durationMs);
    if (this.latencySamplesMs.length > MAX_LATENCY_SAMPLES) {
      this.latencySamplesMs.shift();
    }
  }

  public getInFlightRequests(): number {
    return this.inFlightHttpRequests;
  }

  public recordInference(tokens: number): void {
    this.inferenceRequestsTotal += 1;
    if (Number.isFinite(tokens) && tokens > 0) {
      this.inferenceTokensTotal += Math.floor(tokens);
    }
  }

  public recordQueueRejection(modelId: string): void {
    this.queueRejectionsTotal += 1;
    this.raiseAlert(
      'QUEUE_BACKPRESSURE',
      'warning',
      'Inference queue backpressure triggered',
      `Model "${modelId}" rejected an incoming request because the queue reached max depth.`
    );
  }

  public recordModelRestart(modelId: string, restartCount: number): void {
    this.modelRestartsTotal += 1;
    this.raiseAlert(
      `MODEL_RESTART_${modelId}`,
      restartCount >= 3 ? 'critical' : 'warning',
      `Model "${modelId}" auto-recovery triggered`,
      `llama-server for "${modelId}" restarted automatically (attempt ${restartCount}).`
    );
  }

  public updateRuntimeGauges(gauges: {
    loadedModels?: number;
    queueDepth?: number;
    activeInference?: number;
    vramUsedMb?: number;
  }): void {
    if (typeof gauges.loadedModels === 'number') this.loadedModelsGauge = gauges.loadedModels;
    if (typeof gauges.queueDepth === 'number') this.queueDepthGauge = gauges.queueDepth;
    if (typeof gauges.activeInference === 'number') this.activeInferenceGauge = gauges.activeInference;
    if (typeof gauges.vramUsedMb === 'number') this.vramUsedMbGauge = gauges.vramUsedMb;
  }

  public evaluateHealthAlerts(params: {
    vramUsedMB: number;
    vramTotalMB: number;
    freeDiskGB: number;
  }): void {
    if (params.vramTotalMB > 0) {
      const pct = (params.vramUsedMB / params.vramTotalMB) * 100;
      if (pct >= 92) {
        this.raiseAlert(
          'VRAM_PRESSURE',
          'critical',
          'GPU VRAM utilization critical',
          `VRAM usage is at ${pct.toFixed(1)}% (${params.vramUsedMB}/${params.vramTotalMB} MB).`
        );
      }
    }
    if (params.freeDiskGB > 0 && params.freeDiskGB < 5) {
      this.raiseAlert(
        'DISK_LOW',
        'warning',
        'Low disk space in ~/.omnirun',
        `Only ${params.freeDiskGB.toFixed(1)} GB free space remains for models and backups.`
      );
    }
  }

  public raiseAlert(
    code: string,
    severity: AlertSeverity,
    title: string,
    message: string
  ): ActiveAlert {
    const now = new Date().toISOString();
    const existing = this.alerts.get(code);
    if (existing) {
      existing.severity = severity;
      existing.message = message;
      existing.lastSeenAt = now;
      existing.count += 1;
      if (severity === 'critical') {
        existing.acknowledged = false;
      }
      return existing;
    }

    const alert: ActiveAlert = {
      id: `alt-${crypto.randomUUID().slice(0, 8)}`,
      code,
      severity,
      title,
      message,
      triggeredAt: now,
      lastSeenAt: now,
      count: 1,
      acknowledged: false,
    };

    this.alerts.set(code, alert);
    if (this.alerts.size > MAX_ALERTS) {
      const oldestKey = this.alerts.keys().next().value;
      if (oldestKey) this.alerts.delete(oldestKey);
    }

    this.log(
      severity === 'critical' ? 'error' : 'warn',
      'alerts',
      `[${code}] ${title}: ${message}`
    );

    void this.dispatchAlertWebhook(alert);
    return alert;
  }

  private async dispatchAlertWebhook(alert: ActiveAlert): Promise<void> {
    const webhookUrl = process.env.OMNIRUN_ALERT_WEBHOOK_URL?.trim();
    if (!webhookUrl) return;
    try {
      const parsed = new URL(webhookUrl);
      if (parsed.protocol !== 'https:') return;
      if (isPrivateOrLoopbackHost(parsed.hostname)) return;

      await fetch(parsed.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'omnirun',
          appVersion: APP_VERSION,
          alert,
        }),
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      // Never crash app on alert webhook delivery failure
    }
  }

  public acknowledgeAlert(alertId: string, actorUsername: string): ActiveAlert | null {
    for (const alert of this.alerts.values()) {
      if (alert.id === alertId) {
        alert.acknowledged = true;
        alert.acknowledgedBy = actorUsername;
        alert.acknowledgedAt = new Date().toISOString();
        return alert;
      }
    }
    return null;
  }

  public getAlerts(): ActiveAlert[] {
    return Array.from(this.alerts.values()).sort((a, b) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt)
    );
  }

  public getUnacknowledgedAlertCount(): number {
    let count = 0;
    for (const alert of this.alerts.values()) {
      if (!alert.acknowledged) count += 1;
    }
    return count;
  }

  public getMetricsSnapshot(): MetricsSnapshot {
    const sorted = [...this.latencySamplesMs].sort((a, b) => a - b);
    const avgLatencyMs =
      sorted.length > 0
        ? Math.round((sorted.reduce((sum, v) => sum + v, 0) / sorted.length) * 10) / 10
        : 0;
    const p95Idx = sorted.length > 0 ? Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95)) : 0;
    const p95LatencyMs = sorted.length > 0 ? Math.round(sorted[p95Idx] * 10) / 10 : 0;

    return {
      uptimeSeconds: Math.floor((Date.now() - this.startedAtMs) / 1000),
      draining: this.draining,
      inFlightHttpRequests: this.inFlightHttpRequests,
      httpRequestsTotal: this.httpRequestsTotal,
      httpErrors5xxTotal: this.httpErrors5xxTotal,
      inferenceRequestsTotal: this.inferenceRequestsTotal,
      inferenceTokensTotal: this.inferenceTokensTotal,
      queueRejectionsTotal: this.queueRejectionsTotal,
      modelRestartsTotal: this.modelRestartsTotal,
      avgLatencyMs,
      p95LatencyMs,
    };
  }

  public renderPrometheusMetrics(): string {
    const snap = this.getMetricsSnapshot();
    const mem = process.memoryUsage();
    const lines: string[] = [
      '# HELP omnirun_process_uptime_seconds Process uptime in seconds',
      '# TYPE omnirun_process_uptime_seconds gauge',
      `omnirun_process_uptime_seconds ${snap.uptimeSeconds}`,
      '# HELP omnirun_draining Whether the server is draining in-flight requests before shutdown',
      '# TYPE omnirun_draining gauge',
      `omnirun_draining ${snap.draining ? 1 : 0}`,
      '# HELP omnirun_http_in_flight_requests Current in-flight HTTP requests',
      '# TYPE omnirun_http_in_flight_requests gauge',
      `omnirun_http_in_flight_requests ${snap.inFlightHttpRequests}`,
      '# HELP omnirun_http_requests_total Total HTTP requests served',
      '# TYPE omnirun_http_requests_total counter',
      `omnirun_http_requests_total ${snap.httpRequestsTotal}`,
      '# HELP omnirun_http_errors_5xx_total Total HTTP 5xx responses',
      '# TYPE omnirun_http_errors_5xx_total counter',
      `omnirun_http_errors_5xx_total ${snap.httpErrors5xxTotal}`,
      '# HELP omnirun_inference_requests_total Total LLM inference requests processed',
      '# TYPE omnirun_inference_requests_total counter',
      `omnirun_inference_requests_total ${snap.inferenceRequestsTotal}`,
      '# HELP omnirun_inference_tokens_total Total LLM inference tokens generated',
      '# TYPE omnirun_inference_tokens_total counter',
      `omnirun_inference_tokens_total ${snap.inferenceTokensTotal}`,
      '# HELP omnirun_queue_rejections_total Total inference requests rejected by queue backpressure',
      '# TYPE omnirun_queue_rejections_total counter',
      `omnirun_queue_rejections_total ${snap.queueRejectionsTotal}`,
      '# HELP omnirun_model_restarts_total Total automatic llama-server restarts',
      '# TYPE omnirun_model_restarts_total counter',
      `omnirun_model_restarts_total ${snap.modelRestartsTotal}`,
      '# HELP omnirun_models_loaded Number of loaded llama-server model processes',
      '# TYPE omnirun_models_loaded gauge',
      `omnirun_models_loaded ${this.loadedModelsGauge}`,
      '# HELP omnirun_queue_depth Current queued inference requests',
      '# TYPE omnirun_queue_depth gauge',
      `omnirun_queue_depth ${this.queueDepthGauge}`,
      '# HELP omnirun_active_inference_requests Current active inference requests',
      '# TYPE omnirun_active_inference_requests gauge',
      `omnirun_active_inference_requests ${this.activeInferenceGauge}`,
      '# HELP omnirun_vram_used_mb Estimated or reported GPU VRAM allocated in MB',
      '# TYPE omnirun_vram_used_mb gauge',
      `omnirun_vram_used_mb ${this.vramUsedMbGauge}`,
      '# HELP omnirun_request_latency_avg_ms Rolling average HTTP latency in ms',
      '# TYPE omnirun_request_latency_avg_ms gauge',
      `omnirun_request_latency_avg_ms ${snap.avgLatencyMs}`,
      '# HELP omnirun_request_latency_p95_ms Rolling p95 HTTP latency in ms',
      '# TYPE omnirun_request_latency_p95_ms gauge',
      `omnirun_request_latency_p95_ms ${snap.p95LatencyMs}`,
      '# HELP omnirun_alerts_unacknowledged Active unacknowledged alerts',
      '# TYPE omnirun_alerts_unacknowledged gauge',
      `omnirun_alerts_unacknowledged ${this.getUnacknowledgedAlertCount()}`,
      '# HELP omnirun_node_heap_used_bytes Node.js V8 heap used bytes',
      '# TYPE omnirun_node_heap_used_bytes gauge',
      `omnirun_node_heap_used_bytes ${mem.heapUsed}`,
    ];

    for (const [status, count] of this.httpByStatus.entries()) {
      lines.push(`omnirun_http_responses_by_status{code="${status}"} ${count}`);
    }

    return `${lines.join('\n')}\n`;
  }

  public recordCrashReport(
    kind: CrashReportEntry['kind'],
    err: unknown
  ): CrashReportEntry {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    // Sanitize stack trace to avoid leaking arbitrary query strings or tokens
    const rawStack = (errorObj.stack || errorObj.message || '').slice(0, 1800);
    const sanitizedStack = rawStack.replace(
      /(Bearer\s+[A-Za-z0-9._-]+|omr_[A-Za-z0-9._-]+|AIza[A-Za-z0-9_-]+)/g,
      '[REDACTED]'
    );

    const entry: CrashReportEntry = {
      id: `crash-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      kind,
      name: errorObj.name || 'Error',
      message: (errorObj.message || 'Unknown error').slice(0, 400),
      stackPreview: sanitizedStack,
      appVersion: APP_VERSION,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    };

    try {
      fs.mkdirSync(CRASHES_DIR, { recursive: true, mode: 0o700 });
      const filePath = path.resolve(CRASHES_DIR, `${entry.id}.json`);
      if (filePath.startsWith(CRASHES_DIR + path.sep)) {
        fs.writeFileSync(filePath, JSON.stringify(entry, null, 2), { mode: 0o600 });
      }
    } catch {
      // Never throw inside crash reporter
    }

    this.log('error', 'crash-reporter', `[${kind}] ${entry.name}: ${entry.message}`);
    return entry;
  }

  public listCrashReports(limit = 30): CrashReportEntry[] {
    if (!fs.existsSync(CRASHES_DIR)) return [];
    try {
      const files = fs
        .readdirSync(CRASHES_DIR)
        .filter((f) => f.endsWith('.json') && /^crash-[a-zA-Z0-9._-]+\.json$/.test(f))
        .sort()
        .reverse()
        .slice(0, limit);

      const reports: CrashReportEntry[] = [];
      for (const file of files) {
        const full = path.resolve(CRASHES_DIR, file);
        if (!full.startsWith(CRASHES_DIR + path.sep)) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as CrashReportEntry;
          reports.push(parsed);
        } catch {
          // skip corrupt crash json
        }
      }
      return reports;
    } catch {
      return [];
    }
  }

  public installCrashHooks(): void {
    if (this.crashHooksInstalled) return;
    this.crashHooksInstalled = true;

    process.on('unhandledRejection', (reason) => {
      this.recordCrashReport('unhandledRejection', reason);
    });

    process.on('uncaughtException', (err) => {
      this.recordCrashReport('uncaughtException', err);
      console.error('[OmniRun] Uncaught exception recorded:', err);
    });
  }
}

export const observability = new ObservabilityEngine();
