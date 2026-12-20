# OmniRun Voice Mode & Walking Anime Avatar Bot

Add a dedicated Voice Mode toggle, microphone voice button, and an interactive full-body anime bot companion that walks across the screen, responds to both typed words and spoken voice using whichever local or cloud model is active, and speaks replies aloud with animated lip-sync.

---

## User Review & Critical Decisions

> [!IMPORTANT]
> Because the clarifying questions were skipped, the plan adopts the recommended hybrid defaults below. Review these choices and click **Proceed** to build, or request adjustments in chat.

- **Voice Input & Spoken Replies (Hybrid Offline + Cloud)**: Combines native browser speech recognition and speech synthesis (zero-latency, works 100% offline with local `llama-server` models and no API key) with optional server-side `gemini-3.5-transcribe` and `gemini-3.8-flash-lite-tts` when a Gemini API key is configured.
- **Full-Body Anime Avatar Rendering (2D Articulated Canvas Rig)**: Renders a sharp, cel-shaded full-body anime character on a high-DPI HTML5 canvas with skeletal leg/arm walk cycles, swaying hair and jacket physics, eye blinking, real-time lip-sync, and emotion poses—avoiding external sprite dependencies or broken images.
- **Screen-Walking & Interaction Behavior**: Walks autonomously along the bottom viewport edge (with an option to roam freely or drag-and-drop anywhere on screen), displays a sleek dark speech bubble directly above her head, and lets users interact with either voice or typed words while Voice Mode is active.
- **Voice Button Control Flow**: Provides both a one-tap **Voice Mode** toggle (continuous hands-free listen → model reply → speak loop + visible walking avatar) and a composer **Microphone** button for quick single-turn voice dictation.

---

## 1. Overview & Core Concept

- **What It Does**: Equips OmniRun with a full voice-and-companion layer on top of its existing hybrid local + cloud inference router. Users can toggle **Voice Mode** or press the **Mic** button beside the chat attachments to speak prompts directly to `auto`, any loaded local GGUF/Ollama model, or Gemini cloud models. A full-body anime assistant bot walks along the screen, reacts to typed or spoken messages, displays live speech bubbles, and reads responses aloud with synchronized mouth movement.
- **Target Audience / Persona**: Local AI developers, tinkerers, and power users running OmniRun on desktop or in the cloud sandbox who want hands-free voice interaction and an expressive desktop-companion bot tied directly to their active inference model.
- **Key Value**: Brings voice interaction and a lively on-screen companion to both 100% offline local `llama-server` setups and Gemini-backed cloud sessions without breaking OmniRun's crisp dark workspace.

---

## 2. User Experience & Visual Design

### Key User Flows

1. **Activating Voice Mode & Waking the Avatar**:
   - Clicking the **Voice Mode** button in the chat header (or toggling the avatar launcher) summons the full-body anime bot onto the bottom walkway of the screen and enables automatic spoken replies.
   - A compact **Voice Settings** popover lets the user pick Auto-Listen (hands-free loop after she finishes speaking), Voice Engine (Auto Hybrid, Browser Offline Only, or Gemini Cloud Voice), Voice Persona (`Kore`, `Zephyr`, `Puck`, or local system voices), and Roam Behavior (Bottom Walkway, Free Screen Roam, or Pinned).
2. **Speaking via the Composer Microphone Button**:
   - Clicking the **Mic** button in the chat composer switches the avatar into an attentive **Listening** stance (she pauses walking, faces the user, tilts her head, and shows live audio waveform rings + interim transcript in her speech bubble).
   - Once speech ends (or the user taps stop), the transcribed prompt routes through the active OmniRun model (`POST /v1/chat/completions`). While waiting for tokens, the avatar enters a **Thinking** pose.
3. **Interacting with Typed Words + Spoken Replies**:
   - Even without a microphone, typing into the main chat composer—or typing directly into the avatar's quick mini-prompt bar inside her speech bubble—makes the avatar turn, display the response snippet in her speech bubble, and speak the reply aloud when Voice Mode is enabled.
   - During speech playback, audio amplitude drives frame-accurate mouth shapes (closed, narrow, open, wide) and expressive hand gestures; clicking **Stop** interrupts playback cleanly.
4. **Walking, Dragging & Idle Behavior**:
   - Between turns, the avatar strolls smoothly across the viewport walkway (turning at screen edges, occasionally waving or checking a floating holographic datapad), pauses when hovered or dragged to a new spot, and can be collapsed back to a quiet header button at any time.

### Visual Identity & Theme

- **Aesthetic Direction**: Refined Obsidian Developer Console paired with crisp cel-shaded anime character art—matching OmniRun's Linear-inspired dark posture so the companion feels native to the dashboard rather than a garish sticker.
- **Color Palette & Mood**:
  - Surfaces & Speech Bubble: `#111114` structural slate panels with `1px solid #27272F` borders and `#FAFAFA` crisp text.
  - Accent & Character Trim: Indigo `#6366F1` energy highlights on headphones/coat trim, Emerald `#10B981` when speaking via a local `llama-server` model, and Sky `#38BDF8` when speaking via Cloud Gemini.
- **Typography & Hierarchy**: Continues OmniRun's `Plus Jakarta Sans` UI copy and `JetBrains Mono` (`tabular-nums`) for voice latency, active voice engine indicator, and live mic timer inside the avatar bubble.
- **Motion & Accessibility**: Uses `prefers-reduced-motion` detection to replace walking translation with calm stationary idle breathing; all icons use `lucide-react`; interactive controls maintain $\ge 40\text{px}$ tap targets and clear keyboard focus rings.

---

## 3. Key Product Decisions & Trade-Offs

- **Decision 1: Dual Speech Pipeline (Browser Web Speech + Gemini Cloud Audio)**
  - *Chosen Approach*: Default to Hybrid Auto—use browser `SpeechRecognition` for instant streaming dictation (falling back to `MediaRecorder` audio capture + `gemini-3.5-transcribe` when browser recognition is unavailable or Gemini STT is selected) and use `gemini-3.8-flash-lite-tts` WAV output when `cloudAvailable` is true, automatically falling back to browser `speechSynthesis` in **Offline Local Mode** or when no API key is set.
  - *Why*: Guarantees voice works out of the box on local machines with zero internet or API key, while unlocking natural studio-grade Gemini voices whenever cloud access is available.
  - *Alternatives Considered*: Gemini-only voice (breaks OmniRun's 100% offline local promise) or browser-only speech (fails in browsers without `webkitSpeechRecognition` and sounds robotic).

- **Decision 2: Real-Time Articulated 2D Canvas Rig vs. Static GIFs or Heavy 3D**
  - *Chosen Approach*: Build a dedicated 2D skeletal canvas renderer with procedural walk cycle kinematics, directional facing, blink timers, hair/coat sway, and Web Audio API `AnalyserNode` lip-sync.
  - *Why*: Runs smoothly at 60fps in a lightweight transparent overlay, responds instantaneously to speech amplitude and model state (`idle`, `walk`, `listen`, `think`, `speak`), requires zero external sprite downloads, and works completely offline.
  - *Alternatives Considered*: Static generated pose images (cannot smoothly walk limb-by-limb or lip-sync) or a full Three.js WebGL scene (adds heavy bundle/GPU overhead on top of local LLM inference).

- **Decision 3: Smart Speech Text Sanitizer for Code-Heavy LLM Replies**
  - *Chosen Approach*: Strip markdown symbols, long fenced code blocks (summarized aloud as *"I shared a code snippet in chat"*), and URLs before sending text to TTS, while rendering the full formatted markdown in the chat transcript and a concise excerpt in the avatar's speech bubble.
  - *Why*: Developer LLMs frequently emit TypeScript blocks, YAML, and file paths that sound terrible when read punctuation-by-punctuation.
  - *Alternatives Considered*: Reading raw markdown verbatim (frustrating UX during technical coding chats).

---

## 4. Technical Architecture & Data Strategy

### System Architecture & Data Flow

```text
┌───────────────────────────────────────────────────────────────────────────┐
│                         OmniRun Frontend Workspace                        │
│                                                                           │
│  ┌────────────────────────────────────┐   ┌────────────────────────────┐  │
│  │ Chat Composer & Header Controls    │   │ Voice & Audio Controller   │  │
│  │ · Voice Mode Toggle + Settings     │◄─►│ · Web Speech Recognition   │  │
│  │ · Mic Button (Dictate / HandsFree) │   │ · MediaRecorder Fallback   │  │
│  │ · Text Input / Stop / Send         │   │ · AudioContext Lip-Sync    │  │
│  └─────────────────┬──────────────────┘   │ · Browser TTS / WAV Player │  │
│                    │                      └─────────────▲──────────────┘  │
│                    ▼                                    │                 │
│  ┌────────────────────────────────────┐                 │                 │
│  │ Chat Transcript & Hybrid Client    │─────────────────┤                 │
│  │ · Streams POST /v1/chat/completions│                 │                 │
│  │ · Emits spoken text & engine state │                 ▼                 │
│  └────────────────────────────────────┘   ┌────────────────────────────┐  │
│                                           │ Full-Body Anime Bot Overlay│  │
│                                           │ · 2D Articulated Canvas Rig│  │
│                                           │ · Screen Walk & Drag State │  │
│                                           │ · Speech Bubble & Mini-Ask │  │
│                                           └────────────────────────────┘  │
└──────────────────────────────┬────────────────────────────────┬───────────┘
                               │                                │
                    cloudAvailable === true          Offline / Local Mode
                               │                     (Zero API Key)
                               ▼                                │
┌───────────────────────────────────────────────────┐           │
│         Express Backend Voice Endpoints           │           │
│  · POST /api/voice/transcribe (gemini-3.5-transcribe)        │
│  · POST /api/voice/tts (gemini-3.8-flash-lite-tts)│           │
│  · Uses dedicated v1beta audioAi client           │           │
└───────────────────────────────────────────────────┘           │
                                                                ▼
                                           100% Browser Speech + Local llama-server
```

### Data Model & State

- **Voice Preferences (`localStorage` persisted)**:
  - `voiceModeEnabled` (`boolean`): Controls whether the walking anime bot is active and auto-speaks incoming assistant replies.
  - `handsFreeLoop` (`boolean`): Re-arms listening automatically after the avatar finishes speaking.
  - `sttEngine` (`'auto' | 'browser' | 'gemini'`) & `ttsEngine` (`'auto' | 'browser' | 'gemini'`).
  - `ttsVoice` (`'Kore' | 'Zephyr' | 'Puck' | 'Fenrir'` or browser voice URI) & `speechRate` (`0.85`–`1.25`).
  - `roamMode` (`'walkway' | 'free' | 'pinned'`).
- **Avatar Bot Runtime State**:
  - `botState` (`'idle' | 'walking' | 'listening' | 'thinking' | 'speaking'`).
  - `position` (`x`, `y`, `facing: 'left' | 'right'`, `isDragging`).
  - `mouthOpenness` (`0`–`1` live envelope driven by `AnalyserNode` for Gemini WAV playback or cadence modulation for browser `speechSynthesis`).
  - `bubbleText`, `interimTranscript`, and `activeEngineBadge` (`'local' | 'cloud'`).

### Interactive Component & Server Endpoint Mapping

- **Header & Composer Voice Controls**:
  - Toggling **Voice Mode** spawns the avatar overlay and initializes audio permissions safely on user gesture.
  - Pressing the composer **Mic** button starts/stops voice capture. If browser `SpeechRecognition` is supported and selected, live interim words stream straight into the composer and avatar speech bubble; otherwise, `MediaRecorder` captures audio (`audio/webm` / `audio/wav`) and posts base64 audio (size-bounded) to `POST /api/voice/transcribe`.
- **Voice Narration & Lip-Sync Bridge**:
  - When an assistant response finishes streaming (or sentence boundaries arrive in Voice Mode), the spoken-text sanitizer prepares natural speech text and triggers `POST /api/voice/tts` (returning `audio/wav` base64 from `gemini-3.8-flash-lite-tts` via `v1beta`) when cloud is enabled, or `window.speechSynthesis` in local/offline mode.
  - Playback connects through a Web Audio `AnalyserNode` to drive smooth, frame-accurate mouth animation on the avatar canvas and triggers the next listening turn when `handsFreeLoop` is enabled.
- **Full-Body Anime Bot Overlay**:
  - Renders on a fixed transparent pointer-safe viewport layer (`pointer-events-none` on the container, `pointer-events-auto` strictly on the character hitbox and speech bubble so it never blocks clicking dashboard cards underneath).
  - Supports dragging anywhere on screen, toggling roam mode, typing a quick message directly in her bubble, tapping her mic button, muting speech, or hiding the avatar.
- **Server Voice Proxy Routes (`server/voice.ts` + Express routes)**:
  - `POST /api/voice/transcribe`: Validates payload size and MIME type (`audio/webm`, `audio/wav`, `audio/mp3`, `audio/ogg`), returns `503` cleanly if `GEMINI_API_KEY` is absent, and calls `audioAi.interactions.create` (`apiVersion: "v1beta"`, `model: "gemini-3.5-transcribe"`, `store: false`).
  - `POST /api/voice/tts`: Validates text length and voice selection (`Kore`, `Zephyr`, `Puck`, `Fenrir`, `Charon`), returns `503` cleanly in offline mode, and calls `audioAi.interactions.create` (`apiVersion: "v1beta"`, `model: "gemini-3.8-flash-lite-tts"`, `response_format: { type: "audio" }`, `store: false`) returning `{ mimeType: "audio/wav", audioBase64 }`.
