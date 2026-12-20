# OmniRun Open Tools & Local ReAct Agent

Add an extensible **Open Tools** subsystem to OmniRun so local GGUF models (via a universal **ReAct** loop) and optional Gemini cloud models can look up live real-time data (weather, time, web search, URL fetch, RSS feeds, Playwright browser reading) and trigger physical/smart-home tasks (Home Assistant services and custom HTTP webhooks) with mandatory human confirmation before every tool execution.

---

## User Review & Critical Decisions

> [!IMPORTANT]
> The plan incorporates all four choices you confirmed in clarification, including adding **RSS feeds**, **Playwright browser automation**, and a **universal ReAct loop** tailored for local GGUF models.

- **Confirmed Decision 1 — Built-In Real-Time Data Tools**: Includes **Live Weather & World Time** (Open-Meteo, zero API key), **Live Web Search & URL Fetch**, **RSS / Atom Feed Reader** (`rss_read`), and **Playwright Headless Browser** (`playwright_browse`) for JavaScript-rendered pages and page interactions.
- **Confirmed Decision 2 — Physical Tasks & Custom Open Tools**: Includes **Home Assistant** integration (service calls + entity state inspection) and configurable **HTTP Webhooks** defined in `omnirun.yaml` and managed from the UI so any smart device, relay, or local service can be triggered.
- **Confirmed Decision 3 — Strict Confirmation Policy**: **Every tool call requires explicit user confirmation** before execution. Chat Studio and the Voice Bot pause on each proposed tool call and present an inline **Approve & Run / Deny** card showing the exact tool name and arguments.
- **Confirmed Decision 4 — Universal Local ReAct + Open-Tool Registry**: Uses a structured **ReAct (Thought → Action → Observation → Final Answer)** engine that works on any local `llama-server` GGUF or Ollama model (without depending on brittle model-specific function-calling templates), while also accepting native `function_call` / `tool_calls` when emitted.

---

## 1. Overview & Core Concept

- **What It Does**: Turns OmniRun from a pure text/vision chat runner into an interactive local agent platform. Users toggle **Open Tools** in Chat Studio (or configure them in the **Open Tools** manager & `omnirun.yaml`), ask questions requiring live facts or physical device actions, inspect every proposed tool invocation in real time, approve or deny each call with one click, and receive grounded final answers (plus optional spoken readback via the Anime Voice Bot).
- **Target Audience / Persona**: Self-hosted AI power users, developers, and home-lab / smart-home builders running local GGUF models who want real-time web/RSS/browser awareness and physical device control without surrendering safety or requiring cloud subscriptions.
- **Key Value**: Works 100% locally with `llama-server` and zero extra API keys (even Weather, Search, RSS, Playwright, and Home Assistant run directly from the user's machine), while keeping every external or physical action behind an explicit confirmation gate.

---

## 2. User Experience & Visual Design

### Key User Flows

1. **Enabling & Managing Open Tools**:
   - In **Chat Studio**, a compact toolbar button **Tools (`N` active)** opens an inline **Open Tools** panel (matching the existing `Voice Bot` and `/v1 API` drawers) where users can enable/disable built-in tools (`Weather & Time`, `Web Search & Fetch`, `RSS Reader`, `Playwright Browser`, `Home Assistant`) and any custom HTTP webhooks.
   - In the **System Inspector** (and **YAML Config** tab), a dedicated **Open Tools & Physical Tasks** section displays Playwright browser detection status, RSS feed presets, Home Assistant connection configuration (`baseUrl` + token status), and a lightweight creator/editor for custom HTTP webhook tools.
2. **Local ReAct Reasoning & Mandatory Confirmation Flow**:
   - User asks: *"Check today's Hacker News RSS feed and the weather in Tokyo, or turn on the office desk lamp."*
   - The local GGUF model (or Gemini) runs a ReAct step and emits a proposed tool action.
   - Streaming pauses cleanly and renders an inline **Tool Confirmation Card** inside the assistant turn showing:
     - Tool label, category (`Live Data` vs `Physical / Webhook`), and status (`Awaiting Confirmation`).
     - Human-readable argument summary (e.g., RSS feed URL, city name, Playwright target URL & action, or Home Assistant `light.turn_on` entity ID).
     - Two primary buttons: **Approve & Run** and **Deny**.
   - Clicking **Approve & Run** executes the tool on the OmniRun server, updates the card with the structured **Observation** preview (expandable raw JSON/text), and automatically continues the ReAct loop to the next step or final grounded answer.
   - Clicking **Deny** cancels execution, records `"Denied by user"` as the observation, and lets the model conclude safely.
3. **Voice Mode Integration**:
   - When speaking to the Anime Voice Bot, if a tool requires confirmation, the bot pauses in an attentive state with a speech-bubble prompt (*"Approve Weather lookup for Tokyo?"*) and displays the same **Approve & Run / Deny** action directly in the chat and voice overlay so hands-free safety is preserved.

### Visual Identity & Theme

- **Aesthetic Direction**: Executive Developer Studio — crisp single-elevation hairline surfaces, calm monospace metadata, zero decorative pills or glowing gradients, fully synchronized across **Obsidian Dark**, **Slate Light**, **Midnight Indigo**, and **Graphite Pro**.
- **Color Palette & Semantic Tokens**: Uses existing `--bg-surface`, `--bg-elevated`, `--bg-code`, `--border-subtle`, `--border-strong`, `--text-primary`, `--text-secondary`, `--accent`, and semantic status variables (`--status-cloud-*` for live data tools, `--status-warn-*` for pending confirmation / physical task warnings, `--status-local-*` for approved & completed observations, `--status-err-*` for denied or failed calls).
- **Typography & Component Styling**: `Plus Jakarta Sans` UI labels paired with `JetBrains Mono` (`tabular-nums`) for tool names, URLs, latency (`ms`), and JSON payloads; consistent `rounded-xl` cards and `rounded-lg` buttons with `whitespace-nowrap shrink-0` single-line controls.
- **Interactive Feedback & Motion**: Smooth `transition-colors` ($\le 200\text{ms}$), live spinner during active tool execution, expandable/collapsible ReAct trace steps (`Thought`, `Action`, `Observation`) so the final chat answer stays clean and readable.

---

## 3. Key Product Decisions & Trade-Offs

- **Decision 1 — Universal ReAct Prompt Loop + Native Parser for Local GGUF Models**:
  - *Chosen Approach*: Inject a compact, deterministic ReAct protocol (`Thought` / `Action` / `Action Input`) when tools are active, and parse both ReAct blocks and native OpenAI `tool_calls` / Gemini `function_call` outputs using a resilient JSON/key-value extractor.
  - *Why*: Most local GGUF quantizations (3B–14B Llama, Qwen, Mistral, Ollama blobs) either lack Jinja tool-calling templates in `llama-server` or emit slightly malformed JSON. A universal ReAct loop with tolerant parsing works reliably on *every* local model right away.
  - *Alternatives Considered*: Relying solely on `llama-server` `--jinja` native tool calling; rejected because it fails silently on many GGUF models and Ollama manifests.
- **Decision 2 — Playwright Browser Integration (`playwright-core` with Auto-Detection & Safe Fallback)**:
  - *Chosen Approach*: Use `playwright-core` to auto-detect an installed Chrome, Edge, or Playwright Chromium binary on the user's PC (supporting `navigate`, `extract_text`, `click`, `fill`, and `wait_for` steps with timeout caps). In Cloud Sandbox or machines without a local browser binary, detect availability cleanly, surface an exact one-line setup hint (`npx playwright install chromium` or Chrome path), and offer automatic fallback to clean HTTP text extraction when only reading a page.
  - *Why*: Avoids breaking `npm install` or Cloud Sandbox previews with 200MB browser downloads while giving full real Playwright browser automation locally on the user's PC.
  - *Alternatives Considered*: Bundling full `playwright` Chromium downloads into postinstall; rejected because it fails in restricted sandboxes and bloats initial setup.
- **Decision 3 — Physical Tasks via Home Assistant + Declarative `omnirun.yaml` Webhooks**:
  - *Chosen Approach*: Provide first-class `home_assistant_call` / `home_assistant_state` tools plus user-defined `webhook` tools stored in `omnirun.yaml` (supporting method, URL, headers/env-var token placeholders, and typed parameters), all gated behind mandatory per-call confirmation.
  - *Why*: Home Assistant and HTTP webhooks cover nearly all real-world physical hardware (lights, switches, climate, locks, ESPHome, MQTT bridges, robotics endpoints) without exposing raw arbitrary shell execution to LLM prompt injection.
  - *Alternatives Considered*: Arbitrary `bash`/`powershell` shell execution; rejected as unsafe for default agent exposure given the user's confirmation-focused safety selection.

---

## 4. Technical Architecture & Data Strategy

### Architecture & Component Diagram

```text
┌───────────────────────────────────────────────────────────────────────────┐
│                     OmniRun Control Plane UI (Browser)                    │
│                                                                           │
│  ┌──────────────────────────────┐   ┌──────────────────────────────────┐  │
│  │ Chat Studio & Anime VoiceBot │   │ Open Tools Drawer & Inspector    │  │
│  │  • Tools Selector Toggle     │   │  • Built-in Tools + Presets      │  │
│  │  • Multi-step ReAct Runner   │   │  • Playwright Binary Status      │  │
│  │  • Inline Approval Card      │   │  • Home Assistant & Webhook Form │  │
│  │    [Approve & Run] / [Deny]  │   │  • Syncs with omnirun.yaml       │  │
│  └──────────────┬───────────────┘   └────────────────┬─────────────────┘  │
└─────────────────┼────────────────────────────────────┼────────────────────┘
                  │ SSE ReAct Turn / Tool Execute      │ GET/PUT Config
                  ▼                                    ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                   Express Server & Hybrid Router                          │
│                                                                           │
│  ┌──────────────────────────────┐   ┌──────────────────────────────────┐  │
│  │ Tool Registry & Policy Gate  │   │ ReAct & Inference Router         │  │
│  │  • GET  /api/tools           │   │  • /v1/chat/completions          │  │
│  │  • POST /api/tools/execute   │   │    (local ReAct & Gemini tools)  │  │
│  │    (requires confirm=true)   │   │  • Tool telemetry & log tracing  │  │
│  └──────────────┬───────────────┘   └────────────────┬─────────────────┘  │
│                 │                                    │                    │
│  ┌──────────────┴────────────────────────────────────┴─────────────────┐  │
│  │                      Open Tools Execution Engine                    │  │
│  │                                                                     │  │
│  │  [Live Data Tools]                  [Physical & Browser Tools]      │  │
│  │   • weather_time  (Open-Meteo)       • playwright_browse (Chromium) │  │
│  │   • web_search    (DuckDuckGo)       • home_assistant   (REST API)  │  │
│  │   • fetch_url     (Readable text)    • custom_webhook   (YAML HTTP) │  │
│  │   • rss_read      (RSS/Atom XML)                                    │  │
│  └─────────────────────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────────────────────┘
```

### Data Model & State

- **Tool Configuration (`omnirun.yaml`)**: Extends `OmniRunConfig` with an optional `tools` section storing enabled built-ins, default RSS feeds, Home Assistant `base_url` / env-token reference (`HOME_ASSISTANT_TOKEN`), Playwright timeout/headless settings, and an array of custom `webhooks` (`id`, `name`, `description`, `method`, `url`, `headers`, `parameters`, `category: 'data' | 'physical'`).
- **Security & Secret Boundaries**:
  - Home Assistant and webhook secrets stay server-side (read from `process.env.HOME_ASSISTANT_TOKEN` or `${ENV_VAR}` placeholders in `omnirun.yaml` and masked in `/api/config` / `/api/tools` responses).
  - Public web tools (`web_search`, `fetch_url`, `rss_read`, `playwright_browse`) enforce `http:`/`https:` scheme checks and block cloud metadata (`169.254.169.254`), loopback, and private network ranges.
  - Physical/local integrations (`home_assistant` and explicit user-configured `webhooks` in `omnirun.yaml`) explicitly target user-configured endpoints and enforce `approved: true` confirmation plus Zod-style schema/type validation on every execution request.
- **Chat Transcript & ReAct Trace State**: Messages in `ChatTester` support an optional `toolSteps` array capturing `id`, `toolName`, `displayName`, `category`, `args`, `status` (`pending_approval` | `running` | `completed` | `denied` | `error`), `observation`, and `durationMs`, persisted inside existing `localStorage` threads and included cleanly in Markdown/JSON exports.

### Interactive Component & State Mapping

1. **Tool Selection & Registry Sync**: Toggling tools in the Chat Studio **Tools** drawer persists preferences in `localStorage` and sends active tool IDs with each chat turn; adding/editing Home Assistant settings or custom webhooks in the **Open Tools** inspector or **YAML Config** editor writes atomically to `omnirun.yaml` via `PUT /api/config` and refreshes `/api/tools`.
2. **Pause-and-Confirm Execution Loop**: When the model emits a ReAct `Action` (or `tool_calls`), the client stops the current generation turn, attaches a `pending_approval` step to the assistant message, and waits. Clicking **Approve & Run** sends `{ toolId, args, approved: true }` to `POST /api/tools/execute`, updates the step with the returned observation, appends the `Observation:` turn to the conversation context, and automatically triggers the next ReAct continuation turn (up to a configurable max-step cap of 5 to prevent infinite loops). Clicking **Deny** marks the step `denied` and continues once so the model acknowledges the refusal cleanly.
3. **Playwright & RSS Local Readiness**: `/api/tools` probes local browser availability (Chrome, Edge, or Playwright Chromium) without throwing errors, displays an accurate status indicator (`Ready` vs `Browser binary needed` with setup command) in the Open Tools panel, and lets users test any tool (Weather, RSS feed, Playwright URL, or Home Assistant ping) directly from the inspector.
