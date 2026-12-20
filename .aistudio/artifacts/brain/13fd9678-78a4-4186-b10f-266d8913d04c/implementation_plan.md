# OmniRun Executive Studio UI, Multi-Theme System & Collapsible Panels

Elevate OmniRun into an executive-grade developer workspace with a live 4-theme switcher, independent collapsible controls for every side panel plus a one-click Focus Mode, and spacious, refined visual hierarchy—while keeping every existing local/cloud inference, multimodal, telemetry, and anime Voice Bot feature intact.

---

## User Review & Critical Decisions

> [!IMPORTANT]
> All choices confirmed in Phase 1 are locked into this plan. Click **Proceed** to begin the upgrade, or share any tweaks in chat.

- **Live Theme Switcher (Confirmed)**: Four curated, high-contrast studio themes switchable at any instant from the top header and persisted across reloads: **Obsidian Dark**, **Slate Light**, **Midnight Indigo**, and **Graphite Pro**.
- **Collapsible Side Panels & Focus Mode (Confirmed)**: Independent open/close controls for both the **Left Saved Threads** panel and the **Right System Inspector** (Hardware, Models, Process Logs, Telemetry), paired with a single **Focus Mode** toggle that hides all side panels at once to expand the Chat Studio cleanly and restores your previous panel layout when toggled off.
- **Visual Density & Executive Polish (Confirmed)**: Executive studio layout with generous outer/inner spacing, crisp single-elevation 1px hairline surfaces, quiet unboxed metadata separators, and refined section headers across every panel, modal, and overlay.

---

## 1. Overview & Core Concept

- **What It Does**: Overhauls OmniRun's presentation layer with a semantic design-token theme engine and flexible workspace panel chrome. Users can adapt the environment instantly between light and dark executive palettes, collapse the right-hand system inspector or left thread drawer independently, or enter full-width Focus Mode when concentrating on conversation, multimodal vision prompts, or Voice Bot sessions.
- **Target Audience / Persona**: Systems engineers, AI builders, and power users spending long daily sessions inside OmniRun who need both full operational observability (GPU/CPU, local GGUFs, Ollama blobs, process logs, YAML) and a clean, distraction-free workspace when chatting.
- **Key Value**: Delivers commercial-grade visual polish, effortless ergonomics across bright and dark rooms, and 100% feature parity with zero regressions.

---

## 2. User Experience & Visual Design

### Key User Flows

1. **Instant Live Theme Switching (Anytime, Persisted)**:
   - Clicking the **Theme** selector in the top bar opens a crisp, keyboard-accessible popover previewing all four themes with color swatches and active checkmarks.
   - Selecting any theme immediately updates the entire application—including scrollbars, chat bubbles, markdown code blocks, the Hugging Face GGUF browser modal, the dual-mode YAML Config editor, and the walking Anime Voice Bot's speech bubble—with zero flash or broken text contrast, and saves the choice in browser storage.
2. **Independent Side-Panel Collapse & Focus Mode**:
   - **Right System Inspector**: Toggleable from the top workspace controls or via a clean **Collapse** button in the inspector header. When closed, the Chat Studio smoothly expands to a comfortable centered executive measure (`max-w-[1160px]`) so reading long outputs and code blocks feels spacious and balanced.
   - **Left Saved Threads Drawer**: Independently toggleable inside the Chat Studio toolbar (and closable via its own header close button).
   - **Focus Mode Toggle (`Focus` button + `Ctrl/Cmd + \`)**: Closes all open side panels (left threads, right inspector, and collapsible utility drawers) in a single click; clicking again restores whichever panels were previously open.
3. **Executive Workspace Ergonomics (All Features Preserved)**:
   - Every capability remains one click away: Smart Router (`auto` / local GGUF / Ollama blobs / Gemini cloud), Photo & File uploads, Voice Bot toggle + composer microphone button, saved session threads + `.md`/`.json` export, Hugging Face GGUF browser, `--mmproj` vision & `--embeddings` badges, cache cleanup, live `llama-server` logs, and live YAML editor.

### Visual Identity & Theme System

- **Aesthetic Direction**: Refined Executive Studio—reminiscent of Linear, Raycast, and modern financial/infrastructure consoles, replacing crowded utility boxes with clear typographic hierarchy, balanced breathing room (`20px–24px` panel padding), and disciplined single-level 1px hairline borders.
- **Four Curated Semantic Palettes** (all meeting WCAG AA $\ge 4.5:1$ text contrast with semantic tokens—never CSS filter/inversion hacks):
  1. **Obsidian Dark** *(Default)*: Deep charcoal canvas (`#09090B`), structured slate surfaces (`#111114`), crisp `#1F1F26` hairline borders, `#FAFAFA` primary ink, `#6366F1` indigo focal accent.
  2. **Slate Light**: Soft architectural alabaster canvas (`#F6F7F9`), pure `#FFFFFF` elevated cards, `#E2E6EE` subtle borders, `#0F172A` high-contrast slate ink, `#4F46E5` deep indigo accent, tuned emerald/sky/amber status tints legible on light paper.
  3. **Midnight Indigo**: Deep atmospheric navy canvas (`#080C18`), rich indigo-slate panels (`#0F1629`), `#1E2A45` hairline borders, `#F1F5F9` crisp text, `#38BDF8` luminous azure accent.
  4. **Graphite Pro**: Warm neutral studio graphite canvas (`#121316`), satin gunmetal surfaces (`#1A1B1F`), `#2B2D33` crisp dividers, `#F4F4F5` clean ink, `#10B981` emerald precision accent.
- **Typography & Metadata Discipline**:
  - Preserves `Plus Jakarta Sans` (display & prose) paired with `JetBrains Mono` (`tabular-nums`) for all metrics, latency, token rates, ports, and code.
  - Converts noisy status clusters and secondary card labels into calm, scannable typography with subtle `·` separators, reserving bordered status indicators strictly for live runtime/routing states (`Local Active` / `Cloud Sandbox`, `Offline Local Mode`, `LOCAL` / `CLOUD`).
- **Interactive Feedback & Motion**: Smooth `150ms–200ms` compositor-only transitions (`opacity`, `transform`) when panels expand or drawers open; full `prefers-reduced-motion` support; clean focus rings on every control.

---

## 3. Key Product Decisions & Trade-Offs

- **Decision 1: Semantic CSS Custom Properties + Tailwind v4 `@custom-variant dark`**
  - *Chosen Approach*: Define a complete set of semantic theme variables (`--bg-canvas`, `--bg-surface`, `--bg-elevated`, `--bg-subtle`, `--bg-code`, `--border-subtle`, `--border-strong`, `--text-primary`, `--text-secondary`, `--text-muted`, `--accent`, and semantic status surface/ink pairs) switched via `data-theme` on `<html>` (alongside `.dark` / `color-scheme` sync for native inputs and scrollbars).
  - *Why*: Eliminates split-brain contrast bugs in Slate Light mode and allows adding or switching between all 4 themes cleanly with zero `!important` hacks or duplicated conditional class jungles.
  - *Alternatives Considered*: Scattering `dark:` utility overrides across 10+ components (cannot support 4 distinct themes cleanly) or global CSS inversion (destroys button contrast and media thumbnails).

- **Decision 2: Independent Panel State with Focus Mode Snapshot Memory**
  - *Chosen Approach*: Track `inspectorOpen` and `threadsOpen` independently in persisted workspace state; when the user toggles **Focus Mode**, snapshot the current open flags before collapsing all side panels so leaving Focus Mode restores the exact workspace layout they had.
  - *Why*: Matches power-user expectations in IDEs like VS Code and Linear—users can close just the right inspector, just the left threads, or collapse everything at once without losing their setup.
  - *Alternatives Considered*: A single boolean hiding both panels simultaneously (too rigid when users want threads open without telemetry).

- **Decision 3: Zero Feature Removal & Complete Parity Across All Views**
  - *Chosen Approach*: Audit and restyle every component—Chat Studio, Saved Threads, Voice Settings, Anime Voice Bot bubble, Hardware Cards, Model Manager, Hugging Face Browser modal, Process Logs, Telemetry Log, and YAML Config Editor—against the unified semantic tokens while keeping every backend call and handler untouched.
  - *Why*: Ensures Slate Light and every dark theme look equally finished in every modal, dropdown, and drawer with zero leftover hardcoded dark panels.

---

## 4. Technical Architecture & Data Strategy *(Technical Reference)*

### Architecture & Component Hierarchy

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                   Root Theme & Workspace Layout Shell                      │
│   · Semantic CSS Theme Variables ([data-theme="obsidian|slate-light|..."]) │
│   · Persisted Theme + Panel Visibility Store (localStorage)                │
└───────────────────────────────┬────────────────────────────────────────────┘
                                │
        ┌───────────────────────┴────────────────────────┐
        ▼                                                ▼
┌──────────────────────────────┐        ┌────────────────────────────────────┐
│ Executive Top Header Bar     │        │ Workspace Body (Dashboard / YAML)  │
│ · Brand + Live Runtime State │        │                                    │
│ · Dashboard / YAML Switcher  │        │ ┌──────────────┐ ┌───────────────┐ │
│ · Inspector & Focus Toggles  │        │ │ Chat Studio  │ │ System        │ │
│ · 4-Theme Switcher Popover   │        │ │ · Threads    │ │ Inspector     │ │
└──────────────────────────────┘        │ │   (Toggle)   │ │ (Collapsible) │ │
                                        │ │ · Transcript │ │ · Hardware    │ │
                                        │ │ · Multimodal │ │ · Models & HF │ │
                                        │ │ · Voice Bot  │ │ · Logs & Tele │ │
                                        │ └──────────────┘ └───────────────┘ │
                                        └────────────────────────────────────┘
                                                          │
                                        ┌─────────────────┴──────────────────┐
                                        │ Overlay Layer (Theme-Synchronized) │
                                        │ · Hugging Face GGUF Browser Modal  │
                                        │ · Walking Full-Body Anime VoiceBot │
                                        └────────────────────────────────────┘
```

### Data Model & State

- **Theme Store (`omnirun.ui.theme.v1` in `localStorage`)**:
  - `themeId`: `'obsidian' | 'slate-light' | 'midnight-indigo' | 'graphite-pro'`
  - Applies `document.documentElement.dataset.theme`, toggles `.dark` class (off for `slate-light`, on for dark studio themes), and sets `color-scheme` so native `<select>` menus and scrollbars match automatically.
- **Panel Layout Store (`omnirun.ui.layout.v1` in `localStorage`)**:
  - `inspectorOpen` (`boolean`, default `true`)
  - `threadsOpen` (`boolean`, default `false`)
  - `focusMode` (`boolean`, default `false`) + `preFocusSnapshot` (`{ inspectorOpen, threadsOpen }`)

### Interactive Component & State Mapping

- **Theme Switcher Popover**: Clicking the theme button opens a clean 4-item palette menu with live preview dots; clicking any item updates state, persists to `localStorage`, updates `<html>` attributes immediately, and closes the popover on selection, outside click, or `Escape`.
- **Panel Collapse Controls & Focus Mode**:
  - Header **Inspector** toggle button + inline **Hide Panel** icon button inside the right inspector toggle `inspectorOpen` independently; when closed, the Dashboard grid switches smoothly from a 12-column split (`7/5`) to a single expanded centered column (`max-w-[1160px]`).
  - Chat toolbar **Threads** button + inline **Close** button inside the Threads drawer toggle `threadsOpen` independently.
  - Header **Focus** button (and `Ctrl/Cmd + \`) collapses all side panels at once (and closes secondary drawers like `/v1 API`, System Prompt, and Voice Settings) when entering Focus Mode, and restores the snapshot when exiting.
- **Full-Coverage Semantic Styling**: Every panel, button, input, `<select>`, code block, status indicator, Hugging Face modal, YAML editor, and Anime Voice Bot bubble reads from the semantic CSS tokens so switching between Obsidian Dark, Slate Light, Midnight Indigo, and Graphite Pro updates 100% of the UI instantaneously with crisp readability.
