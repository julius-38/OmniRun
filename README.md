# OmniRun

**OmniRun** is an independent, full-stack hybrid local + cloud LLM inference engine, OpenAI-compatible API server, and control plane built with Node.js, TypeScript, Express, Next.js (App Router), React, and Tailwind CSS.

It runs local GGUF models directly via `llama.cpp` (`llama-server`) with **zero Ollama daemon dependency**, optionally pairs with Google Gemini (`@google/genai`) for cloud reasoning, embeddings, and voice, and degrades gracefully across cloud sandboxes and 100% offline local environments.

---

## Runtime Modes

OmniRun detects its environment automatically at startup and adapts without crashing:

| Mode | Condition | Behavior |
| :--- | :--- | :--- |
| **Local Active** | `llama-server` found on `PATH` or `LLAMA_SERVER_BIN` | Full `llama-server` process management, Hugging Face GGUF downloads, `--mmproj` vision & `--embeddings` flags, zero-daemon Ollama blob scanning, live process logs, and hardware telemetry. |
| **Cloud Sandbox** | `llama-server` not installed | Displays setup guidance for local execution while routing chat, attachments, embeddings, and voice features to Gemini (when `GEMINI_API_KEY` is configured). |
| **Offline Local Mode (No API Key)** | `GEMINI_API_KEY` is missing or empty | Sets `cloudAvailable: false`, disables Cloud (Gemini) selectors in the UI, locks routing to **Local Only**, and uses browser-native Web Speech for voice features. |

---

## Core Capabilities

- **Declarative Configuration (`omnirun.yaml`)**: Auto-creates a default manifest on first boot and exposes `GET/PUT /api/config` alongside a dual-mode UI editor (Quick Controls + live-synced raw YAML).
- **Hybrid Smart Router (`/v1/chat/completions`, `/v1/embeddings`, `/v1/models`)**:
  - OpenAI-compatible JSON and SSE streaming endpoints.
  - Routes `auto` requests by estimated prompt token count (`max_local_tokens`), `complexity_triggers` (`architect`, `debug`, `refactor`, `prove`, `analyze`), and `fallback_on_local_error`.
  - Supports multimodal prompts (images, PDFs, code/text files) for both Gemini cloud models and local vision GGUFs configured with `--mmproj`.
- **Zero-Daemon Ollama Blob Scanner (`server/ollamaScanner.ts`)**: Scans `OLLAMA_MODELS`, `~/.ollama/models`, and `/usr/share/ollama/.ollama/models`, parses `manifests/registry.ollama.ai/` manifests, and resolves `application/vnd.ollama.image.model` digests directly to `blobs/sha256-*` files so existing Ollama models run natively in `llama-server` even when Ollama is stopped or uninstalled.
- **Hugging Face GGUF Browser & Cache Manager**: Search GGUF repositories (`GET /api/hf/search`), inspect quantizations and `--mmproj` projectors (`GET /api/hf/files`), stream downloads to `~/.omnirun/models`, view disk usage breakdowns, and delete unused cached files safely.
- **Voice Mode & Walking Anime Bot (`AnimeVoiceBot`)**:
  - Dedicated **Voice Bot** toggle + settings drawer in the chat toolbar and a **Microphone** button in the composer.
  - Hybrid speech pipeline using browser `SpeechRecognition` / `speechSynthesis` offline, or `gemini-3.5-transcribe` (`/api/voice/transcribe`) and `gemini-3.8-flash-lite-tts` (`/api/voice/tts`) when `GEMINI_API_KEY` is configured.
  - Interactive 2D articulated full-body anime canvas companion that walks along the bottom walkway (or roams freely / stays pinned / drags anywhere), reacts with speech bubbles and lip-sync, and accepts both spoken and typed prompts.
- **Developer Control Plane**: Split workspace featuring live chat with saved `localStorage` threads (`.md`/`.json` export), hardware telemetry (`CPU`, `RAM`, `nvidia-smi` GPU), collapsible `llama-server` stdout/stderr log console, and a 50-entry request telemetry log.

---

## Quick Start

### 1. Prerequisites

- **Node.js 20+** and `npm`
- **Optional (for Local Mode)**: Install [`llama.cpp`](https://github.com/ggml-org/llama.cpp) so `llama-server` is available on your `PATH` (or set `LLAMA_SERVER_BIN`):
  - **macOS (Homebrew)**: `brew install llama.cpp`
  - **Linux / Windows**: Download prebuilt binaries from `llama.cpp` releases or build from source and add `llama-server` to `PATH`.

### 2. Install & Configure

```bash
npm install
cp .env.example .env
```

Edit `.env` as needed:

```dotenv
# Optional: Enables Gemini cloud routing, embeddings, transcription, and TTS.
# Leave empty to run strictly in Offline Local Mode.
GEMINI_API_KEY=""

# Optional: Explicit path to the llama-server binary if not on PATH.
LLAMA_SERVER_BIN=""

# Optional: Custom path to existing Ollama model storage.
OLLAMA_MODELS=""

# Optional: Server port (defaults to 3000).
PORT=3000
```

### 3. Run the Server

Development mode (unified Express + Next.js server):

```bash
npm run dev
```

Production build and start:

```bash
npm run build
npm start
```

Open `http://localhost:3000` in your browser.

---

## OpenAI-Compatible Usage

Point any OpenAI SDK client or `curl` command at `http://localhost:3000/v1`:

```bash
# Hybrid Smart-Routed Chat Completion
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [
      { "role": "user", "content": "Explain KV caching in transformer inference." }
    ],
    "stream": true
  }'

# Embeddings (local llama-server --embeddings or gemini-embedding-2)
curl http://localhost:3000/v1/embeddings \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "input": "OmniRun hybrid inference"
  }'

# List Available Local, Ollama Blob, and Cloud Models
curl http://localhost:3000/v1/models
```

---

## Manifest Reference (`omnirun.yaml`)

OmniRun generates a default `omnirun.yaml` on startup if one does not exist:

```yaml
routing:
  default_mode: auto          # auto | local | cloud
  max_local_tokens: 4096
  complexity_triggers:
    - architect
    - debug
    - refactor
    - prove
    - analyze
  fallback_on_local_error: true
cloud:
  default_model: gemini-2.5-flash
  reasoning_model: gemini-2.5-pro
  temperature: 0.7
models:
  local-fast:
    repo: bartowski/Llama-3.2-3B-Instruct-GGUF
    file: Llama-3.2-3B-Instruct-Q4_K_M.gguf
    n_gpu_layers: -1
    ctx_size: 4096
    system_prompt: You are a fast, concise local AI assistant.
  local-coder:
    repo: Qwen/Qwen2.5-Coder-7B-Instruct-GGUF
    file: qwen2.5-coder-7b-instruct-q4_k_m.gguf
    n_gpu_layers: -1
    ctx_size: 8192
    system_prompt: You are an expert software engineer and systems architect.
```

Optional per-model fields in `omnirun.yaml`:
- `mmproj_file`: Multimodal vision projector `.gguf` filename in the same Hugging Face repository (passed to `llama-server --mmproj`).
- `embeddings`: Set `true` to launch `llama-server` with `--embeddings` for local `/v1/embeddings` requests.

---

## Project Structure

- `server.ts` — Express server entry point unifying control plane routes, `/v1/*` OpenAI routes, Next.js App Router handling, and `SIGINT`/`SIGTERM` child process cleanup.
- `server/config.ts` — `omnirun.yaml` schema validation, normalization, and live read/write persistence.
- `server/llamaManager.ts` — `llama-server` detection, Hugging Face `.gguf`/`--mmproj` streaming downloads, port allocation (`11500–11599`), process lifecycle, log ring buffer, and cache cleanup.
- `server/ollamaScanner.ts` — Zero-daemon Ollama manifest & `sha256-*` GGUF blob resolver.
- `server/hfSearch.ts` — Hugging Face Hub GGUF repository search and quantization file inspector.
- `server/router.ts` — OpenAI-compatible `/v1/chat/completions`, `/v1/embeddings`, and `/v1/models` smart router.
- `server/telemetry.ts` — Live CPU, memory, `nvidia-smi` GPU, disk storage, and request telemetry ring buffer.
- `server/voice.ts` — Server-side Gemini audio transcription and WAV speech synthesis (`v1beta`).
- `components/` — React dashboard modules (`OmniRunDashboard`, `ChatTester`, `AnimeVoiceBot`, `HardwareCards`, `ModelManager`, `HfModelBrowser`, `ProcessLogs`, `TelemetryLog`, `YamlConfigEditor`, `HeaderBar`).
- `lib/` — Shared TypeScript types (`lib/types.ts`) and browser voice/speech utilities (`lib/voice.ts`).
