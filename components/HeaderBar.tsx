'use client';

import {
  Activity,
  BookOpen,
  Check,
  ChevronDown,
  Cpu,
  FileCode2,
  FlaskConical,
  Gauge,
  Hammer,
  LayoutDashboard,
  Lock,
  LogOut,
  Maximize2,
  Minimize2,
  Palette,
  PanelRightClose,
  PanelRightOpen,
  Shield,
  Terminal,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  getThemeDefinition,
  OMNIRUN_THEMES,
  type OmniRunThemeId,
} from '@/lib/theme';
import type { RuntimeMode, SecurityUserView } from '@/lib/types';

export type ActiveTab =
  | 'dashboard'
  | 'knowledge'
  | 'benchmark'
  | 'train'
  | 'build'
  | 'ops'
  | 'yaml'
  | 'security';

interface HeaderBarProps {
  runtimeMode: RuntimeMode;
  cloudAvailable: boolean;
  activeTab: ActiveTab;
  onTabChange: (tab: ActiveTab) => void;
  themeId: OmniRunThemeId;
  onThemeChange: (id: OmniRunThemeId) => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  focusMode: boolean;
  onToggleFocusMode: () => void;
  currentUser: SecurityUserView | null;
  onSignOut: () => void;
}

export function HeaderBar({
  runtimeMode,
  cloudAvailable,
  activeTab,
  onTabChange,
  themeId,
  onThemeChange,
  inspectorOpen,
  onToggleInspector,
  focusMode,
  onToggleFocusMode,
  currentUser,
  onSignOut,
}: HeaderBarProps) {
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const isLocal = runtimeMode === 'local';
  const activeTheme = getThemeDefinition(themeId);

  useEffect(() => {
    if (!themeMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setThemeMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setThemeMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [themeMenuOpen]);

  return (
    <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--bg-header)] backdrop-blur-md transition-colors duration-200">
      <div className="mx-auto flex h-16 max-w-[1680px] items-center justify-between gap-4 px-5 sm:px-7">
        {/* Zone 1: Brand & Live Runtime State */}
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="flex items-center gap-2.5 shrink-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--accent)]">
              <Terminal className="h-4 w-4" />
            </div>
            <span className="text-base font-semibold tracking-tight text-[var(--text-primary)] whitespace-nowrap shrink-0">
              OmniRun
            </span>
          </div>

          <div className="hidden sm:flex items-center gap-2 border-l border-[var(--border-subtle)] pl-3.5 overflow-x-auto">
            <span
              className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0"
              style={{
                backgroundColor: isLocal
                  ? 'var(--status-local-bg)'
                  : 'var(--status-warn-bg)',
                borderColor: isLocal
                  ? 'var(--status-local-border)'
                  : 'var(--status-warn-border)',
                color: isLocal
                  ? 'var(--status-local-text)'
                  : 'var(--status-warn-text)',
              }}
            >
              <Cpu className="h-3.5 w-3.5 shrink-0" />
              {isLocal ? 'Local Active' : 'Cloud Sandbox'}
            </span>

            {!cloudAvailable && (
              <span
                className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0"
                style={{
                  backgroundColor: 'var(--status-warn-bg)',
                  borderColor: 'var(--status-warn-border)',
                  color: 'var(--status-warn-text)',
                }}
              >
                <Lock className="h-3.5 w-3.5 shrink-0" />
                Offline Local Mode (No API Key)
              </span>
            )}
          </div>
        </div>

        {/* Zone 2: Primary View Switcher */}
        <nav
          aria-label="Primary workspace views"
          className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1 shrink-0"
        >
          <button
            type="button"
            onClick={() => onTabChange('dashboard')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
              activeTab === 'dashboard'
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <LayoutDashboard className="h-3.5 w-3.5 shrink-0" />
            Workspace
          </button>
          <button
            type="button"
            onClick={() => onTabChange('knowledge')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
              activeTab === 'knowledge'
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <BookOpen className="h-3.5 w-3.5 shrink-0" />
            Knowledge
          </button>
          <button
            type="button"
            onClick={() => onTabChange('benchmark')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
              activeTab === 'benchmark'
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Gauge className="h-3.5 w-3.5 shrink-0" />
            Benchmark
          </button>
          <button
            type="button"
            onClick={() => onTabChange('train')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
              activeTab === 'train'
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <FlaskConical className="h-3.5 w-3.5 shrink-0" />
            Train
          </button>
          <button
            type="button"
            onClick={() => onTabChange('build')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
              activeTab === 'build'
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Hammer className="h-3.5 w-3.5 shrink-0" />
            Build
          </button>
          <button
            type="button"
            onClick={() => onTabChange('ops')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
              activeTab === 'ops'
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Activity className="h-3.5 w-3.5 shrink-0" />
            Ops
          </button>
          <button
            type="button"
            onClick={() => onTabChange('yaml')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
              activeTab === 'yaml'
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <FileCode2 className="h-3.5 w-3.5 shrink-0" />
            YAML Config
          </button>
          <button
            type="button"
            onClick={() => onTabChange('security')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
              activeTab === 'security'
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                : 'border border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Shield className="h-3.5 w-3.5 shrink-0" />
            Security
          </button>
        </nav>

        {/* Zone 3: Panel Controls & Live Theme Switcher */}
        <div className="flex items-center gap-2 shrink-0">
          {activeTab === 'dashboard' && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onToggleInspector}
                title={
                  inspectorOpen
                    ? 'Close right system inspector panel'
                    : 'Open right system inspector panel'
                }
                aria-label={
                  inspectorOpen
                    ? 'Close right system inspector panel'
                    : 'Open right system inspector panel'
                }
                aria-pressed={inspectorOpen}
                className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
                  inspectorOpen
                    ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                }`}
              >
                {inspectorOpen ? (
                  <PanelRightClose className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <PanelRightOpen className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="hidden md:inline">
                  {inspectorOpen ? 'Hide Inspector' : 'Inspector'}
                </span>
              </button>

              <button
                type="button"
                onClick={onToggleFocusMode}
                title={
                  focusMode
                    ? 'Exit Focus Mode and restore side panels (Ctrl/Cmd + \\)'
                    : 'Close all side panels for Focus Mode (Ctrl/Cmd + \\)'
                }
                aria-label={focusMode ? 'Exit Focus Mode' : 'Enter Focus Mode'}
                aria-pressed={focusMode}
                className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
                  focusMode
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                }`}
              >
                {focusMode ? (
                  <Minimize2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="hidden lg:inline">
                  {focusMode ? 'Exit Focus' : 'Focus'}
                </span>
              </button>
            </div>
          )}

          {/* Theme Studio Popover */}
          <div ref={menuRef} className="relative">
            <button
              type="button"
              onClick={() => setThemeMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={themeMenuOpen}
              title="Switch Studio Theme"
              className="inline-flex h-9 items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
            >
              <Palette className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />
              <span className="hidden sm:inline">{activeTheme.name}</span>
              <span
                aria-hidden="true"
                className="flex items-center -space-x-1"
              >
                <span
                  className="h-2.5 w-2.5 rounded-full border border-black/20"
                  style={{ backgroundColor: activeTheme.swatches[0] }}
                />
                <span
                  className="h-2.5 w-2.5 rounded-full border border-black/20"
                  style={{ backgroundColor: activeTheme.swatches[2] }}
                />
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-150 ${
                  themeMenuOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {themeMenuOpen && (
              <div
                role="menu"
                aria-label="Studio theme presets"
                style={{ boxShadow: 'var(--shadow-popover)' }}
                className="absolute right-0 mt-2 w-72 overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 z-50"
              >
                <div className="px-2.5 py-2 border-b border-[var(--border-subtle)] mb-1">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    Appearance Theme
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    Switch workspace palette anytime
                  </div>
                </div>

                <div className="space-y-0.5">
                  {OMNIRUN_THEMES.map((theme) => {
                    const selected = theme.id === themeId;
                    return (
                      <button
                        key={theme.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        onClick={() => {
                          onThemeChange(theme.id);
                          setThemeMenuOpen(false);
                        }}
                        className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors ${
                          selected
                            ? 'bg-[var(--accent-soft)] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-strong)] overflow-hidden">
                            <span
                              className="h-full w-1/2"
                              style={{ backgroundColor: theme.swatches[0] }}
                            />
                            <span
                              className="h-full w-1/2 flex flex-col"
                            >
                              <span
                                className="h-1/2 w-full"
                                style={{ backgroundColor: theme.swatches[1] }}
                              />
                              <span
                                className="h-1/2 w-full"
                                style={{ backgroundColor: theme.swatches[2] }}
                              />
                            </span>
                          </span>
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-[var(--text-primary)] truncate">
                              {theme.name}
                            </div>
                            <div className="text-[11px] text-[var(--text-muted)] truncate">
                              {theme.subtitle}
                            </div>
                          </div>
                        </div>

                        {selected && (
                          <Check className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {currentUser && (
            <div className="flex items-center gap-1.5 border-l border-[var(--border-subtle)] pl-2">
              <button
                type="button"
                onClick={() => onTabChange('security')}
                title={`Signed in as ${currentUser.username} (${currentUser.role})`}
                className="hidden xl:inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <span className="font-mono font-medium text-[var(--text-primary)]">
                  {currentUser.username}
                </span>
                <span className="text-[10px] uppercase font-semibold text-[var(--accent-ink)]">
                  {currentUser.role}
                </span>
              </button>
              <button
                type="button"
                onClick={onSignOut}
                title="Sign out"
                aria-label="Sign out"
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <LogOut className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden 2xl:inline">Sign Out</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
