'use client';

import { Cpu, FileCode2, LayoutDashboard, Lock, Terminal } from 'lucide-react';
import type { RuntimeMode } from '@/lib/types';

export type ActiveTab = 'dashboard' | 'yaml';

interface HeaderBarProps {
  runtimeMode: RuntimeMode;
  cloudAvailable: boolean;
  activeTab: ActiveTab;
  onTabChange: (tab: ActiveTab) => void;
}

export function HeaderBar({
  runtimeMode,
  cloudAvailable,
  activeTab,
  onTabChange,
}: HeaderBarProps) {
  const isLocal = runtimeMode === 'local';

  return (
    <header className="sticky top-0 z-30 border-b border-[#1E1E24] bg-[#09090B]/95 backdrop-blur-sm">
      <div className="mx-auto flex h-14 max-w-[1600px] items-center justify-between gap-4 px-4 sm:px-6">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[#27272F] bg-[#111114] text-[#6366F1]">
            <Terminal className="h-4 w-4" />
          </div>
          <span className="text-base font-semibold tracking-tight text-[#FAFAFA] whitespace-nowrap shrink-0">
            OmniRun
          </span>

          <div className="flex items-center gap-1.5 pl-2 border-l border-[#1E1E24] overflow-x-auto">
            <span
              className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-xs font-medium whitespace-nowrap shrink-0 ${
                isLocal
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                  : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
              }`}
            >
              <Cpu className="h-3 w-3 shrink-0" />
              {isLocal ? 'Local Active' : 'Cloud Sandbox'}
            </span>

            {!cloudAvailable && (
              <span className="inline-flex items-center gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-300 whitespace-nowrap shrink-0">
                <Lock className="h-3 w-3 shrink-0" />
                Offline Local Mode (No API Key)
              </span>
            )}
          </div>
        </div>

        <nav
          aria-label="Primary sections"
          className="flex items-center gap-1 rounded-md border border-[#1E1E24] bg-[#111114] p-0.5 shrink-0"
        >
          <button
            type="button"
            onClick={() => onTabChange('dashboard')}
            className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#6366F1] ${
              activeTab === 'dashboard'
                ? 'bg-[#1D1D24] text-[#FAFAFA]'
                : 'text-[#A1A1AA] hover:text-[#FAFAFA]'
            }`}
          >
            <LayoutDashboard className="h-3.5 w-3.5 shrink-0" />
            Dashboard
          </button>
          <button
            type="button"
            onClick={() => onTabChange('yaml')}
            className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#6366F1] ${
              activeTab === 'yaml'
                ? 'bg-[#1D1D24] text-[#FAFAFA]'
                : 'text-[#A1A1AA] hover:text-[#FAFAFA]'
            }`}
          >
            <FileCode2 className="h-3.5 w-3.5 shrink-0" />
            YAML Config
          </button>
        </nav>
      </div>
    </header>
  );
}
