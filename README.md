# OmniRun

**OmniRun** is a self-hosted, all-in-one local AI control plane: run GGUF models on your own PC with **no cloud API and no subscription**, through a full web dashboard with chat, voice, model management, and an OpenAI-compatible API server.

It runs local GGUF models directly via **llama.cpp (`llama-server`)**, reads your existing **Ollama models without the Ollama app even running**, and works 100% offline. Cloud (Gemini) support exists but is optional — if you don't set an API key, OmniRun locks itself to Local Only mode and everything still works.

---

## Demo videos — see it in action

Short screen recordings of OmniRun running locally (all-local, no cloud API):

| Demo | Length | What it shows |
|------|--------|---------------|
| [Quick test](demo/omnirun-quick-test.mp4) | ~4 sec | Quick functionality check |
| [Usage demo](demo/omnirun-usage-demo.mp4) | ~29 sec | Using the dashboard in a normal session |
| [Model testing](demo/omnirun-model-testing.mp4) | ~27 sec | Testing local model runs |

> Tip: on GitHub, click a link and the MP4 opens with a built-in player — no download needed.

## What you need to add to your PC (checklist)

| # | Component | Required? | Where to get it |
|---|-----------|-----------|-----------------|
| 1 | **Node.js 20+** (includes npm) | ✅ Required | https://nodejs.org (LTS version) |
| 2 | **llama.cpp `llama-server`** | ✅ Required for local AI | https://github.com/ggml-org/llama.cpp/releases (see install help below) |
| 3 | **Ollama models** (any GGUFs you already have) | ⭕ Optional | https://ollama.com — OmniRun reads them straight from disk, **no Ollama daemon needed** |
| 4 | **Gemini API key** | ❌ Not needed | Only if you *want* cloud fallback. Leave empty = 100% offline |

**Nothing else.** Voice mode uses your browser's built-in speech engine (no downloads), and hardware detection is automatic — OmniRun detects your CPU, RAM, and GPU by itself.

---

## Hardware guide

| Your PC | What you can run |
|---------|-------------------|
| No GPU (CPU only) | 0.5B–3B models run fine, larger ones run slowly |
| 6–8 GB VRAM | 7–8B models at Q4 (~5 GB files) |
| 12 GB VRAM (e.g. RTX 4070 Ti) | 12–14B models at Q5 (~9 GB files) |
| 16–24 GB VRAM | 24–35B models at Q4 |

- **RAM:** 16 GB recommended (8 GB minimum)
- **Disk:** models are 1–40 GB each, so keep free space on an SSD
- **CPU:** any modern x86-64 with AVX2

---

## Installing llama-server (the only real "install")

llama.cpp publishes ready-to-run binaries. Pick the one matching your system:

1. Go to https://github.com/ggml-org/llama.cpp/releases
2. Download the archive for your platform:
   - **Windows + NVIDIA GPU:** `llama-<version>-bin-win-cuda-x64.zip`
   - **Windows, CPU only:** `llama-<version>-bin-win-cpu-x64.zip`
   - **macOS:** `llama-<version>-bin-macos-arm64.zip` (Apple Silicon)
   - **Linux:** the `linux` build matching your GPU/CPU
3. Extract it anywhere (e.g. `C:\llama` or `~/llama`)
4. **Either** add the extracted folder to your PATH, **or** tell OmniRun where it is with `LLAMA_SERVER_BIN` (shown below)

> Tip: if you already run **Ollama**, a llama-server binary is often already on your disk from other tools — OmniRun can point at any `llama-server` executable.

---

## Quick start

```bash
npm install
npm run build
```

> **Note for npm 11+ users:** after `npm install`, approve the two native helper packages (one-time):
> ```bash
> npm install-scripts approve esbuild @tailwindcss/oxide
> npm install
> ```

### Windows — create `Start OmniRun.bat` next to package.json

Environment variables are **not** read from a `.env` file — set them in the launcher:

```bat
@echo off
cd /d "%~dp0"
set "GEMINI_API_KEY="
set "LLAMA_SERVER_BIN=C:\llama\llama-server.exe"
set "OLLAMA_MODELS=C:\Users\%USERNAME%\.ollama\models"
set "PORT=3000"
set "NODE_ENV=production"
npx tsx server.ts
```

- Set `LLAMA_SERVER_BIN` to your extracted `llama-server.exe`
- Set `OLLAMA_MODELS` only if your models live in a custom folder (like `D:\MyModels`)
- Keep `GEMINI_API_KEY` **empty** to stay 100% local

Then double-click the `.bat`. Open **http://localhost:3000**.

### macOS / Linux

```bash
export LLAMA_SERVER_BIN=~/llama/llama-server   # path to your binary
export NODE_ENV=production
npx tsx server.ts
```

Open **http://localhost:3000**.

> Dev mode (no build step, slower pages): `npm run dev`

---

## Runtime modes (automatic)

| Mode | Condition | Behavior |
|------|-----------|----------|
| **Local Active** | `llama-server` found (PATH or `LLAMA_SERVER_BIN`) | Full local inference, Ollama blob scanning, HF model browser, telemetry |
| **Offline Local (no API key)** | `GEMINI_API_KEY` empty | Cloud features disabled, routing locked to Local Only, browser voice |
| **Cloud Sandbox** | no `llama-server` installed | Chat/voice route to Gemini if you set a key; otherwise shows setup help |

You should land in **Local Active + Offline** — the fully private combo.

## Using your Ollama models (zero daemon)

OmniRun scans your Ollama model storage and runs the GGUF blobs directly in llama-server — **Ollama can be closed or uninstalled**. Default scan locations:

- `~/.ollama/models` (Windows: `C:\Users\<you>\.ollama\models`)
- anywhere you point `OLLAMA_MODELS`

All discovered models appear in the UI and in `/v1/models` as `ollama/<name>:<tag>`.

## Voice mode

Works out of the box with **zero extra installs**:

- Microphone → your browser's speech recognition → OmniRun
- OmniRun → your browser's speech synthesis → speakers
- Includes the animated walking anime companion with lip-sync

(Optional: set `GEMINI_API_KEY` to swap in cloud-grade transcription/TTS.)

## Tools (built-in, local, no API keys)

The dashboard has a **Tools** panel where you (or the model via the OpenAI API) can run:

| Tool | What it does | Needs anything? |
|------|--------------|------------------|
| `weather_time` | Live weather + local time for any city (Open-Meteo) | Nothing — free, no key |
| `web_search` | Live web search (DuckDuckGo) | Nothing — free, no key |
| `fetch_url` | Fetch a public page and extract clean text | Nothing |
| `rss_read` | Read RSS/Atom feeds (with presets) | Nothing |
| `playwright_browse` | Headless local browser: read pages, extract tables, screenshots, click/fill | Auto-detects local Chrome/Edge/Chromium; falls back to plain HTTP read |
| `home_assistant` | Smart-home entity control | Only if you use Home Assistant |

Every tool run requires an explicit confirmation in the UI (`approved: true` on `/api/tools/execute`) — nothing runs without you clicking allow.

### Hooking up your own local tools (webhooks)

Add any local HTTP service as a tool under `tools.webhooks` in `omnirun.yaml` — for example hooking the INSA fact brain, the Xerj local search index, or a local image server:

```yaml
tools:
  webhooks:
    - id: ask_insa
      name: Ask INSA Brain
      description: Ask your local INSA fact brain a question.
      category: data
      method: POST
      url: http://localhost:8900/query
      body_template: '{"text": "{{text}}"}'
      parameters:
        - name: text
          type: string
          required: true
          description: The question to ask
```

GET webhooks pass the arguments as query params, POST/PUT webhooks interpolate `{{arg}}` into `body_template`. Header values may reference environment variables with `${VAR_NAME}` (e.g. tokens). Webhooks to `localhost` are allowed — public web tools are restricted to public URLs only.

## OpenAI-compatible API

Point any OpenAI SDK or tool at `http://localhost:3000/v1`:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello!"}],"stream":true}'

curl http://localhost:3000/v1/models
```

## Configuration (`omnirun.yaml`)

Auto-created on first boot; edit it live from the UI (Quick Controls or raw YAML). Per-model options include `n_gpu_layers`, `ctx_size`, `system_prompt`, `mmproj_file` (vision), and `embeddings: true` for embedding models.

```yaml
routing:
  default_mode: auto          # auto | local | cloud
  max_local_tokens: 4096
  fallback_on_local_error: true
models:
  local-fast:
    repo: bartowski/Llama-3.2-3B-Instruct-GGUF
    file: Llama-3.2-3B-Instruct-Q4_K_M.gguf
    n_gpu_layers: -1
    ctx_size: 4096
```

## Troubleshooting

- **"Cloud Sandbox mode"** → `llama-server` wasn't found. Check `LLAMA_SERVER_BIN` points to the real `llama-server(.exe)` file.
- **CSS missing / styles broken** → the tailwind native package didn't install. Run `npm install-scripts approve @tailwindcss/oxide` then `npm install`.
- **`npx tsx` fails to start** → approve esbuild: `npm install-scripts approve esbuild`, then `npm install`.
- **Ollama models not listed** → set `OLLAMA_MODELS` to the folder that contains `manifests/` and `blobs/`.
- **Port already in use** → change `PORT` (e.g. 3001).

## Project structure

- `server.ts` — Express entry: control plane + OpenAI `/v1` routes + Next.js
- `server/llamaManager.ts` — llama-server process lifecycle, HF downloads
- `server/ollamaScanner.ts` — zero-daemon Ollama blob resolver
- `server/router.ts` — smart hybrid router
- `server/telemetry.ts` — CPU / RAM / GPU / disk telemetry
- `server/voice.ts`, `lib/voice.ts` — voice pipeline
- `components/` — dashboard, chat, anime bot, model & config UIs
