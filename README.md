# OmniRun

OmniRun is a self-hosted, local AI control plane for running GGUF models on your own computer. It provides a web dashboard for chat, voice, model management, and an OpenAI-compatible API, powered by `llama-server` from llama.cpp.

It can also discover existing Ollama GGUF blobs without running an Ollama daemon, and optionally use Gemini as a cloud fallback.

## Features

- Chat and voice interfaces
- Direct local GGUF inference through llama.cpp
- Automatic discovery of local Ollama models
- Hugging Face GGUF model search and downloads
- CPU, RAM, GPU, and disk telemetry
- OpenAI-compatible `/v1` API
- Optional Gemini cloud inference and fallback
- Live `omnirun.yaml` configuration from the dashboard

## Requirements

| Component | Local inference | Cloud inference |
| --- | --- | --- |
| Node.js 20+ and npm | Required | Required |
| llama.cpp `llama-server` | Required | Optional |
| Gemini API key | Not required | Required |
| Existing Ollama models | Optional | Optional |

OmniRun runs on Windows, macOS, and Linux. The exact llama.cpp binary package you need depends on your CPU and GPU. For local-only use, leave `GEMINI_API_KEY` unset.

Hardware guidance:

| Hardware | Suggested starting point |
| --- | --- |
| CPU only | 0.5B–3B GGUF models |
| 6–8 GB VRAM | 7–8B models at Q4 |
| 12 GB VRAM | 12–14B models at Q5 |
| 16–24 GB VRAM | 24–35B models at Q4 |

Use at least 8 GB of RAM (16 GB recommended) and ensure enough SSD space for the selected model. Actual performance depends on the model, quantization, CPU, GPU, and available memory.

## Install llama.cpp

1. Download the appropriate llama.cpp release from <https://github.com/ggml-org/llama.cpp/releases>.
2. Extract it to a known location.
3. Make `llama-server` available in `PATH`, or set `LLAMA_SERVER_BIN` to the executable's full path.

Example binaries include:

- Windows with NVIDIA GPU: a CUDA-enabled `llama-server.exe`
- Windows CPU-only: a CPU-enabled `llama-server.exe`
- macOS: an Apple Silicon or Intel-compatible build
- Linux: the build matching your CPU and GPU backend

An existing llama.cpp or Ollama installation may already provide a `llama-server` executable.

## Quick start

```bash
npm install
npm run build
npm start
```

Open <http://localhost:3000>.

For development with live Next.js updates:

```bash
npm install
npm run dev
```

OmniRun accepts environment variables from the process that launches it. It does not automatically read a local `.env` file.

### Windows

Create `Start OmniRun.bat` next to `package.json`:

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

Set `LLAMA_SERVER_BIN` to the real executable. Only set `OLLAMA_MODELS` when your Ollama models use a custom directory.

### macOS and Linux

```bash
export LLAMA_SERVER_BIN="$HOME/llama/llama-server"
export PORT=3000
export NODE_ENV=production
npm start
```

## Runtime modes

| Mode | Detection | Behavior |
| --- | --- | --- |
| Local Active | `llama-server` is found | Runs local GGUF models and discovers Ollama blobs |
| Offline Local | No Gemini API key is configured | Cloud features are unavailable and local-only inference is preserved |
| Cloud Sandbox | `llama-server` is not found | Uses Gemini when `GEMINI_API_KEY` is configured; otherwise displays setup help |

The local runtime may use existing Ollama model storage without starting or keeping Ollama running.

## Ollama models

OmniRun scans these locations by default:

- `~/.ollama/models`
- `/usr/share/ollama/.ollama/models` on Linux
- `$OLLAMA_MODELS`, when set

Set `OLLAMA_MODELS` to the directory that contains `manifests/` and `blobs/`. Discovered models are shown in the dashboard and `/v1/models` with IDs such as `ollama/<name>:<tag>`.

## Voice

OmniRun can use browser speech recognition and speech synthesis with no additional server-side install. Browser support varies by platform and browser. Gemini transcription and text-to-speech can be enabled by configuring `GEMINI_API_KEY`.

## OpenAI-compatible API

Start OmniRun, then configure compatible tools with:

```text
Base URL: http://localhost:3000/v1
API key: not required for local use
```

List models:

```bash
curl http://localhost:3000/v1/models
```

Create a chat completion:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{"role":"user","content":"Hello!"}],
    "stream": true
  }'
```

## Configuration

OmniRun creates `omnirun.yaml` on first boot. It can be edited from the dashboard or directly while the server is running.

```yaml
routing:
  default_mode: auto
  max_local_tokens: 4096
  fallback_on_local_error: true
cloud:
  default_model: gemini-2.5-flash
  reasoning_model: gemini-2.5-pro
models:
  local-fast:
    repo: bartowski/Llama-3.2-3B-Instruct-GGUF
    file: Llama-3.2-3B-Instruct-Q4_K_M.gguf
    n_gpu_layers: -1
    ctx_size: 4096
    system_prompt: You are a fast, concise local AI assistant.
```

Per-model options include `n_gpu_layers`, `ctx_size`, `system_prompt`, `mmproj_file`, and `embeddings`.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `LLAMA_SERVER_BIN` | Full path to the llama.cpp `llama-server` executable |
| `OLLAMA_MODELS` | Custom root for Ollama `manifests/` and `blobs/` |
| `GEMINI_API_KEY` | Enables Gemini cloud inference and voice features |
| `HOST` | Bind interface; defaults to `127.0.0.1` on local workstations (`0.0.0.0` in managed containers) |
| `PORT` | HTTP port; defaults to `3000` |
| `NODE_ENV` | Set to `production` when using `npm start` |
| `HOME_ASSISTANT_URL` | Optional Home Assistant base URL |
| `HOME_ASSISTANT_TOKEN` | Optional server-side Home Assistant token (or store in Encrypted Secrets Vault) |
| `PLAYWRIGHT_CHROMIUM_PATH` | Optional browser executable for the Playwright tool |
| `OMNIRUN_ADMIN_USERNAME` | Optional username for env-configured admin (defaults to `admin`) |
| `OMNIRUN_ADMIN_PASSWORD` | Optional preconfigured admin password (overrides first-run interactive setup) |
| `OMNIRUN_SESSION_SECRET` | Optional HMAC signing key for Bearer session tokens |
| `OMNIRUN_MASTER_KEY` | Optional master passphrase for AES-256-GCM encrypted secrets vault |
| `OMNIRUN_CORS_ORIGINS` | Optional comma-separated list of exact allowed CORS origins (wildcard `*` rejected) |
| `OMNIRUN_REQUIRE_AUTH` | Set to `false` only to allow unauthenticated `127.0.0.1` loopback access (always enforced on LAN) |

The `.env.example` file documents the available values, but OmniRun does not read `.env` automatically. Export variables or configure them in your launcher/platform.

## Troubleshooting

- **Cloud Sandbox mode:** set `LLAMA_SERVER_BIN` to the executable or add `llama-server` to `PATH`.
- **CSS or styles missing:** run `npm install` again. If native packages were blocked, use npm's build-script approval command for that npm version, then run `npm install` again.
- **Server does not start:** confirm Node.js 20+ and run `npm install` again; for development, use `npm run dev`.
- **Ollama models are missing:** set `OLLAMA_MODELS` to the directory containing `manifests/` and `blobs/`.
- **Port already in use:** set `PORT` to another value, such as `3001`.
- **Local model does not fit:** choose a smaller parameter count or lower quantization, or reduce `ctx_size`.

## Network and security

OmniRun binds to `127.0.0.1` by default on local workstations and requires authentication before exposing control-plane or `/v1` network services:

- **Authentication & RBAC:** Claim the initial administrator account on first launch (or set `OMNIRUN_ADMIN_PASSWORD`). Passwords are salted and hashed with `scrypt`, sessions use in-memory HMAC-SHA256 Bearer tokens, and users can be assigned `admin`, `operator`, `member`, or `viewer` roles.
- **Scoped API keys:** Issue `sk-omnirun-*` keys (SHA-256 hashed at rest) restricted by scope (`inference`, `tools`, `models`, `benchmark`, `train`, `build`, `admin`), expiration, and optional rate/quota overrides.
- **Per-user permissions & isolated tenancy:** Restrict each account's `allowedModels` and `allowedTools` (with wildcard matching), enforce sliding-window RPM limits, per-request token caps, and daily UTC token quotas (HTTP `429` + `Retry-After`), and isolate chat history under `~/.omnirun/tenants/<userId>/`.
- **CORS, CSRF & encrypted secrets:** Wildcard CORS is disabled; only same-origin and explicitly allowlisted origins are accepted. Server secrets (such as `GEMINI_API_KEY` or `HOME_ASSISTANT_TOKEN`) can be encrypted at rest with AES-256-GCM in `~/.omnirun/security/secrets.enc.json` (`0600`), and all security/inference actions are appended to `~/.omnirun/security/audit.jsonl`.
- **Public exposure:** Do not expose OmniRun directly to the public internet without TLS termination via a reverse proxy.

## Project structure

- `server.ts` — Express entry point, security middleware, and Next.js integration
- `server/securityManager.ts` — Auth (`scrypt`/Bearer/API keys), RBAC, AES-256-GCM vault, tenant isolation, quotas, and audit logs
- `server/llamaManager.ts` — llama-server process lifecycle and model downloads
- `server/ollamaScanner.ts` — zero-daemon Ollama model discovery
- `server/router.ts` — local/cloud routing, per-user permissions, rate limits, and OpenAI-compatible `/v1` routes
- `server/telemetry.ts` — system hardware telemetry
- `server/voice.ts` and `lib/voice.ts` — server and browser voice handling
- `server/config.ts` — `omnirun.yaml` loading and validation
- `server/tools.ts` — dashboard tool integrations
- `components/` — chat, dashboard, model, benchmark, training, build, security, and configuration UI
- `app/` — Next.js pages and routes
