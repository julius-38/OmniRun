import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  HardwareProfile,
  HardwareTelemetry,
  TelemetryEntry,
  TelemetryPayload,
} from '../lib/types';
import { getConfig } from './config';
import { detectHardwareMatrix } from './hardwareMatrix';
import { llamaManager } from './llamaManager';
import { observability } from './observability';

const execFileAsync = promisify(execFile);
const MAX_TELEMETRY_ENTRIES = 50;

const metricsBuffer: TelemetryEntry[] = [];
let cachedStartupProfile: HardwareProfile | null = null;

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

interface DriveSpaceInfo {
  path: string;
  freeBytes: number;
  totalBytes: number;
  freeGB: number;
}

function inspectOneDrive(root: string): DriveSpaceInfo | null {
  try {
    const stats = fs.statfsSync(root);
    const bsize = Number(stats.bsize) || 4096;
    const totalBytes = Number(stats.blocks) * bsize;
    const freeBytes = Number(stats.bavail ?? stats.bfree) * bsize;
    if (totalBytes <= 0) return null;
    return {
      path: root,
      freeBytes,
      totalBytes,
      freeGB: Math.round((freeBytes / 1024 ** 3) * 10) / 10,
    };
  } catch {
    return null;
  }
}

function inspectDiskSpace(): NonNullable<HardwareTelemetry['disk']> {
  // Probe the OmniRun data dir (where downloads / training outputs land).
  const dataDir = process.env.OMNIRUN_DATA_DIR?.trim()
    ? path.resolve(process.env.OMNIRUN_DATA_DIR.trim())
    : path.resolve(os.homedir(), '.omnirun');
  const probePath = dataDir;

  // Enumerate every fixed drive so the UI shows ALL storage (not just the
  // system drive). Windows: probe C: through Z:; others: the data-dir root.
  const drives: DriveSpaceInfo[] = [];
  const seenRoots = new Set<string>();

  if (process.platform === 'win32') {
    for (let code = 67; code <= 90; code++) {
      const root = `${String.fromCharCode(code)}:\\`;
      const info = inspectOneDrive(root);
      if (info && !seenRoots.has(root)) {
        seenRoots.add(root);
        drives.push(info);
      }
    }
  } else {
    const root = path.parse(probePath).root;
    const info = inspectOneDrive(root);
    if (info) {
      seenRoots.add(root);
      drives.push(info);
    }
  }

  // Primary = the OmniRun data drive if we found it, otherwise the drive
  // with the most free space (so the user always sees their big storage).
  const dataRoot = path.parse(path.resolve(probePath)).root.toUpperCase();
  const dataDrive = drives.find((d) => d.path.toUpperCase() === dataRoot);
  const biggest = [...drives].sort((a, b) => b.freeBytes - a.freeBytes)[0];
  const primary = dataDrive ?? biggest ?? null;

  if (!primary) {
    return {
      path: probePath,
      freeBytes: 0,
      totalBytes: 0,
      freeGB: 0,
    };
  }

  return {
    ...primary,
    path: probePath,
    drives,
  };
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

export function computeHardwareProfile(hardware: HardwareTelemetry): HardwareProfile {
  const vramGB = hardware.gpu.available
    ? Math.round((hardware.gpu.memoryTotalMB / 1024) * 10) / 10
    : 0;
  const ramGB = Math.round((hardware.memory.totalBytes / (1024 ** 3)) * 10) / 10;
  const freeDiskGB = hardware.disk?.freeGB ?? 0;

  let tier: HardwareProfile['tier'] = 'low-vram';
  let max_seq_length = 1024;
  let batch_size = 1;
  let cpu_offload = true;
  let cpu_offload_for_large_models = true;
  let allow_full_merge = ramGB >= 32;

  if (!hardware.gpu.available || vramGB <= 8.5) {
    tier = 'low-vram';
    max_seq_length = 1024;
    batch_size = 1;
    cpu_offload = true;
    cpu_offload_for_large_models = true;
    allow_full_merge = ramGB >= 32;
  } else if (vramGB < 23.5) {
    tier = 'mid-vram';
    max_seq_length = 2048;
    batch_size = 2;
    cpu_offload = false;
    cpu_offload_for_large_models = true;
    allow_full_merge = ramGB >= 32;
  } else {
    tier = 'high-vram';
    max_seq_length = 4096;
    batch_size = 4;
    cpu_offload = false;
    cpu_offload_for_large_models = false;
    allow_full_merge = true;
  }

  const vramLabel = hardware.gpu.available ? `${Math.round(vramGB)} GB VRAM` : '0 GB VRAM';
  const ramLabel = `${Math.round(ramGB)} GB RAM`;

  return {
    tier,
    vramGB,
    ramGB,
    freeDiskGB,
    gpuAvailable: hardware.gpu.available,
    gpuName: hardware.gpu.name,
    max_seq_length,
    batch_size,
    cpu_offload,
    cpu_offload_for_large_models,
    allow_full_merge,
    badgeLabel: `Auto-tuned for ${vramLabel} / ${ramLabel}`,
  };
}

export async function getHardwareTelemetry(): Promise<HardwareTelemetry> {
  const cpus = os.cpus();
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const memoryUsagePct =
    totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;

  const [gpu, disk] = await Promise.all([queryNvidiaGpu(), Promise.resolve(inspectDiskSpace())]);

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
    disk,
    gpu,
  };
}

export async function initStartupHardwareProfile(): Promise<HardwareProfile> {
  const hardware = await getHardwareTelemetry();
  const profile = computeHardwareProfile(hardware);
  cachedStartupProfile = profile;
  console.log(
    `[OmniRun] Hardware Auto-Tuner: ${profile.badgeLabel} · ${profile.freeDiskGB} GB free disk (tier=${profile.tier}, seq=${profile.max_seq_length}, batch=${profile.batch_size}, cpu_offload=${profile.cpu_offload}, allow_full_merge=${profile.allow_full_merge})`
  );
  return profile;
}

export async function getHardwareProfile(): Promise<HardwareProfile> {
  if (cachedStartupProfile) {
    return cachedStartupProfile;
  }
  const hardware = await getHardwareTelemetry();
  return computeHardwareProfile(hardware);
}

export function recordTelemetry(entry: TelemetryEntry): void {
  metricsBuffer.push(entry);
  if (metricsBuffer.length > MAX_TELEMETRY_ENTRIES) {
    metricsBuffer.splice(0, metricsBuffer.length - MAX_TELEMETRY_ENTRIES);
  }
  if (entry.status === 'ok') {
    observability.recordInference(entry.promptTokens + entry.completionTokens);
  }
}

export function getRecentTelemetry(): TelemetryEntry[] {
  return [...metricsBuffer].reverse();
}

export async function buildTelemetryPayload(cloudAvailable: boolean): Promise<TelemetryPayload> {
  const [hardware, hardwareMatrix] = await Promise.all([
    getHardwareTelemetry(),
    detectHardwareMatrix(),
  ]);
  const hardwareProfile = computeHardwareProfile(hardware);
  cachedStartupProfile = hardwareProfile;
  const config = getConfig();

  observability.evaluateHealthAlerts({
    vramUsedMB: hardware.gpu.memoryUsedMB,
    vramTotalMB: hardware.gpu.memoryTotalMB,
    freeDiskGB: hardware.disk?.freeGB ?? 0,
  });

  return {
    runtimeMode: llamaManager.runtimeMode,
    llamaServerPath: llamaManager.llamaServerPath,
    llamaQuantizePath: llamaManager.llamaQuantizePath,
    cloudAvailable,
    configSummary: {
      default_mode: config.routing.default_mode,
      max_local_tokens: config.routing.max_local_tokens,
      fallback_on_local_error: config.routing.fallback_on_local_error,
      default_cloud_model: config.cloud.default_model,
      reasoning_cloud_model: config.cloud.reasoning_model,
    },
    hardware,
    hardwareProfile,
    hardwareMatrix,
    scheduler: llamaManager.getSchedulerState(),
    llamaVersion: llamaManager.getLlamaVersion(),
    activeAlertCount: observability.getUnacknowledgedAlertCount(),
    storage: llamaManager.getStorageBreakdown(),
    quantizationStatus: llamaManager.getQuantizationStatus(),
    activeModels: llamaManager.getActiveProcesses(),
    configuredModels: llamaManager.getConfiguredModelsState(),
    ollamaModels: llamaManager.getOllamaModelsState(),
    recentRequests: getRecentTelemetry(),
  };
}
