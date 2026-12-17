export type OmniRunThemeId =
  | 'obsidian'
  | 'slate-light'
  | 'midnight-indigo'
  | 'graphite-pro';

export interface ThemeDefinition {
  id: OmniRunThemeId;
  name: string;
  subtitle: string;
  isDark: boolean;
  swatches: [string, string, string]; // canvas, surface, accent
}

export const THEME_STORAGE_KEY = 'omnirun.ui.theme.v1';
export const LAYOUT_STORAGE_KEY = 'omnirun.ui.layout.v1';

export const OMNIRUN_THEMES: ThemeDefinition[] = [
  {
    id: 'obsidian',
    name: 'Obsidian Dark',
    subtitle: 'Crisp carbon canvas with indigo accents',
    isDark: true,
    swatches: ['#09090B', '#141419', '#6366F1'],
  },
  {
    id: 'slate-light',
    name: 'Slate Light',
    subtitle: 'Architectural daylight paper with high contrast',
    isDark: false,
    swatches: ['#F6F7F9', '#FFFFFF', '#4F46E5'],
  },
  {
    id: 'midnight-indigo',
    name: 'Midnight Indigo',
    subtitle: 'Deep atmospheric navy with azure telemetry',
    isDark: true,
    swatches: ['#070B16', '#10182C', '#38BDF8'],
  },
  {
    id: 'graphite-pro',
    name: 'Graphite Pro',
    subtitle: 'Satin studio gunmetal with emerald precision',
    isDark: true,
    swatches: ['#111215', '#1A1C21', '#10B981'],
  },
];

export function isValidThemeId(val: unknown): val is OmniRunThemeId {
  return (
    val === 'obsidian' ||
    val === 'slate-light' ||
    val === 'midnight-indigo' ||
    val === 'graphite-pro'
  );
}

export function getThemeDefinition(id: OmniRunThemeId): ThemeDefinition {
  return OMNIRUN_THEMES.find((t) => t.id === id) ?? OMNIRUN_THEMES[0];
}

export function applyThemeToDocument(themeId: OmniRunThemeId): void {
  if (typeof document === 'undefined') return;
  const def = getThemeDefinition(themeId);
  const root = document.documentElement;
  root.dataset.theme = def.id;
  if (def.isDark) {
    root.classList.add('dark');
    root.style.colorScheme = 'dark';
  } else {
    root.classList.remove('dark');
    root.style.colorScheme = 'light';
  }
}

export function loadStoredTheme(): OmniRunThemeId {
  if (typeof window === 'undefined') return 'obsidian';
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isValidThemeId(raw) ? raw : 'obsidian';
  } catch {
    return 'obsidian';
  }
}

export function saveStoredTheme(themeId: OmniRunThemeId): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, themeId);
  } catch {
    // ignore storage errors
  }
}

export interface WorkspaceLayoutPrefs {
  inspectorOpen: boolean;
  threadsOpen: boolean;
  focusMode: boolean;
}

export const DEFAULT_LAYOUT_PREFS: WorkspaceLayoutPrefs = {
  inspectorOpen: true,
  threadsOpen: false,
  focusMode: false,
};

export function loadStoredLayout(): WorkspaceLayoutPrefs {
  if (typeof window === 'undefined') return DEFAULT_LAYOUT_PREFS;
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return DEFAULT_LAYOUT_PREFS;
    const parsed = JSON.parse(raw) as Partial<WorkspaceLayoutPrefs>;
    const focusMode = Boolean(parsed.focusMode);
    return {
      inspectorOpen: focusMode
        ? false
        : typeof parsed.inspectorOpen === 'boolean'
          ? parsed.inspectorOpen
          : true,
      threadsOpen: focusMode
        ? false
        : typeof parsed.threadsOpen === 'boolean'
          ? parsed.threadsOpen
          : false,
      focusMode,
    };
  } catch {
    return DEFAULT_LAYOUT_PREFS;
  }
}

export function saveStoredLayout(prefs: WorkspaceLayoutPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}
