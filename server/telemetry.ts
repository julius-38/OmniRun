import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import type { HardwareTelemetry, TelemetryEntry, TelemetryPayload } from '../lib/types';
import { getConfig } from './config';
import { llamaManager } from './llamaManager';

const execFileAsync = promisify(execFile);
const MAX_TELEMETRY_ENTRIES = 50;

const metricsBuffer: TelemetryEntry[] = [];

interface CpuSnapshot {
  idle: number;
  total: number;
}

function takeCpuSnapshot(): CpuSnapshot {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total +=
      cpu.times.user +
      cpu.times.nice +
      cpu.times.sys +
      cpu.times.idle +
      cpu.times.irq;
  }
  return { idle, total };
}

let prevCpuSnapshot: CpuSnapshot = takeCpuSnapshot();

function computeCpuUsagePct(): number {
  const current = takeCpuSnapshot();
  const totalDelta = current.total - prevCpuSnapshot.total;
  const idleDelta = current.idle - prevCpuSnapshot.idle;
  prevCpuSnapshot = current;

  if (totalDelta <= 0) {
    const load1m = os.loadavg()[0] || 0;
    const cores = Math.max(1, os.cpus().length);
    return Math.min(100, Math.round((load1m / cores) * 1000) / 10);
  }
  const usage = ((totalDelta - idleDelta) / totalDelta) * 100;
  return Math.max(0, Math.min(100, Math.round(usage * 10) / 10));
}

async function queryNvidiaGpu(): Promise<HardwareTelemetry['gpu']> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [
        '--query-gpu=name,memory.used,memory.total,utilization.gpu',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 1500 }
    );
    const firstLine = stdout.trim().split('\n')[0];
    if (!firstLine) {
      return {
        available: false,
        label: 'CPU / Unified',
        name: 'CPU / Unified',
        memoryUsedMB: 0,
        memoryTotalMB: 0,
        utilizationPct: 0,
      };
    }

    const parts = firstLine.split(',').map((s) => s.trim());
    const name = parts[0] || 'NVIDIA GPU';
    const memoryUsedMB = Number(parts[1]) || 0;
    const memoryTotalMB = Number(parts[2]) || 0;
    const utilizationPct = Number(parts[3]) || 0;

    return {
      available: true,
      label: name,
      name,
      memoryUsedMB,
      memoryTotalMB,
      utilizationPct,
    };
  } catch {
    return {
      available: false,
      label: 'CPU / Unified',
      name: 'CPU / Unified',
      memoryUsedMB: 0,
      memoryTotalMB: 0,
      utilizationPct: 0,
    };
  }
}

export async function getHardwareTelemetry(): Promise<HardwareTelemetry> {
  const cpus = os.cpus();
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const memoryUsagePct =
    totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;

  const gpu = await queryNvidiaGpu();

  return {
    cpu: {
      usagePct: computeCpuUsagePct(),
      cores: cpus.length,
      model: cpus[0]?.model?.trim() || 'Unknown CPU',
      loadAvg1m: Math.round((os.loadavg()[0] || 0) * 100) / 100,
    },
    memory: {
      usedBytes,
      totalBytes,
      usagePct: memoryUsagePct,
    },
    gpu,
  };
}

export function recordTelemetry(entry: TelemetryEntry): void {
  metricsBuffer.push(entry);
  if (metricsBuffer.length > MAX_TELEMETRY_ENTRIES) {
    metricsBuffer.splice(0, metricsBuffer.length - MAX_TELEMETRY_ENTRIES);
  }
}

export function getRecentTelemetry(): TelemetryEntry[] {
  return [...metricsBuffer].reverse();
}

export async function buildTelemetryPayload(cloudAvailable: boolean): Promise<TelemetryPayload> {
  const hardware = await getHardwareTelemetry();
  const config = getConfig();

  return {
    runtimeMode: llamaManager.runtimeMode,
    llamaServerPath: llamaManager.llamaServerPath,
    cloudAvailable,
    configSummary: {
      default_mode: config.routing.default_mode,
      max_local_tokens: config.routing.max_local_tokens,
      fallback_on_local_error: config.routing.fallback_on_local_error,
      default_cloud_model: config.cloud.default_model,
      reasoning_cloud_model: config.cloud.reasoning_model,
    },
    hardware,
    storage: llamaManager.getStorageBreakdown(),
    activeModels: llamaManager.getActiveProcesses(),
    configuredModels: llamaManager.getConfiguredModelsState(),
    ollamaModels: llamaManager.getOllamaModelsState(),
    recentRequests: getRecentTelemetry(),
  };
}
