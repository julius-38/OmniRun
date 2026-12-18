import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import type {
  HardwareAcceleratorInfo,
  HardwareBackend,
  HardwareMatrixReport,
} from '../lib/types';

const execFileAsync = promisify(execFile);

export interface HardwareProbeInput {
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  totalRamBytes: number;
  freeRamBytes: number;
  simdFeatures: string[];
  nvidia?: {
    name: string;
    memoryUsedMB: number;
    memoryTotalMB: number;
    utilizationPct: number;
    driverVersion: string;
  } | null;
  amd?: {
    name: string;
    memoryUsedMB: number;
    memoryTotalMB: number;
    utilizationPct: number;
    runtime: string;
  } | null;
  intel?: {
    name: string;
    memoryUsedMB: number;
    memoryTotalMB: number;
    utilizationPct: number;
    runtime: string;
  } | null;
  appleMetal?: {
    chipName: string;
    unifiedMemoryTotalMB: number;
    unifiedMemoryUsedMB: number;
  } | null;
}

export function estimateModelVramMb(
  fileSizeBytes: number,
  ctxSize = 4096,
  nGpuLayers = -1
): number {
  if (nGpuLayers === 0) {
    return 0;
  }
  const weightMb = Math.max(128, Math.ceil(fileSizeBytes / (1024 * 1024)));
  // KV cache + compute buffer overhead scales with context length and model size
  const kvOverheadMb = Math.ceil((ctxSize / 4096) * Math.max(256, weightMb * 0.14));
  const runtimeOverheadMb = 320;
  return Math.ceil(weightMb * 1.08 + kvOverheadMb + runtimeOverheadMb);
}

export function recommendLlamaFlags(
  backend: HardwareBackend,
  ctxSize: number,
  nGpuLayers: number
): string[] {
  const flags: string[] = ['-c', String(ctxSize), '-ngl', String(nGpuLayers)];
  switch (backend) {
    case 'cuda':
      flags.push('--flash-attn');
      break;
    case 'metal':
      flags.push('--flash-attn');
      break;
    case 'rocm':
      flags.push('--flash-attn');
      break;
    case 'sycl':
    case 'vulkan':
      break;
    case 'cpu':
      // On pure CPU, force 0 GPU layers to prevent wasted offload probing
      flags[3] = '0';
      break;
  }
  return flags;
}

export function buildHardwareMatrixFromProbes(input: HardwareProbeInput): HardwareMatrixReport {
  const accelerators: HardwareAcceleratorInfo[] = [];
  const totalRamMB = Math.round(input.totalRamBytes / (1024 * 1024));
  const usedRamMB = Math.round(
    Math.max(0, input.totalRamBytes - input.freeRamBytes) / (1024 * 1024)
  );
  const freeRamMB = Math.max(0, totalRamMB - usedRamMB);

  if (input.nvidia) {
    const free = Math.max(0, input.nvidia.memoryTotalMB - input.nvidia.memoryUsedMB);
    accelerators.push({
      vendor: 'nvidia',
      backend: 'cuda',
      name: input.nvidia.name,
      available: true,
      unifiedMemory: false,
      vramTotalMB: input.nvidia.memoryTotalMB,
      vramUsedMB: input.nvidia.memoryUsedMB,
      vramFreeMB: free,
      utilizationPct: input.nvidia.utilizationPct,
      driverOrRuntime: `CUDA / NVIDIA Driver ${input.nvidia.driverVersion || 'detected'}`,
      recommendedFlags: ['-ngl', '-1', '--flash-attn'],
      notes: 'Full CUDA offload supported for GGUF quantization and flash attention.',
    });
  }

  if (input.amd) {
    const free = Math.max(0, input.amd.memoryTotalMB - input.amd.memoryUsedMB);
    accelerators.push({
      vendor: 'amd',
      backend: 'rocm',
      name: input.amd.name,
      available: true,
      unifiedMemory: false,
      vramTotalMB: input.amd.memoryTotalMB,
      vramUsedMB: input.amd.memoryUsedMB,
      vramFreeMB: free,
      utilizationPct: input.amd.utilizationPct,
      driverOrRuntime: input.amd.runtime || 'ROCm / HIP',
      recommendedFlags: ['-ngl', '-1', '--flash-attn'],
      notes: 'AMD GPU detected; build llama.cpp with -DGGML_HIP=ON or Vulkan backend.',
    });
  }

  if (input.intel) {
    const free = Math.max(0, input.intel.memoryTotalMB - input.intel.memoryUsedMB);
    accelerators.push({
      vendor: 'intel',
      backend: 'sycl',
      name: input.intel.name,
      available: true,
      unifiedMemory: false,
      vramTotalMB: input.intel.memoryTotalMB,
      vramUsedMB: input.intel.memoryUsedMB,
      vramFreeMB: free,
      utilizationPct: input.intel.utilizationPct,
      driverOrRuntime: input.intel.runtime || 'Intel oneAPI SYCL / Arc',
      recommendedFlags: ['-ngl', '-1'],
      notes: 'Intel GPU detected; build llama.cpp with -DGGML_SYCL=ON or Vulkan.',
    });
  }

  if (input.appleMetal) {
    // Apple Silicon allows up to ~75% of unified memory for Metal GPU allocation
    const metalBudgetMB = Math.round(input.appleMetal.unifiedMemoryTotalMB * 0.75);
    const metalUsedMB = Math.min(metalBudgetMB, Math.round(input.appleMetal.unifiedMemoryUsedMB * 0.5));
    accelerators.push({
      vendor: 'apple',
      backend: 'metal',
      name: input.appleMetal.chipName,
      available: true,
      unifiedMemory: true,
      vramTotalMB: metalBudgetMB,
      vramUsedMB: metalUsedMB,
      vramFreeMB: Math.max(0, metalBudgetMB - metalUsedMB),
      utilizationPct: 0,
      driverOrRuntime: 'Apple Metal (Unified Memory)',
      recommendedFlags: ['-ngl', '999', '--flash-attn'],
      notes: 'Unified memory pool shared between CPU and Metal GPU (~75% usable VRAM budget).',
    });
  }

  // Always include CPU fallback accelerator
  accelerators.push({
    vendor: 'cpu',
    backend: 'cpu',
    name: `${input.cpuModel} (${input.cpuCores} threads)`,
    available: true,
    unifiedMemory: true,
    vramTotalMB: totalRamMB,
    vramUsedMB: usedRamMB,
    vramFreeMB: freeRamMB,
    utilizationPct: 0,
    driverOrRuntime:
      input.simdFeatures.length > 0
        ? `CPU SIMD (${input.simdFeatures.join(', ')})`
        : `CPU (${input.arch})`,
    recommendedFlags: ['-ngl', '0', '-t', String(Math.max(1, Math.min(input.cpuCores, 16)))],
    notes:
      input.simdFeatures.includes('AVX-512') || input.simdFeatures.includes('AVX2') || input.simdFeatures.includes('NEON')
        ? 'Vectorized SIMD acceleration available for CPU GGUF inference.'
        : 'Baseline scalar/SSE CPU execution; smaller Q4_K_M models recommended.',
  });

  const preferredBackend: HardwareBackend = accelerators[0]?.backend ?? 'cpu';

  const makeTarget = (
    target: HardwareMatrixReport['supportedTargets'][number]['target'],
    backend: HardwareBackend,
    vendor: HardwareAcceleratorInfo['vendor'],
    fallbackSummary: string
  ): HardwareMatrixReport['supportedTargets'][number] => {
    const found = accelerators.find((a) => a.vendor === vendor && a.available);
    if (!found) {
      return {
        target,
        backend,
        detected: false,
        status: 'not-present',
        summary: fallbackSummary,
      };
    }
    return {
      target,
      backend: found.backend,
      detected: true,
      status: found.backend === preferredBackend ? 'active' : 'available',
      summary: `${found.name} · ${(found.vramTotalMB / 1024).toFixed(1)} GB ${
        found.unifiedMemory ? 'unified' : 'VRAM'
      }`,
    };
  };

  return {
    platform: input.platform,
    arch: input.arch,
    cpuModel: input.cpuModel,
    cpuCores: input.cpuCores,
    simdFeatures: input.simdFeatures,
    preferredBackend,
    accelerators,
    supportedTargets: [
      makeTarget('NVIDIA', 'cuda', 'nvidia', 'No NVIDIA CUDA GPU detected'),
      makeTarget('AMD', 'rocm', 'amd', 'No AMD ROCm GPU detected'),
      makeTarget('Intel', 'sycl', 'intel', 'No Intel Arc / SYCL GPU detected'),
      makeTarget('Apple Silicon', 'metal', 'apple', 'Not running on Apple Silicon macOS'),
      makeTarget('CPU', 'cpu', 'cpu', 'Universal CPU execution'),
    ],
    detectedAt: new Date().toISOString(),
  };
}

function detectCpuSimdFeatures(): string[] {
  const features = new Set<string>();
  const arch = process.arch;

  if (arch === 'arm64') {
    features.add('NEON');
  }

  if (process.platform === 'linux') {
    try {
      const cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf8').toLowerCase();
      if (cpuinfo.includes('avx512f')) features.add('AVX-512');
      if (cpuinfo.includes('avx2')) features.add('AVX2');
      if (cpuinfo.includes('fma')) features.add('FMA');
      if (cpuinfo.includes('f16c')) features.add('F16C');
      if (cpuinfo.includes('asimd') || cpuinfo.includes('neon')) features.add('NEON');
      if (cpuinfo.includes('asimddp')) features.add('DOTPROD');
    } catch {
      // ignore if /proc/cpuinfo unavailable
    }
  } else if (process.platform === 'darwin' && arch === 'arm64') {
    features.add('AMX');
    features.add('FP16');
  }

  return Array.from(features);
}

async function probeNvidia(): Promise<HardwareProbeInput['nvidia']> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [
        '--query-gpu=name,memory.used,memory.total,utilization.gpu,driver_version',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 1500 }
    );
    const first = stdout.trim().split('\n')[0];
    if (!first) return null;
    const parts = first.split(',').map((p) => p.trim());
    return {
      name: parts[0] || 'NVIDIA GPU',
      memoryUsedMB: Number(parts[1]) || 0,
      memoryTotalMB: Number(parts[2]) || 0,
      utilizationPct: Number(parts[3]) || 0,
      driverVersion: parts[4] || '',
    };
  } catch {
    return null;
  }
}

async function probeAmd(): Promise<HardwareProbeInput['amd']> {
  try {
    const { stdout } = await execFileAsync(
      'rocm-smi',
      ['--showproductname', '--showmeminfo', 'vram', '--showuse', '--json'],
      { timeout: 1500 }
    );
    const parsed = JSON.parse(stdout) as Record<string, Record<string, string>>;
    const firstKey = Object.keys(parsed)[0];
    if (!firstKey) return null;
    const card = parsed[firstKey] || {};
    const totalBytes = Number(card['VRAM Total Memory (B)'] ?? 0);
    const usedBytes = Number(card['VRAM Total Used Memory (B)'] ?? 0);
    const util = Number(card['GPU use (%)'] ?? 0);
    return {
      name: card['Card series'] || card['Card model'] || 'AMD Radeon / Instinct GPU',
      memoryTotalMB: totalBytes > 0 ? Math.round(totalBytes / (1024 * 1024)) : 0,
      memoryUsedMB: usedBytes > 0 ? Math.round(usedBytes / (1024 * 1024)) : 0,
      utilizationPct: Number.isFinite(util) ? util : 0,
      runtime: 'ROCm / HIP',
    };
  } catch {
    return null;
  }
}

async function probeIntel(): Promise<HardwareProbeInput['intel']> {
  try {
    const { stdout } = await execFileAsync('xpu-smi', ['discovery', '-j'], { timeout: 1500 });
    const parsed = JSON.parse(stdout) as {
      device_list?: Array<{ device_name?: string; memory_physical_size_byte?: number }>;
    };
    const dev = parsed.device_list?.[0];
    if (!dev) return null;
    const totalMB = dev.memory_physical_size_byte
      ? Math.round(dev.memory_physical_size_byte / (1024 * 1024))
      : 8192;
    return {
      name: dev.device_name || 'Intel Arc / Data Center GPU',
      memoryTotalMB: totalMB,
      memoryUsedMB: 0,
      utilizationPct: 0,
      runtime: 'Intel oneAPI SYCL',
    };
  } catch {
    return null;
  }
}

function probeAppleMetal(totalRamBytes: number, freeRamBytes: number): HardwareProbeInput['appleMetal'] {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    return null;
  }
  const cpus = os.cpus();
  const chipName = cpus[0]?.model?.trim() || 'Apple Silicon (Metal)';
  return {
    chipName,
    unifiedMemoryTotalMB: Math.round(totalRamBytes / (1024 * 1024)),
    unifiedMemoryUsedMB: Math.round(Math.max(0, totalRamBytes - freeRamBytes) / (1024 * 1024)),
  };
}

let cachedMatrix: { report: HardwareMatrixReport; expiresAt: number } | null = null;

export async function detectHardwareMatrix(forceRefresh = false): Promise<HardwareMatrixReport> {
  if (!forceRefresh && cachedMatrix && Date.now() < cachedMatrix.expiresAt) {
    return cachedMatrix.report;
  }

  const cpus = os.cpus();
  const totalRamBytes = os.totalmem();
  const freeRamBytes = os.freemem();

  const [nvidia, amd, intel] = await Promise.all([probeNvidia(), probeAmd(), probeIntel()]);
  const appleMetal = probeAppleMetal(totalRamBytes, freeRamBytes);

  const report = buildHardwareMatrixFromProbes({
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpus[0]?.model?.trim() || 'Unknown CPU',
    cpuCores: Math.max(1, cpus.length),
    totalRamBytes,
    freeRamBytes,
    simdFeatures: detectCpuSimdFeatures(),
    nvidia,
    amd,
    intel,
    appleMetal,
  });

  cachedMatrix = { report, expiresAt: Date.now() + 10_000 };
  return report;
}
