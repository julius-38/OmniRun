'use client';

import type { HardwareTelemetry } from '@/lib/types';

interface HardwareCardsProps {
  hardware: HardwareTelemetry | null;
}

function formatBytesToGB(bytes: number): string {
  return (bytes / (1024 * 1024 * 1024)).toFixed(1);
}

function formatFreeSpace(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1024) return `${(gb / 1024).toFixed(1)} TB`;
  return `${gb.toFixed(0)} GB`;
}

export function HardwareCards({ hardware }: HardwareCardsProps) {
  if (!hardware) {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {['CPU', 'System RAM', 'GPU VRAM'].map((label) => (
          <div
            key={label}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
          >
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {label}
            </div>
            <div className="mt-2.5 h-6 w-20 animate-pulse rounded bg-[var(--bg-hover)]" />
            <div className="mt-3 h-1.5 w-full rounded-full bg-[var(--bg-hover)]" />
          </div>
        ))}
      </div>
    );
  }

  const gpuPct =
    hardware.gpu.available && hardware.gpu.memoryTotalMB > 0
      ? Math.round((hardware.gpu.memoryUsedMB / hardware.gpu.memoryTotalMB) * 1000) / 10
      : 0;

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            CPU
          </span>
          <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
            {hardware.cpu.cores} cores
          </span>
        </div>
        <div className="mt-2 font-mono text-xl font-semibold text-[var(--text-primary)] tabular-nums">
          {hardware.cpu.usagePct.toFixed(1)}%
        </div>
        <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
          <div
            className="h-full rounded-full transition-all duration-300"
            style={{
              width: `${Math.min(100, Math.max(0, hardware.cpu.usagePct))}%`,
              backgroundColor: 'var(--accent)',
            }}
          />
        </div>
        <div className="mt-2.5 truncate font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
          Load {hardware.cpu.loadAvg1m.toFixed(2)}
        </div>
      </div>

      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            System RAM
          </span>
          <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
            {hardware.memory.usagePct.toFixed(0)}%
          </span>
        </div>
        <div className="mt-2 font-mono text-xl font-semibold text-[var(--text-primary)] tabular-nums">
          {formatBytesToGB(hardware.memory.usedBytes)} GB
        </div>
        <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
          <div
            className="h-full rounded-full transition-all duration-300"
            style={{
              width: `${Math.min(100, Math.max(0, hardware.memory.usagePct))}%`,
              backgroundColor: 'var(--status-cloud-text)',
            }}
          />
        </div>
        <div className="mt-2.5 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
          of {formatBytesToGB(hardware.memory.totalBytes)} GB total
        </div>
      </div>

      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            GPU VRAM
          </span>
          <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
            {hardware.gpu.available ? `${hardware.gpu.utilizationPct}% util` : 'Fallback'}
          </span>
        </div>
        {hardware.gpu.available ? (
          <>
            <div className="mt-2 font-mono text-xl font-semibold text-[var(--text-primary)] tabular-nums">
              {(hardware.gpu.memoryUsedMB / 1024).toFixed(1)} GB
            </div>
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${Math.min(100, Math.max(0, gpuPct))}%`,
                  backgroundColor: 'var(--status-local-text)',
                }}
              />
            </div>
            <div className="mt-2.5 truncate font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
              {hardware.gpu.name} · {(hardware.gpu.memoryTotalMB / 1024).toFixed(1)} GB
            </div>
          </>
        ) : (
          <>
            <div className="mt-2 text-base font-semibold text-[var(--text-primary)]">
              CPU / Unified
            </div>
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
              <div
                className="h-full w-0 rounded-full"
                style={{ backgroundColor: 'var(--status-local-text)' }}
              />
            </div>
            <div className="mt-2.5 text-[11px] text-[var(--text-muted)]">
              No NVIDIA GPU detected
            </div>
          </>
        )}
      </div>

      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Storage
          </span>
          <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
            {hardware.disk?.drives?.length ?? 0} drives
          </span>
        </div>
        {(hardware.disk?.drives ?? []).length > 0 ? (
          <div className="mt-2.5 space-y-2">
            {(hardware.disk?.drives ?? []).map((drive) => {
              const usedPct =
                drive.totalBytes > 0
                  ? Math.min(100, Math.max(0, ((drive.totalBytes - drive.freeBytes) / drive.totalBytes) * 100))
                  : 0;
              return (
                <div key={drive.path}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                      {drive.path}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                      {formatFreeSpace(drive.freeBytes)} free of {formatFreeSpace(drive.totalBytes)}
                    </span>
                  </div>
                  <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
                    <div
                      className="h-full rounded-full transition-all duration-300"
                      style={{ width: `${usedPct}%`, backgroundColor: 'var(--status-warn-text)' }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="mt-2 font-mono text-xl font-semibold text-[var(--text-primary)] tabular-nums">
            {hardware.disk ? `${formatFreeSpace(hardware.disk.freeBytes)} free` : '—'}
          </div>
        )}
      </div>
    </div>
  );
}
