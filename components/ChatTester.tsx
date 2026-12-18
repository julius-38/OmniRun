'use client';

import {
  ArrowUp,
  AudioLines,
  Ban,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Cpu,
  Download,
  FileText,
  History,
  ImagePlus,
  Loader2,
  Mic,
  MicOff,
  PanelLeftClose,
  Paperclip,
  Play,
  Plus,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  Wrench,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import { authFetch } from '@/lib/authClient';
import { formatToolObservationForModel, parseReActOutput } from '@/lib/reactTools';
import type {
  AvatarBotState,
  AvatarRoamMode,
  ChatAttachment,
  ChatContentPart,
  ConfiguredModelState,
  GeminiTtsVoice,
  OllamaModelInfo,
  OmniRunMeta,
  RagCollectionSummary,
  RuntimeMode,
  ToolExecutionResult,
  ToolsRegistryPayload,
  ToolStepRecord,
  VoicePreferences,
  VoiceSttEngine,
  VoiceTtsEngine,
} from '@/lib/types';
import {
  base64ToBlob,
  blobToBase64,
  type BrowserSpeechRecognition,
  DEFAULT_VOICE_PREFERENCES,
  getSpeechRecognitionConstructor,
  isBrowserSpeechSynthesisSupported,
  loadVoicePreferences,
  prepareBubbleSnippet,
  prepareSpeechText,
  saveVoicePreferences,
  selectPreferredBrowserVoice,
} from '@/lib/voice';
import { AnimeVoiceBot } from './AnimeVoiceBot';
import { ToolResultPreview, hasStructuredToolPreview } from './ToolResultPreview';

interface ChatTesterProps {
  runtimeMode: RuntimeMode;
  cloudAvailable: boolean;
  configuredModels: ConfiguredModelState[];
  ollamaModels: OllamaModelInfo[];
  defaultCloudModel: string;
  reasoningCloudModel: string;
  maxLocalTokens: number;
  threadsOpen: boolean;
  onThreadsOpenChange: (open: boolean) => void;
  focusCollapseSignal: number;
  toolsRegistry: ToolsRegistryPayload | null;
  onRequestCompleted: () => void;
}

interface TranscriptMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: ChatAttachment[];
  toolSteps?: ToolStepRecord[];
  meta?: OmniRunMeta;
  error?: string;
}

const TOOLS_STORAGE_KEY = 'omnirun.tools.selected.v1';
const MAX_REACT_STEPS = 5;

interface SavedThread {
  id: string;
  title: string;
  updatedAt: string;
  model: string;
  systemPrompt: string;
  messages: TranscriptMessage[];
}

const MAX_SAVED_THREADS = 30;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 4;

const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'yaml',
  'yml',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rs',
  'go',
  'java',
  'c',
  'cpp',
  'h',
  'hpp',
  'csv',
  'log',
  'sh',
  'bash',
  'sql',
  'html',
  'css',
  'xml',
  'toml',
  'env',
]);

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatThreadDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function persistThreadsSafe(threads: SavedThread[]): void {
  if (typeof window === 'undefined') return;
  const compact = threads.slice(0, MAX_SAVED_THREADS).map((t) => ({
    ...t,
    messages: t.messages.map((m) => ({
      ...m,
      attachments: m.attachments?.map((a) => ({
        ...a,
        dataUrl: a.kind === 'text' ? a.dataUrl.slice(0, 4000) : '',
      })),
    })),
  }));
  void authFetch('/api/tenant/threads', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ threads: compact }),
  }).catch(() => {
    // ignore transient tenant storage write failure
  });
}

function triggerDownload(filename: string, mimeType: string, content: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

async function readBrowserFile(file: File): Promise<ChatAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`"${file.name}" exceeds the 10 MB per-file limit.`);
  }

  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const isImage = file.type.startsWith('image/');
  const isPdf = file.type === 'application/pdf' || ext === 'pdf';
  const isText =
    file.type.startsWith('text/') ||
    file.type === 'application/json' ||
    file.type === 'application/xml' ||
    TEXT_EXTENSIONS.has(ext);

  if (!isImage && !isPdf && !isText) {
    throw new Error(
      `Unsupported file "${file.name}". Attach images (PNG/JPEG/WebP/GIF), PDFs, or text/code files.`
    );
  }

  const id = `att-${file.name}-${file.size}-${file.lastModified}`;

  if (isImage || isPdf) {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(`Failed to read "${file.name}".`));
      reader.readAsDataURL(file);
    });
    return {
      id,
      name: file.name,
      mimeType: isPdf ? 'application/pdf' : file.type || 'image/png',
      sizeBytes: file.size,
      kind: isPdf ? 'pdf' : 'image',
      dataUrl,
    };
  }

  const textContent = await file.text();
  return {
    id,
    name: file.name,
    mimeType: file.type || 'text/plain',
    sizeBytes: file.size,
    kind: 'text',
    dataUrl: textContent,
  };
}

function buildOpenAIContent(
  text: string,
  attachments?: ChatAttachment[]
): string | ChatContentPart[] {
  if (!attachments || attachments.length === 0) {
    return text;
  }

  const parts: ChatContentPart[] = [];
  if (text.trim()) {
    parts.push({ type: 'text', text });
  }

  for (const att of attachments) {
    if (!att.dataUrl) continue;
    if (att.kind === 'image') {
      parts.push({
        type: 'image_url',
        image_url: { url: att.dataUrl },
      });
    } else if (att.kind === 'pdf') {
      parts.push({
        type: 'file',
        file: {
          name: att.name,
          mimeType: 'application/pdf',
          data: att.dataUrl,
          sizeBytes: att.sizeBytes,
        },
      });
    } else {
      parts.push({
        type: 'file',
        file: {
          name: att.name,
          mimeType: att.mimeType,
          data: att.dataUrl,
          sizeBytes: att.sizeBytes,
        },
      });
    }
  }

  return parts.length > 0 ? parts : text;
}

function CodeBlock({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const text = String(children).replace(/\n$/, '');
  const lang = className?.replace('language-', '') || '';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-code)]">
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3.5 py-2 text-[11px] text-[var(--text-muted)]">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          {copied ? (
            <Check className="h-3 w-3" style={{ color: 'var(--status-local-text)' }} />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto p-3.5 font-mono text-xs leading-relaxed text-[var(--text-primary)]">
        <code>{text}</code>
      </pre>
    </div>
  );
}

const STARTER_PROMPTS = [
  {
    label: 'Extract Table (Playwright)',
    prompt:
      'Use playwright_browse to extract tables from https://www.iana.org/assignments/http-status-codes/http-status-codes.xhtml and list the 2xx status codes.',
  },
  {
    label: 'Query Live RSS Feed (Tool)',
    prompt:
      'Use rss_read to query recent Hacker News articles matching "AI" and summarize the top stories.',
  },
  {
    label: 'Live Weather & Time (Tool)',
    prompt: 'Check the current weather and local time in Tokyo right now.',
  },
  {
    label: 'Complexity Trigger ("architect")',
    prompt: 'Architect a lock-free ring buffer in Rust for streaming LLM tokens between threads.',
  },
];

export function ChatTester({
  runtimeMode,
  cloudAvailable,
  configuredModels,
  ollamaModels,
  defaultCloudModel,
  reasoningCloudModel,
  maxLocalTokens,
  threadsOpen,
  onThreadsOpenChange,
  focusCollapseSignal,
  toolsRegistry,
  onRequestCompleted,
}: ChatTesterProps) {
  const [selectedModel, setSelectedModel] = useState<string>('auto');
  const [threads, setThreads] = useState<SavedThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string>('thread-initial');
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);

  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [showSystemControls, setShowSystemControls] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [showApiSnippet, setShowApiSnippet] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);

  // Open Tools (ReAct + Per-Call Confirmation) State
  const [showToolsDrawer, setShowToolsDrawer] = useState(false);
  const [selectedToolIds, setSelectedToolIds] = useState<string[]>([
    'weather_time',
    'web_search',
    'fetch_url',
    'rss_read',
    'playwright_browse',
  ]);
  const [expandedObservations, setExpandedObservations] = useState<Record<string, boolean>>({});
  const [ragCollections, setRagCollections] = useState<RagCollectionSummary[]>([]);
  const [selectedRagCollection, setSelectedRagCollection] = useState<string>('');
  const [expandedCitations, setExpandedCitations] = useState<Record<string, boolean>>({});

  // Voice Mode & Walking Anime Avatar Bot State
  const [voicePrefs, setVoicePrefs] = useState<VoicePreferences>(DEFAULT_VOICE_PREFERENCES);
  const [showVoiceSettings, setShowVoiceSettings] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [voiceMuted, setVoiceMuted] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [bubbleText, setBubbleText] = useState('');
  const [lastActiveEngine, setLastActiveEngine] = useState<'local' | 'cloud' | null>(null);
  const [lastActiveModelName, setLastActiveModelName] = useState<string | null>(null);

  // Close secondary chat drawers cleanly when Focus Mode is triggered
  useEffect(() => {
    if (focusCollapseSignal <= 0) return;
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      setShowVoiceSettings(false);
      setShowSystemControls(false);
      setShowApiSnippet(false);
      setShowToolsDrawer(false);
    });
    return () => {
      active = false;
    };
  }, [focusCollapseSignal]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reactSessionsRef = useRef<
    Record<
      string,
      {
        model: string;
        activeTools: string[];
        history: Array<{
          role: 'system' | 'user' | 'assistant';
          content: string | ChatContentPart[];
        }>;
      }
    >
  >({});
  const fileInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const nextIdRef = useRef(0);
  const hydratedRef = useRef(false);

  // Voice & Audio refs
  const mouthLevelRef = useRef(0);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeAudioUrlRef = useRef<string | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const lipSyncRafRef = useRef<number | null>(null);
  const synthPulseRef = useRef<number>(0);
  const voicePrefsRef = useRef<VoicePreferences>(DEFAULT_VOICE_PREFERENCES);
  const voiceMutedRef = useRef(false);
  const sendPromptRef = useRef<(promptText?: string) => Promise<void>>(async () => {});
  const startListeningRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    voicePrefsRef.current = voicePrefs;
  }, [voicePrefs]);

  useEffect(() => {
    voiceMutedRef.current = voiceMuted;
  }, [voiceMuted]);

  const effectiveModel =
    !cloudAvailable && (selectedModel === 'cloud' || selectedModel.startsWith('gemini-'))
      ? 'auto'
      : selectedModel;

  // Hydrate isolated per-tenant chat threads from server + local UI voice/tool preferences
  useEffect(() => {
    let active = true;
    const hydrate = async () => {
      try {
        const res = await authFetch('/api/tenant/threads', { cache: 'no-store' });
        if (active && res.ok) {
          const data = (await res.json()) as { threads?: SavedThread[] };
          if (Array.isArray(data.threads) && data.threads.length > 0) {
            setThreads(data.threads);
            setActiveThreadId(data.threads[0].id);
            setMessages(data.threads[0].messages ?? []);
            setSelectedModel(data.threads[0].model || 'auto');
            setSystemPrompt(data.threads[0].systemPrompt || '');
          }
        }
      } catch {
        // ignore transient tenant hydration error
      } finally {
        hydratedRef.current = true;
      }

      if (!active || typeof window === 'undefined') return;
      const loadedVoice = loadVoicePreferences();
      setVoicePrefs(loadedVoice);
      voicePrefsRef.current = loadedVoice;

      try {
        const rawTools = window.localStorage.getItem(TOOLS_STORAGE_KEY);
        if (rawTools) {
          const parsedTools = JSON.parse(rawTools) as unknown;
          if (Array.isArray(parsedTools)) {
            setSelectedToolIds(parsedTools.map(String));
          }
        }
      } catch {
        // ignore invalid tools selection
      }
    };
    void hydrate();
    return () => {
      active = false;
    };
  }, []);

  // Fetch accessible local RAG knowledge collections for chat grounding
  useEffect(() => {
    let active = true;
    const loadRag = async () => {
      try {
        const res = await authFetch('/api/rag/collections', { cache: 'no-store' });
        if (!active || !res.ok) return;
        const data = (await res.json()) as { collections?: RagCollectionSummary[] };
        if (active && Array.isArray(data.collections)) {
          setRagCollections(data.collections);
          setSelectedRagCollection((prev) =>
            prev && !data.collections!.some((c) => c.id === prev) ? '' : prev
          );
        }
      } catch {
        // ignore transient RAG catalog fetch error
      }
    };
    const timer = setTimeout(() => {
      void loadRag();
    }, 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  // Persist current thread whenever messages change
  useEffect(() => {
    if (!hydratedRef.current) return;
    if (messages.length === 0) return;

    const firstUser = messages.find((m) => m.role === 'user');
    const title = firstUser
      ? firstUser.content.slice(0, 44) + (firstUser.content.length > 44 ? '...' : '')
      : 'Untitled Thread';
    const nowIso = new Date().toISOString();

    const timer = setTimeout(() => {
      setThreads((prev) => {
        const existingIdx = prev.findIndex((t) => t.id === activeThreadId);
        const updatedThread: SavedThread = {
          id: activeThreadId,
          title,
          updatedAt: nowIso,
          model: selectedModel,
          systemPrompt,
          messages,
        };
        const next =
          existingIdx >= 0
            ? [updatedThread, ...prev.filter((t) => t.id !== activeThreadId)]
            : [updatedThread, ...prev];
        persistThreadsSafe(next);
        return next;
      });
    }, 150);

    return () => clearTimeout(timer);
  }, [messages, activeThreadId, selectedModel, systemPrompt]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, streaming]);

  const estTokens =
    Math.ceil(input.length / 4) +
    attachments.reduce(
      (sum, att) =>
        sum + (att.kind === 'image' ? 258 : att.kind === 'pdf' ? 512 : Math.ceil(att.dataUrl.length / 4)),
      0
    );

  const addFiles = async (fileList: FileList | File[]) => {
    setAttachError(null);
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    const remaining = MAX_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      setAttachError(`Maximum ${MAX_ATTACHMENTS} attachments per message.`);
      return;
    }

    const slice = incoming.slice(0, remaining);
    try {
      const parsed = await Promise.all(slice.map(readBrowserFile));
      setAttachments((prev) => [...prev, ...parsed]);
    } catch (err) {
      setAttachError(err instanceof Error ? err.message : 'Failed to attach file.');
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  const startNewThread = () => {
    if (streaming) abortRef.current?.abort();
    nextIdRef.current += 1;
    setActiveThreadId(`thread-${Date.now()}-${nextIdRef.current}`);
    setMessages([]);
    setAttachments([]);
    setAttachError(null);
  };

  const selectThread = (thread: SavedThread) => {
    if (streaming) abortRef.current?.abort();
    setActiveThreadId(thread.id);
    setMessages(thread.messages ?? []);
    setSelectedModel(thread.model || 'auto');
    setSystemPrompt(thread.systemPrompt || '');
    setAttachments([]);
    setAttachError(null);
  };

  const deleteThread = (threadId: string) => {
    setThreads((prev) => {
      const next = prev.filter((t) => t.id !== threadId);
      persistThreadsSafe(next);
      return next;
    });
    if (threadId === activeThreadId) {
      startNewThread();
    }
  };

  const exportMarkdown = () => {
    if (messages.length === 0) return;
    const lines: string[] = [
      `# OmniRun Session (${effectiveModel})`,
      `Exported: ${new Date().toISOString()}`,
      '',
    ];
    if (systemPrompt.trim()) {
      lines.push(`> System Prompt: ${systemPrompt.trim()}`, '');
    }
    for (const m of messages) {
      lines.push(m.role === 'user' ? '## User' : '## Assistant');
      if (m.attachments?.length) {
        lines.push(
          `Attachments: ${m.attachments.map((a) => `${a.name} (${a.mimeType})`).join(', ')}`,
          ''
        );
      }
      if (m.toolSteps?.length) {
        for (const step of m.toolSteps) {
          lines.push(
            `> Tool **${step.displayName}** (\`${step.toolId}\`) [${step.status}]: \`${JSON.stringify(step.args)}\`${step.summary ? ` — ${step.summary}` : ''}`
          );
        }
        lines.push('');
      }
      lines.push(m.error ? `Error: ${m.error}` : m.content, '');
      if (m.meta) {
        lines.push(
          `_Engine: ${m.meta.engine.toUpperCase()} · Model: ${m.meta.model} · ${m.meta.reason} · ${m.meta.tokens_per_sec.toFixed(1)} tok/s · ${m.meta.latency_ms} ms_`,
          ''
        );
      }
    }
    triggerDownload(`omnirun-session-${activeThreadId}.md`, 'text/markdown;charset=utf-8', lines.join('\n'));
  };

  const exportJson = () => {
    if (messages.length === 0) return;
    const payload = {
      id: activeThreadId,
      model: effectiveModel,
      systemPrompt: systemPrompt.trim() || undefined,
      exportedAt: new Date().toISOString(),
      messages,
    };
    triggerDownload(
      `omnirun-session-${activeThreadId}.json`,
      'application/json;charset=utf-8',
      JSON.stringify(payload, null, 2)
    );
  };

      const updateVoicePrefs = (patch: Partial<VoicePreferences>) => {
        setVoicePrefs((prev) => {
          const next = { ...prev, ...patch };
          voicePrefsRef.current = next;
          saveVoicePreferences(next);
          return next;
        });
      };

      const clearLipSyncLoop = () => {
        if (lipSyncRafRef.current !== null) {
          window.cancelAnimationFrame(lipSyncRafRef.current);
          lipSyncRafRef.current = null;
        }
        mouthLevelRef.current = 0;
      };

      const stopSpeaking = () => {
        ttsAbortRef.current?.abort();
        ttsAbortRef.current = null;
        clearLipSyncLoop();

        if (activeAudioRef.current) {
          activeAudioRef.current.pause();
          activeAudioRef.current.src = '';
          activeAudioRef.current = null;
        }
        if (activeAudioUrlRef.current) {
          URL.revokeObjectURL(activeAudioUrlRef.current);
          activeAudioUrlRef.current = null;
        }
        if (isBrowserSpeechSynthesisSupported()) {
          window.speechSynthesis.cancel();
        }
        setIsSpeaking(false);
      };

      const stopListening = () => {
        if (recognitionRef.current) {
          try {
            recognitionRef.current.stop();
          } catch {
            // ignore stop errors
          }
          recognitionRef.current = null;
        }
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
          try {
            mediaRecorderRef.current.stop();
          } catch {
            // ignore stop errors
          }
        }
        if (mediaStreamRef.current) {
          mediaStreamRef.current.getTracks().forEach((t) => t.stop());
          mediaStreamRef.current = null;
        }
        setIsListening(false);
      };

      // Cleanup audio/mic resources on unmount
      useEffect(() => {
        return () => {
          ttsAbortRef.current?.abort();
          if (lipSyncRafRef.current !== null) {
            window.cancelAnimationFrame(lipSyncRafRef.current);
          }
          if (activeAudioRef.current) {
            activeAudioRef.current.pause();
          }
          if (activeAudioUrlRef.current) {
            URL.revokeObjectURL(activeAudioUrlRef.current);
          }
          if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
            window.speechSynthesis.cancel();
          }
          if (recognitionRef.current) {
            try {
              recognitionRef.current.abort();
            } catch {
              // ignore
            }
          }
          if (mediaStreamRef.current) {
            mediaStreamRef.current.getTracks().forEach((t) => t.stop());
          }
        };
      }, []);

      const maybeResumeHandsFree = () => {
        if (
          voicePrefsRef.current.voiceModeEnabled &&
          voicePrefsRef.current.handsFreeLoop &&
          !voiceMutedRef.current
        ) {
          setTimeout(() => {
            if (voicePrefsRef.current.voiceModeEnabled && voicePrefsRef.current.handsFreeLoop) {
              void startListeningRef.current();
            }
          }, 360);
        }
      };

      const speakWithBrowserSynthesis = (speechText: string) => {
        if (!isBrowserSpeechSynthesisSupported()) {
          setVoiceError('Browser speech synthesis is unavailable on this device.');
          setIsSpeaking(false);
          return;
        }
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(speechText);
        const preferred = selectPreferredBrowserVoice();
        if (preferred) utterance.voice = preferred;
        utterance.rate = voicePrefsRef.current.speechRate;

        setIsSpeaking(true);
        synthPulseRef.current = 0.7;

        const animateSynthMouth = (now: number) => {
          synthPulseRef.current = Math.max(0.18, synthPulseRef.current * 0.94);
          const wave = 0.35 + 0.65 * Math.abs(Math.sin(now * 0.016));
          mouthLevelRef.current = Math.min(1, synthPulseRef.current * wave);
          lipSyncRafRef.current = window.requestAnimationFrame(animateSynthMouth);
        };
        clearLipSyncLoop();
        lipSyncRafRef.current = window.requestAnimationFrame(animateSynthMouth);

        utterance.onboundary = () => {
          synthPulseRef.current = 0.95;
        };
        utterance.onend = () => {
          clearLipSyncLoop();
          setIsSpeaking(false);
          maybeResumeHandsFree();
        };
        utterance.onerror = () => {
          clearLipSyncLoop();
          setIsSpeaking(false);
        };

        window.speechSynthesis.speak(utterance);
      };

      const playWavWithLipSync = async (base64Audio: string, mimeType: string) => {
        const blob = base64ToBlob(base64Audio, mimeType);
        const url = URL.createObjectURL(blob);
        activeAudioUrlRef.current = url;

        const audio = new Audio(url);
        audio.playbackRate = voicePrefsRef.current.speechRate;
        activeAudioRef.current = audio;

        let analyser: AnalyserNode | null = null;
        let dataArray: Uint8Array<ArrayBuffer> | null = null;

        try {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
          if (!audioContextRef.current) {
            audioContextRef.current = new AudioCtx();
          }
          if (audioContextRef.current.state === 'suspended') {
            await audioContextRef.current.resume();
          }
          const src = audioContextRef.current.createMediaElementSource(audio);
          analyser = audioContextRef.current.createAnalyser();
          analyser.fftSize = 256;
          src.connect(analyser);
          analyser.connect(audioContextRef.current.destination);
          dataArray = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        } catch {
          analyser = null;
        }

        setIsSpeaking(true);
        clearLipSyncLoop();

        const tickLipSync = (now: number) => {
          if (analyser && dataArray) {
            analyser.getByteTimeDomainData(dataArray);
            let sum = 0;
            for (let i = 0; i < dataArray.length; i++) {
              const norm = (dataArray[i] - 128) / 128;
              sum += norm * norm;
            }
            const rms = Math.sqrt(sum / dataArray.length);
            mouthLevelRef.current = Math.min(1, rms * 5.2);
          } else {
            mouthLevelRef.current = 0.25 + 0.55 * Math.abs(Math.sin(now * 0.015));
          }
          lipSyncRafRef.current = window.requestAnimationFrame(tickLipSync);
        };
        lipSyncRafRef.current = window.requestAnimationFrame(tickLipSync);

        audio.onended = () => {
          clearLipSyncLoop();
          setIsSpeaking(false);
          if (activeAudioUrlRef.current === url) {
            URL.revokeObjectURL(url);
            activeAudioUrlRef.current = null;
          }
          activeAudioRef.current = null;
          maybeResumeHandsFree();
        };
        audio.onerror = () => {
          clearLipSyncLoop();
          setIsSpeaking(false);
          if (activeAudioUrlRef.current === url) {
            URL.revokeObjectURL(url);
            activeAudioUrlRef.current = null;
          }
          activeAudioRef.current = null;
        };

        await audio.play();
      };

      const speakReply = async (markdownText: string) => {
        const snippet = prepareBubbleSnippet(markdownText);
        if (snippet) {
          setBubbleText(snippet);
        }

        if (!voicePrefsRef.current.voiceModeEnabled || voiceMutedRef.current) {
          return;
        }

        const speechText = prepareSpeechText(markdownText);
        if (!speechText) return;

        stopSpeaking();
        setVoiceError(null);

        const useGeminiTts =
          cloudAvailable && voicePrefsRef.current.ttsEngine !== 'browser';

        if (!useGeminiTts) {
          speakWithBrowserSynthesis(speechText);
          return;
        }

        const controller = new AbortController();
        ttsAbortRef.current = controller;
        setIsSpeaking(true);

        try {
          const res = await authFetch('/api/voice/tts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: speechText,
              voice: voicePrefsRef.current.geminiVoice,
            }),
            signal: controller.signal,
          });
          if (!res.ok) {
            const errBody = (await res.json().catch(() => ({}))) as { error?: string };
            throw new Error(errBody.error || `TTS failed (${res.status})`);
          }
          const data = (await res.json()) as {
            audioBase64: string;
            mimeType: string;
          };
          if (controller.signal.aborted) return;
          await playWavWithLipSync(data.audioBase64, data.mimeType || 'audio/wav');
        } catch (err) {
          if ((err as Error).name === 'AbortError') {
            setIsSpeaking(false);
            return;
          }
          if (
            voicePrefsRef.current.ttsEngine === 'auto' &&
            isBrowserSpeechSynthesisSupported()
          ) {
            speakWithBrowserSynthesis(speechText);
          } else {
            setIsSpeaking(false);
            setVoiceError(
              err instanceof Error ? err.message : 'Unable to play voice reply.'
            );
          }
        }
      };

      const startListening = async () => {
        if (streaming || isTranscribing) return;
        setVoiceError(null);
        stopSpeaking();

        // Summon avatar automatically when user taps the voice button
        if (!voicePrefsRef.current.voiceModeEnabled) {
          updateVoicePrefs({ voiceModeEnabled: true });
        }

        const RecognitionCtor = getSpeechRecognitionConstructor();
        const preferBrowserStt =
          voicePrefsRef.current.sttEngine !== 'gemini' && RecognitionCtor !== null;

        if (preferBrowserStt && RecognitionCtor) {
          try {
            const recognition = new RecognitionCtor();
            recognition.continuous = false;
            recognition.interimResults = true;
            recognition.lang = 'en-US';

            let finalCaptured = '';
            let latestInterim = '';

            recognition.onresult = (event) => {
              let finals = '';
              let interims = '';
              for (let i = 0; i < event.results.length; i++) {
                const res = event.results[i];
                const chunk = res[0]?.transcript ?? '';
                if (res.isFinal) {
                  finals += chunk;
                } else {
                  interims += chunk;
                }
              }
              finalCaptured = finals.trim();
              latestInterim = `${finals} ${interims}`.trim();
              setInterimTranscript(latestInterim);
              if (latestInterim) {
                setInput(latestInterim);
              }
            };

            recognition.onerror = (ev) => {
              if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
                setVoiceError(`Microphone error: ${ev.error}`);
              }
              setIsListening(false);
              setInterimTranscript('');
              recognitionRef.current = null;
            };

            recognition.onend = () => {
              setIsListening(false);
              recognitionRef.current = null;
              const spoken = (finalCaptured || latestInterim).trim();
              setInterimTranscript('');
              if (spoken) {
                setInput('');
                void sendPromptRef.current(spoken);
              }
            };

            recognitionRef.current = recognition;
            setInterimTranscript('');
            setIsListening(true);
            recognition.start();
            return;
          } catch (err) {
            setIsListening(false);
            setVoiceError(
              err instanceof Error ? err.message : 'Unable to start speech recognition.'
            );
            return;
          }
        }

        // MediaRecorder + Gemini /api/voice/transcribe fallback
        if (!cloudAvailable) {
          setVoiceError(
            'Browser Speech Recognition is unavailable here and Gemini transcription is disabled in Offline Local Mode.'
          );
          return;
        }

        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
          setVoiceError('Audio recording is not supported in this browser.');
          return;
        }

        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          mediaStreamRef.current = stream;
          const mimeType = MediaRecorder.isTypeSupported('audio/webm')
            ? 'audio/webm'
            : MediaRecorder.isTypeSupported('audio/mp4')
              ? 'audio/mp4'
              : '';
          const recorder = mimeType
            ? new MediaRecorder(stream, { mimeType })
            : new MediaRecorder(stream);
          const chunks: BlobPart[] = [];

          recorder.ondataavailable = (ev) => {
            if (ev.data.size > 0) chunks.push(ev.data);
          };

          recorder.onstop = async () => {
            setIsListening(false);
            stream.getTracks().forEach((t) => t.stop());
            mediaStreamRef.current = null;
            mediaRecorderRef.current = null;
            setInterimTranscript('');

            const recordedBlob = new Blob(chunks, {
              type: recorder.mimeType || 'audio/webm',
            });
            if (recordedBlob.size < 400) return;

            setIsTranscribing(true);
            try {
              const audioBase64 = await blobToBase64(recordedBlob);
              const res = await authFetch('/api/voice/transcribe', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  audioBase64,
                  mimeType: recordedBlob.type || 'audio/webm',
                }),
              });
              const data = (await res.json()) as { transcript?: string; error?: string };
              if (!res.ok) {
                throw new Error(data.error || `Transcription failed (${res.status})`);
              }
              const transcript = (data.transcript || '').trim();
              if (transcript) {
                void sendPromptRef.current(transcript);
              }
            } catch (err) {
              setVoiceError(
                err instanceof Error ? err.message : 'Failed to transcribe voice recording.'
              );
            } finally {
              setIsTranscribing(false);
            }
          };

          mediaRecorderRef.current = recorder;
          setInterimTranscript('Recording voice… click Mic again to send.');
          setIsListening(true);
          recorder.start();
        } catch (err) {
          setIsListening(false);
          setVoiceError(
            err instanceof Error ? err.message : 'Microphone permission denied.'
          );
        }
      };

      const toggleListening = () => {
        if (isListening) {
          stopListening();
        } else {
          void startListening();
        }
      };

      const enabledRegistryIds = (toolsRegistry?.tools ?? [])
        .filter((t) => t.enabled)
        .map((t) => t.id);

      const effectiveActiveTools =
        toolsRegistry !== null
          ? selectedToolIds.filter((id) => enabledRegistryIds.includes(id))
          : selectedToolIds;

      const toggleToolSelection = (toolId: string) => {
        setSelectedToolIds((prev) => {
          const next = prev.includes(toolId)
            ? prev.filter((id) => id !== toolId)
            : [...prev, toolId];
          try {
            window.localStorage.setItem(TOOLS_STORAGE_KEY, JSON.stringify(next));
          } catch {
            // ignore storage errors
          }
          return next;
        });
      };

      const runAssistantTurn = async (params: {
        assistantId: string;
        model: string;
        activeTools: string[];
        history: Array<{
          role: 'system' | 'user' | 'assistant';
          content: string | ChatContentPart[];
        }>;
        stepDepth: number;
      }) => {
        const { assistantId, model, activeTools, history, stepDepth } = params;
        setStreaming(true);

        const controller = new AbortController();
        abortRef.current = controller;
        let accumulatedReply = '';
        let finalMeta: OmniRunMeta | undefined;

        try {
          const response = await authFetch('/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model,
              messages: history,
              stream: true,
              ...(activeTools.length > 0 && stepDepth < MAX_REACT_STEPS
                ? { omnirun_tools: activeTools }
                : {}),
              ...(selectedRagCollection
                ? {
                    omnirun_rag: {
                      collection: selectedRagCollection,
                      top_k: 5,
                      mode: 'hybrid',
                      include_citations: true,
                    },
                  }
                : {}),
            }),
            signal: controller.signal,
          });

          if (!response.ok) {
            let errorMessage = `Request failed (${response.status})`;
            try {
              const errJson = (await response.json()) as { error?: { message?: string } };
              if (errJson.error?.message) errorMessage = errJson.error.message;
            } catch {
              // ignore parse error
            }
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, error: errorMessage } : m))
            );
            setBubbleText(errorMessage);
            return;
          }

          const contentType = response.headers.get('content-type') || '';
          if (!contentType.includes('text/event-stream') || !response.body) {
            const json = (await response.json()) as {
              choices?: Array<{ message?: { content?: string } }>;
              omnirun_meta?: OmniRunMeta;
            };
            accumulatedReply = json.choices?.[0]?.message?.content || '';
            finalMeta = json.omnirun_meta;
          } else {
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';

            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });

              const lines = buffer.split('\n');
              buffer = lines.pop() ?? '';

              for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (payload === '[DONE]') continue;

                try {
                  const parsed = JSON.parse(payload) as {
                    choices?: Array<{ delta?: { content?: string } }>;
                    omnirun_meta?: OmniRunMeta;
                    error?: { message?: string };
                  };
                  if (parsed.error?.message) {
                    const errMsg = parsed.error.message;
                    setMessages((prev) =>
                      prev.map((m) => (m.id === assistantId ? { ...m, error: errMsg } : m))
                    );
                    setBubbleText(errMsg);
                    return;
                  }
                  const delta = parsed.choices?.[0]?.delta?.content;
                  if (typeof delta === 'string' && delta.length > 0) {
                    accumulatedReply += delta;
                    const streamedSnapshot = accumulatedReply;
                    setMessages((prev) =>
                      prev.map((m) =>
                        m.id === assistantId ? { ...m, content: streamedSnapshot } : m
                      )
                    );
                  }
                  if (parsed.omnirun_meta) {
                    finalMeta = parsed.omnirun_meta;
                  }
                } catch {
                  // ignore partial SSE chunk
                }
              }
            }
          }

          if (finalMeta) {
            setLastActiveEngine(finalMeta.engine);
            setLastActiveModelName(finalMeta.model);
          }

          const completedReply = accumulatedReply;

          if (activeTools.length > 0 && stepDepth < MAX_REACT_STEPS) {
            const parsedTurn = parseReActOutput(completedReply, activeTools);
            if (parsedTurn.kind === 'tool_call') {
              const descriptor = toolsRegistry?.tools.find((t) => t.id === parsedTurn.toolId);
              nextIdRef.current += 1;
              const stepId = `tool-${nextIdRef.current}-${stepDepth}`;
              const pendingStep: ToolStepRecord = {
                id: stepId,
                toolId: parsedTurn.toolId,
                displayName: descriptor?.displayName ?? parsedTurn.toolId,
                category: descriptor?.category ?? 'data',
                thought: parsedTurn.thought || undefined,
                args: parsedTurn.args,
                status: 'pending_approval',
              };

              reactSessionsRef.current[assistantId] = {
                model,
                activeTools,
                history: [
                  ...history,
                  { role: 'assistant', content: completedReply },
                ],
              };

              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? {
                        ...m,
                        content: '',
                        toolSteps: [...(m.toolSteps ?? []), pendingStep],
                        meta: finalMeta,
                      }
                    : m
                )
              );

              if (voicePrefsRef.current.voiceModeEnabled) {
                setBubbleText(`Confirm ${pendingStep.displayName}?`);
              }
              return;
            }

            const cleanFinal = parsedTurn.text || completedReply;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, content: cleanFinal, meta: finalMeta }
                  : m
              )
            );
            if (cleanFinal.trim()) {
              void speakReply(cleanFinal);
            }
            return;
          }

          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? { ...m, content: completedReply, meta: finalMeta }
                : m
            )
          );
          if (completedReply.trim()) {
            void speakReply(completedReply);
          }
        } catch (err) {
          if ((err as Error).name !== 'AbortError') {
            const message = err instanceof Error ? err.message : 'Streaming request failed.';
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, error: message } : m))
            );
            setBubbleText(message);
          }
        } finally {
          setStreaming(false);
          abortRef.current = null;
          onRequestCompleted();
        }
      };

      const handleApproveToolStep = async (messageId: string, step: ToolStepRecord) => {
        if (streaming) return;
        const session = reactSessionsRef.current[messageId];
        if (!session) return;

        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  toolSteps: m.toolSteps?.map((s) =>
                    s.id === step.id ? { ...s, status: 'running' } : s
                  ),
                }
              : m
          )
        );

        try {
          const res = await authFetch('/api/tools/execute', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              toolId: step.toolId,
              args: step.args,
              approved: true,
            }),
          });
          const result = (await res.json()) as ToolExecutionResult;

          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    toolSteps: m.toolSteps?.map((s) =>
                      s.id === step.id
                        ? {
                            ...s,
                            status: result.ok ? 'completed' : 'error',
                            summary: result.summary,
                            output: result.output,
                            error: result.error,
                            durationMs: result.durationMs,
                          }
                        : s
                    ),
                  }
                : m
            )
          );

          const observationText = formatToolObservationForModel({
            toolId: step.toolId,
            ok: result.ok,
            summary: result.summary,
            output: result.output,
            error: result.error,
          });

          const nextHistory = [
            ...session.history,
            { role: 'user' as const, content: observationText },
          ];
          const currentStepsCount =
            messages.find((m) => m.id === messageId)?.toolSteps?.length ?? 1;

          await runAssistantTurn({
            assistantId: messageId,
            model: session.model,
            activeTools: session.activeTools,
            history: nextHistory,
            stepDepth: currentStepsCount,
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Tool execution error.';
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    toolSteps: m.toolSteps?.map((s) =>
                      s.id === step.id ? { ...s, status: 'error', error: errMsg } : s
                    ),
                  }
                : m
            )
          );
        }
      };

      const handleDenyToolStep = async (messageId: string, step: ToolStepRecord) => {
        if (streaming) return;
        const session = reactSessionsRef.current[messageId];

        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  toolSteps: m.toolSteps?.map((s) =>
                    s.id === step.id
                      ? { ...s, status: 'denied', summary: 'Denied by user' }
                      : s
                  ),
                }
              : m
          )
        );

        if (!session) return;
        const observationText = formatToolObservationForModel({
          toolId: step.toolId,
          ok: false,
          denied: true,
        });
        await runAssistantTurn({
          assistantId: messageId,
          model: session.model,
          activeTools: session.activeTools,
          history: [...session.history, { role: 'user', content: observationText }],
          stepDepth: MAX_REACT_STEPS,
        });
      };

      const sendPrompt = async (promptText?: string) => {
        const text = (promptText ?? input).trim();
        const currentAttachments = promptText ? [] : attachments;
        if ((!text && currentAttachments.length === 0) || streaming) return;

        stopSpeaking();

        const finalPromptText =
          text ||
          (currentAttachments.some((a) => a.kind === 'image')
            ? 'Describe what you see in the attached image(s).'
            : 'Analyze the attached file(s).');

        nextIdRef.current += 1;
        const userId = `user-${nextIdRef.current}`;
        nextIdRef.current += 1;
        const assistantId = `asst-${nextIdRef.current}`;

        const userMsg: TranscriptMessage = {
          id: userId,
          role: 'user',
          content: finalPromptText,
          attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
        };
        const assistantPlaceholder: TranscriptMessage = {
          id: assistantId,
          role: 'assistant',
          content: '',
        };

        const apiMessages: Array<{
          role: 'system' | 'user' | 'assistant';
          content: string | ChatContentPart[];
        }> = [];
        if (systemPrompt.trim()) {
          apiMessages.push({ role: 'system', content: systemPrompt.trim() });
        }
        for (const m of [...messages, userMsg]) {
          apiMessages.push({
            role: m.role,
            content: buildOpenAIContent(m.content, m.attachments),
          });
        }

        setMessages((prev) => [...prev, userMsg, assistantPlaceholder]);
        if (!promptText) {
          setInput('');
          setAttachments([]);
          setAttachError(null);
        }

        await runAssistantTurn({
          assistantId,
          model: effectiveModel,
          activeTools: effectiveActiveTools,
          history: apiMessages,
          stepDepth: 0,
        });
      };

      useEffect(() => {
        sendPromptRef.current = sendPrompt;
      });

      useEffect(() => {
        startListeningRef.current = startListening;
      });

      const handleStop = () => {
        abortRef.current?.abort();
        stopSpeaking();
      };

  const handleClear = () => {
    if (streaming) {
      abortRef.current?.abort();
    }
    setMessages([]);
    setThreads((prev) => {
      const next = prev.filter((t) => t.id !== activeThreadId);
      persistThreadsSafe(next);
      return next;
    });
  };

  const copyApiExample = async () => {
    const baseUrl =
      typeof window !== 'undefined' ? `${window.location.origin}/v1` : 'http://localhost:3000/v1';
    const apiModel = selectedRagCollection
      ? `rag:${selectedRagCollection}@${effectiveModel}`
      : effectiveModel;
    const cmd = `curl ${baseUrl}/chat/completions \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${apiModel}","messages":[{"role":"user","content":"Hello OmniRun"}]}'\n\ncurl ${baseUrl}/embeddings \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"auto","input":"Semantic search vector"}'`;
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCurl(true);
      setTimeout(() => setCopiedCurl(false), 1800);
    } catch {
      // ignore clipboard failure
    }
  };

  return (
    <section
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setIsDragging(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer?.files?.length) {
          void addFiles(e.dataTransfer.files);
        }
      }}
      className={`relative flex h-[calc(100vh-8.25rem)] min-h-[600px] flex-col overflow-hidden rounded-xl border bg-[var(--bg-surface)] transition-colors duration-200 ${
        isDragging ? 'border-[var(--accent)]' : 'border-[var(--border-subtle)]'
      }`}
    >
      {/* Executive Chat Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => onThreadsOpenChange(!threadsOpen)}
            aria-pressed={threadsOpen}
            title={threadsOpen ? 'Close saved threads sidebar' : 'Open saved threads sidebar'}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              threadsOpen
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
            }`}
          >
            <History className="h-3.5 w-3.5" />
            Threads
            {threads.length > 0 && (
              <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                ({threads.length})
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={startNewThread}
            title="Start a new chat thread"
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            New
          </button>

          <button
            type="button"
            onClick={() => setShowApiSnippet((v) => !v)}
            className={`hidden md:inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 font-mono text-[11px] transition-colors whitespace-nowrap shrink-0 ${
              showApiSnippet
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Code2 className="h-3 w-3" />
            /v1 API
          </button>

          <button
            type="button"
            onClick={() => setShowToolsDrawer((v) => !v)}
            aria-pressed={showToolsDrawer}
            title="Enable or configure Open Tools (Weather, Search, RSS, Playwright, Home Assistant)"
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              showToolsDrawer || effectiveActiveTools.length > 0
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Wrench className="h-3.5 w-3.5" />
            Tools
            <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
              ({effectiveActiveTools.length})
            </span>
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-xs">
            <BookOpen
              className="h-3.5 w-3.5 shrink-0"
              style={{
                color: selectedRagCollection ? 'var(--accent)' : 'var(--text-muted)',
              }}
            />
            <label htmlFor="omnirun-rag-select" className="sr-only">
              Knowledge Base RAG context
            </label>
            <select
              id="omnirun-rag-select"
              value={selectedRagCollection}
              onChange={(e) => setSelectedRagCollection(e.target.value)}
              title="Attach a local Knowledge Base collection for Hybrid RAG grounding"
              className="max-w-[145px] bg-transparent font-mono text-[11px] text-[var(--text-primary)] focus:outline-none"
            >
              <option value="">No Knowledge</option>
              {ragCollections.map((col) => (
                <option key={col.id} value={col.id}>
                  KB: {col.name} ({col.chunkCount})
                </option>
              ))}
            </select>
          </div>

          <label htmlFor="omnirun-model-select" className="sr-only">
            Target model
          </label>
          <select
            id="omnirun-model-select"
            value={effectiveModel}
            onChange={(e) => setSelectedModel(e.target.value)}
            className="h-8 max-w-[210px] rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          >
            <option value="auto">
              auto (Smart Router · ≤{maxLocalTokens} tok)
            </option>
            <optgroup label="Configured GGUF (Local)">
              {configuredModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id} ({m.status === 'loaded' ? 'loaded' : runtimeMode === 'local' ? 'local' : 'sandbox'})
                </option>
              ))}
            </optgroup>
            {ollamaModels.length > 0 && (
              <optgroup label="Imported Ollama Blobs (Local)">
                {ollamaModels.map((om) => (
                  <option key={om.id} value={om.id}>
                    {om.id}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="Cloud (Gemini)">
              <option value="cloud" disabled={!cloudAvailable}>
                {cloudAvailable
                  ? `cloud (${defaultCloudModel})`
                  : 'Cloud (Gemini) — Offline Local Mode (No API Key)'}
              </option>
              {cloudAvailable && (
                <>
                  <option value={defaultCloudModel}>{defaultCloudModel}</option>
                  {reasoningCloudModel !== defaultCloudModel && (
                    <option value={reasoningCloudModel}>{reasoningCloudModel}</option>
                  )}
                </>
              )}
            </optgroup>
          </select>

          <button
            type="button"
            onClick={() => {
              const nextEnabled = !voicePrefs.voiceModeEnabled;
              if (!nextEnabled) {
                stopSpeaking();
                stopListening();
              }
              updateVoicePrefs({ voiceModeEnabled: nextEnabled });
            }}
            title="Toggle Voice Mode & Walking Anime Avatar Bot"
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              voicePrefs.voiceModeEnabled
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
            }`}
          >
            <AudioLines className="h-3.5 w-3.5" />
            Voice Bot
          </button>

          <button
            type="button"
            onClick={() => setShowVoiceSettings((v) => !v)}
            title="Voice & Avatar Settings"
            aria-label="Voice and avatar settings"
            className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border text-xs font-medium transition-colors shrink-0 ${
              showVoiceSettings
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Volume2 className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setShowSystemControls((v) => !v)}
            title="System prompt"
            aria-label="System prompt settings"
            className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border text-xs font-medium transition-colors shrink-0 ${
              showSystemControls || systemPrompt.trim()
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={handleClear}
            disabled={messages.length === 0 && !streaming}
            title="Clear current thread"
            aria-label="Clear current thread"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-40 shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Collapsible Voice & Avatar Settings */}
      {showVoiceSettings && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[var(--border-subtle)]">
            <div>
              <span className="font-semibold text-[var(--text-primary)]">Voice Mode &amp; Anime Bot</span>
              <span className="ml-2 font-mono text-[11px] text-[var(--text-muted)]">
                {cloudAvailable ? 'Hybrid Browser + Gemini Audio' : 'Offline Browser Speech Only'}
              </span>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={voicePrefs.handsFreeLoop}
                onChange={(e) => updateVoicePrefs({ handsFreeLoop: e.target.checked })}
                className="h-3.5 w-3.5 rounded border-[var(--border-strong)] bg-[var(--bg-elevated)] accent-[var(--accent)]"
              />
              Hands-free loop (auto-listen after speaking)
            </label>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div>
              <label className="block text-[11px] font-medium text-[var(--text-muted)]">Speech Input</label>
              <select
                value={voicePrefs.sttEngine}
                onChange={(e) => updateVoicePrefs({ sttEngine: e.target.value as VoiceSttEngine })}
                className="mt-1 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="auto">Auto (Browser + Gemini)</option>
                <option value="browser">Browser Speech (Offline)</option>
                <option value="gemini" disabled={!cloudAvailable}>
                  Gemini Transcribe
                </option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-[var(--text-muted)]">Voice Output</label>
              <select
                value={voicePrefs.ttsEngine}
                onChange={(e) => updateVoicePrefs({ ttsEngine: e.target.value as VoiceTtsEngine })}
                className="mt-1 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="auto">Auto (Gemini + Browser)</option>
                <option value="browser">Browser Speech (Offline)</option>
                <option value="gemini" disabled={!cloudAvailable}>
                  Gemini Flash Lite TTS
                </option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-[var(--text-muted)]">Gemini Voice</label>
              <select
                value={voicePrefs.geminiVoice}
                disabled={!cloudAvailable || voicePrefs.ttsEngine === 'browser'}
                onChange={(e) => updateVoicePrefs({ geminiVoice: e.target.value as GeminiTtsVoice })}
                className="mt-1 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] disabled:opacity-50 focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="Kore">Kore (Bright)</option>
                <option value="Zephyr">Zephyr (Airy)</option>
                <option value="Puck">Puck (Playful)</option>
                <option value="Fenrir">Fenrir (Deep)</option>
                <option value="Charon">Charon (Calm)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-[var(--text-muted)]">Avatar Walk Mode</label>
              <select
                value={voicePrefs.roamMode}
                onChange={(e) => updateVoicePrefs({ roamMode: e.target.value as AvatarRoamMode })}
                className="mt-1 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="walkway">Bottom Walkway</option>
                <option value="free">Free Screen Roam</option>
                <option value="pinned">Pinned Position</option>
              </select>
            </div>
          </div>
        </div>
      )}

      {/* Collapsible OpenAI API Snippet */}
      {showApiSnippet && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              OpenAI-Compatible Endpoints (/v1/chat/completions &amp; /v1/embeddings)
            </span>
            <button
              type="button"
              onClick={copyApiExample}
              className="inline-flex items-center gap-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {copiedCurl ? (
                <Check className="h-3.5 w-3.5" style={{ color: 'var(--status-local-text)' }} />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copiedCurl ? 'Copied' : 'Copy cURL'}
            </button>
          </div>
          <pre className="mt-2 overflow-x-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono text-[11px] text-[var(--text-primary)]">
            {`POST /v1/chat/completions  |  POST /v1/embeddings  |  GET /v1/models\nbaseURL: "${typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000'}/v1"   model: "${selectedRagCollection ? `rag:${selectedRagCollection}@${effectiveModel}` : effectiveModel}"`}
          </pre>
        </div>
      )}

      {/* Collapsible Open Tools Drawer */}
      {showToolsDrawer && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[var(--border-subtle)]">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-[var(--text-primary)]">
                Open Tools (Local ReAct Engine)
              </span>
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--text-muted)]">
                <ShieldCheck className="h-3 w-3" style={{ color: 'var(--status-local-text)' }} />
                Confirmation required before every run
              </span>
            </div>
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              {toolsRegistry?.playwright.available ? 'Playwright Chromium Ready' : 'Playwright HTTP Fallback'}
            </span>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {(toolsRegistry?.tools ?? []).map((tool) => {
              const checked = effectiveActiveTools.includes(tool.id);
              const disabled = !tool.enabled;
              return (
                <label
                  key={tool.id}
                  className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 transition-colors ${
                    disabled
                      ? 'cursor-not-allowed border-[var(--border-subtle)] bg-[var(--bg-surface)] opacity-45'
                      : checked
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={checked}
                    onChange={() => toggleToolSelection(tool.id)}
                    className="mt-0.5 h-3.5 w-3.5 rounded border-[var(--border-strong)] bg-[var(--bg-elevated)] accent-[var(--accent)]"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="font-medium text-[var(--text-primary)] truncate">
                        {tool.displayName}
                      </span>
                      <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0">
                        {tool.category === 'physical' ? 'physical' : tool.category}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                      {tool.statusHint ?? tool.id}
                    </div>
                  </div>
                </label>
              );
            })}
          </div>
        </div>
      )}

      {/* Collapsible System Prompt */}
      {showSystemControls && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3">
          <label htmlFor="omnirun-system-prompt" className="block text-[11px] font-medium text-[var(--text-muted)]">
            Optional System Prompt Override
          </label>
          <input
            id="omnirun-system-prompt"
            type="text"
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            placeholder="e.g. You are a concise systems architect. Always answer with runnable code."
            className="mt-1.5 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
          />
        </div>
      )}

      {/* Middle Body: Independently Collapsible Saved Threads Drawer + Transcript */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {threadsOpen && (
          <aside
            aria-label="Saved sessions sidebar"
            className="flex w-64 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
          >
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-3">
              <span className="text-xs font-semibold text-[var(--text-primary)]">Saved Sessions</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={exportMarkdown}
                  disabled={messages.length === 0}
                  title="Export active thread as Markdown"
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <Download className="h-2.5 w-2.5" />
                  .md
                </button>
                <button
                  type="button"
                  onClick={exportJson}
                  disabled={messages.length === 0}
                  title="Export active thread as JSON"
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <Download className="h-2.5 w-2.5" />
                  .json
                </button>
                <button
                  type="button"
                  onClick={() => onThreadsOpenChange(false)}
                  title="Close threads sidebar"
                  aria-label="Close threads sidebar"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <PanelLeftClose className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto">
              {threads.length === 0 ? (
                <div className="p-4 text-center text-xs text-[var(--text-muted)]">
                  Sent prompts automatically save here for offline recall and export.
                </div>
              ) : (
                threads.map((thread) => {
                  const isActive = thread.id === activeThreadId;
                  return (
                    <div
                      key={thread.id}
                      className={`group flex items-start justify-between gap-2 px-3.5 py-3 transition-colors ${
                        isActive ? 'bg-[var(--bg-hover)]' : 'hover:bg-[var(--bg-elevated)]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => selectThread(thread)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                          {thread.title}
                        </div>
                        <div className="mt-1 flex items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                          <span>{thread.messages.length} msgs</span>
                          <span aria-hidden="true">·</span>
                          <span className="truncate">{formatThreadDate(thread.updatedAt)}</span>
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => deleteThread(thread.id)}
                        aria-label={`Delete thread ${thread.title}`}
                        className="rounded p-1 text-[var(--text-muted)] opacity-0 transition-opacity hover:text-[var(--status-err-text)] group-hover:opacity-100"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}

        {/* Transcript */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto px-5 py-5 space-y-5">
          {messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center text-center px-6">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--accent)]">
                {cloudAvailable ? <Sparkles className="h-5 w-5" /> : <Cpu className="h-5 w-5" />}
              </div>
              <h2 className="mt-4 text-base font-semibold tracking-tight text-[var(--text-primary)]">
                Hybrid Local &amp; Cloud Inference Studio
              </h2>
              <p className="mt-1.5 max-w-lg text-xs leading-relaxed text-[var(--text-secondary)]">
                {cloudAvailable
                  ? 'Speak with the Voice Bot, attach photos, PDFs, or source files, or test smart routing between local GGUFs and Gemini reasoning models.'
                  : 'Offline Local Mode is active. 100% of prompts, voice interactions, and supported attachments route directly to local llama-server runtimes.'}
              </p>

              <div className="mt-6 grid w-full max-w-xl grid-cols-1 gap-3 sm:grid-cols-2">
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => void sendPrompt(item.prompt)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 text-left transition-colors hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)]"
                  >
                    <div className="text-xs font-semibold text-[var(--text-primary)]">{item.label}</div>
                    <div className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                      {item.prompt}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                {msg.role === 'user' ? (
                  <div className="max-w-[85%] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 py-3 text-sm leading-relaxed text-[var(--text-primary)]">
                    {msg.attachments && msg.attachments.length > 0 && (
                      <div className="mb-2.5 flex flex-wrap gap-2">
                        {msg.attachments.map((att) =>
                          att.kind === 'image' && att.dataUrl ? (
                            <div
                              key={att.id}
                              className="overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-code)]"
                            >
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={att.dataUrl}
                                alt={att.name}
                                className="max-h-40 max-w-[220px] object-contain"
                              />
                              <div className="px-2 py-1 font-mono text-[10px] text-[var(--text-muted)] truncate max-w-[220px]">
                                {att.name}
                              </div>
                            </div>
                          ) : (
                            <div
                              key={att.id}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                            >
                              <FileText className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />
                              <span className="truncate max-w-[180px]">{att.name}</span>
                              <span className="text-[10px] text-[var(--text-muted)] tabular-nums">
                                {formatFileSize(att.sizeBytes)}
                              </span>
                            </div>
                          )
                        )}
                      </div>
                    )}
                    <div className="whitespace-pre-wrap">{msg.content}</div>
                  </div>
                ) : (
                  <div className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-4 space-y-3">
                    {msg.toolSteps && msg.toolSteps.length > 0 && (
                      <div className="space-y-2.5">
                        {msg.toolSteps.map((step) => {
                          const isPending = step.status === 'pending_approval';
                          const isRunning = step.status === 'running';
                          const isCompleted = step.status === 'completed';
                          const isDenied = step.status === 'denied';
                          const obsOpen = Boolean(expandedObservations[step.id]);

                          return (
                            <div
                              key={step.id}
                              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3.5 text-xs"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2 min-w-0">
                                  {isPending ? (
                                    <ShieldAlert
                                      className="h-3.5 w-3.5 shrink-0"
                                      style={{ color: 'var(--status-warn-text)' }}
                                    />
                                  ) : isRunning ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)] shrink-0" />
                                  ) : isCompleted ? (
                                    <Check
                                      className="h-3.5 w-3.5 shrink-0"
                                      style={{ color: 'var(--status-local-text)' }}
                                    />
                                  ) : (
                                    <Ban
                                      className="h-3.5 w-3.5 shrink-0"
                                      style={{ color: 'var(--status-err-text)' }}
                                    />
                                  )}

                                  <span className="font-semibold text-[var(--text-primary)]">
                                    {step.displayName}
                                  </span>
                                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                                    {step.toolId}
                                  </span>
                                  <span
                                    className="rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium"
                                    style={
                                      step.category === 'physical'
                                        ? {
                                            backgroundColor: 'var(--status-warn-bg)',
                                            borderColor: 'var(--status-warn-border)',
                                            color: 'var(--status-warn-text)',
                                          }
                                        : {
                                            backgroundColor: 'var(--status-cloud-bg)',
                                            borderColor: 'var(--status-cloud-border)',
                                            color: 'var(--status-cloud-text)',
                                          }
                                    }
                                  >
                                    {step.category === 'physical' ? 'Physical Task' : 'Live Tool'}
                                  </span>
                                </div>

                                <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                                  {isPending
                                    ? 'Confirmation required'
                                    : isRunning
                                      ? 'Executing...'
                                      : isDenied
                                        ? 'Denied'
                                        : step.durationMs
                                          ? `${step.durationMs} ms`
                                          : step.status}
                                </span>
                              </div>

                              {step.thought && (
                                <p className="mt-1.5 text-[11px] text-[var(--text-secondary)]">
                                  {step.thought}
                                </p>
                              )}

                              <pre className="mt-2 overflow-x-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2.5 py-2 font-mono text-[11px] text-[var(--text-primary)]">
                                {JSON.stringify(step.args, null, 2)}
                              </pre>

                              {isPending && (
                                <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                                  <button
                                    type="button"
                                    disabled={streaming}
                                    onClick={() => void handleDenyToolStep(msg.id, step)}
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
                                  >
                                    <Ban className="h-3.5 w-3.5" />
                                    Deny
                                  </button>
                                  <button
                                    type="button"
                                    disabled={streaming}
                                    onClick={() => void handleApproveToolStep(msg.id, step)}
                                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)] transition-colors"
                                  >
                                    <Play className="h-3.5 w-3.5" />
                                    Approve &amp; Run
                                  </button>
                                </div>
                              )}

                              {(step.summary || step.error) && !isPending && (
                                <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 text-[11px]">
                                  <span
                                    className="truncate"
                                    style={{
                                      color: step.error
                                        ? 'var(--status-err-text)'
                                        : 'var(--text-secondary)',
                                    }}
                                  >
                                    {step.error || step.summary}
                                  </span>
                                  {step.output !== undefined && step.output !== null && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedObservations((prev) => ({
                                          ...prev,
                                          [step.id]: !obsOpen,
                                        }))
                                      }
                                      className="inline-flex items-center gap-1 font-mono text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)] shrink-0"
                                    >
                                      {obsOpen ? 'Hide output' : 'View output'}
                                      {obsOpen ? (
                                        <ChevronUp className="h-3 w-3" />
                                      ) : (
                                        <ChevronDown className="h-3 w-3" />
                                      )}
                                    </button>
                                  )}
                                </div>
                              )}

                              {isCompleted && hasStructuredToolPreview(step.output) && (
                                <ToolResultPreview output={step.output} />
                              )}

                              {obsOpen && step.output !== undefined && step.output !== null && (
                                <pre className="mt-2 max-h-48 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                                  {typeof step.output === 'string'
                                    ? step.output
                                    : JSON.stringify(step.output, null, 2)}
                                </pre>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {msg.error ? (
                      <div className="text-xs font-medium" style={{ color: 'var(--status-err-text)' }}>
                        {msg.error}
                      </div>
                    ) : msg.content ? (
                      <div className="text-sm leading-relaxed text-[var(--text-primary)] space-y-2.5">
                        <Markdown
                          components={{
                            pre({ children }) {
                              return <>{children}</>;
                            },
                            code({ className, children }) {
                              const isBlock = Boolean(className) || String(children).includes('\n');
                              if (isBlock) {
                                return <CodeBlock className={className}>{children}</CodeBlock>;
                              }
                              return (
                                <code className="rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-xs text-[var(--text-primary)]">
                                  {children}
                                </code>
                              );
                            },
                            p({ children }) {
                              return <p className="leading-relaxed">{children}</p>;
                            },
                            ul({ children }) {
                              return <ul className="list-disc pl-5 space-y-1">{children}</ul>;
                            },
                            ol({ children }) {
                              return <ol className="list-decimal pl-5 space-y-1">{children}</ol>;
                            },
                            h1({ children }) {
                              return <h3 className="text-base font-semibold text-[var(--text-primary)] mt-2">{children}</h3>;
                            },
                            h2({ children }) {
                              return <h4 className="text-sm font-semibold text-[var(--text-primary)] mt-2">{children}</h4>;
                            },
                            h3({ children }) {
                              return <h5 className="text-sm font-medium text-[var(--text-primary)] mt-1">{children}</h5>;
                            },
                          }}
                        >
                          {msg.content}
                        </Markdown>
                      </div>
                    ) : msg.toolSteps?.some((s) => s.status === 'pending_approval') ? null : (
                      <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Generating response...
                      </div>
                    )}

                    {msg.meta?.rag && (
                      <div className="mt-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            <BookOpen className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />
                            <span className="font-mono font-medium text-[var(--text-primary)]">
                              rag:{msg.meta.rag.collection}
                            </span>
                            <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                              {msg.meta.rag.retrievedChunks} source
                              {msg.meta.rag.retrievedChunks === 1 ? '' : 's'} · {msg.meta.rag.mode}{' '}
                              · {msg.meta.rag.latencyMs} ms
                            </span>
                          </div>
                          {msg.meta.rag.citations.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedCitations((prev) => ({
                                  ...prev,
                                  [msg.id]: !prev[msg.id],
                                }))
                              }
                              className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--accent)] hover:underline"
                            >
                              {expandedCitations[msg.id] ? 'Hide sources' : 'View sources'}
                              {expandedCitations[msg.id] ? (
                                <ChevronUp className="h-3 w-3" />
                              ) : (
                                <ChevronDown className="h-3 w-3" />
                              )}
                            </button>
                          )}
                        </div>

                        {expandedCitations[msg.id] && msg.meta.rag.citations.length > 0 && (
                          <div className="mt-2.5 space-y-2 border-t border-[var(--border-subtle)] pt-2.5">
                            {msg.meta.rag.citations.map((cit) => (
                              <div
                                key={cit.chunkId}
                                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                                  <span className="text-[var(--text-primary)] truncate">
                                    <span className="text-[var(--accent)] font-semibold">
                                      [{cit.index}]
                                    </span>{' '}
                                    {cit.relativePath}:L{cit.startLine}-L{cit.endLine}
                                    {cit.symbolName ? ` (${cit.symbolName})` : ''}
                                  </span>
                                  <span className="text-[10px] text-[var(--text-muted)] tabular-nums shrink-0">
                                    score {cit.score.toFixed(3)}
                                  </span>
                                </div>
                                <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]">
                                  {cit.excerpt}
                                </pre>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {msg.meta && (
                      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3 text-[11px]">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span
                            className="rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap"
                            style={
                              msg.meta.engine === 'local'
                                ? {
                                    backgroundColor: 'var(--status-local-bg)',
                                    borderColor: 'var(--status-local-border)',
                                    color: 'var(--status-local-text)',
                                  }
                                : {
                                    backgroundColor: 'var(--status-cloud-bg)',
                                    borderColor: 'var(--status-cloud-border)',
                                    color: 'var(--status-cloud-text)',
                                  }
                            }
                          >
                            {msg.meta.engine === 'local' ? 'LOCAL' : 'CLOUD'}
                          </span>
                          <span className="font-mono font-medium text-[var(--text-primary)]">
                            {msg.meta.model}
                          </span>
                          <span aria-hidden="true" className="text-[var(--text-muted)]">·</span>
                          <span className="text-[var(--text-secondary)] truncate">{msg.meta.reason}</span>
                        </div>

                        <div className="font-mono text-[var(--text-muted)] tabular-nums whitespace-nowrap shrink-0">
                          {msg.meta.tokens_per_sec.toFixed(1)} tok/s · {msg.meta.latency_ms} ms
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </div>

      {/* Executive Composer */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void sendPrompt();
        }}
        className="border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-4"
      >
        {voiceError && (
          <div
            className="mb-2.5 flex items-center justify-between rounded-lg border px-3 py-2 text-xs"
            style={{
              backgroundColor: 'var(--status-err-bg)',
              borderColor: 'var(--status-err-border)',
              color: 'var(--status-err-text)',
            }}
          >
            <span>{voiceError}</span>
            <button
              type="button"
              onClick={() => setVoiceError(null)}
              aria-label="Dismiss voice error"
              className="opacity-80 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {attachError && (
          <div
            className="mb-2.5 flex items-center justify-between rounded-lg border px-3 py-2 text-xs"
            style={{
              backgroundColor: 'var(--status-err-bg)',
              borderColor: 'var(--status-err-border)',
              color: 'var(--status-err-text)',
            }}
          >
            <span>{attachError}</span>
            <button
              type="button"
              onClick={() => setAttachError(null)}
              aria-label="Dismiss attachment error"
              className="opacity-80 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {attachments.length > 0 && (
          <div className="mb-3 flex flex-wrap gap-2">
            {attachments.map((att) => (
              <div
                key={att.id}
                className="flex items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5"
              >
                {att.kind === 'image' ? (
                  <>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={att.dataUrl}
                      alt={att.name}
                      className="h-8 w-8 rounded object-cover"
                    />
                  </>
                ) : (
                  <FileText className="h-4 w-4 text-[var(--accent)] shrink-0" />
                )}
                <div className="min-w-0">
                  <div className="max-w-[140px] truncate font-mono text-[11px] text-[var(--text-primary)]">
                    {att.name}
                  </div>
                  <div className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                    {formatFileSize(att.sizeBytes)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                  }
                  aria-label={`Remove ${att.name}`}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        <input
          ref={photoInputRef}
          type="file"
          multiple
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={(e) => {
            if (e.target.files) void addFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".pdf,.txt,.md,.json,.yaml,.yml,.ts,.tsx,.js,.jsx,.py,.rs,.go,.csv,.log,.sh,.sql,.html,.css,application/pdf,text/*"
          className="hidden"
          onChange={(e) => {
            if (e.target.files) void addFiles(e.target.files);
            e.target.value = '';
          }}
        />

        <div className="flex items-end gap-2.5">
          <div className="flex items-center gap-1.5 shrink-0 pb-0.5">
            <button
              type="button"
              onClick={toggleListening}
              disabled={streaming || isTranscribing}
              title={isListening ? 'Stop voice input' : 'Voice input (also wakes Anime Voice Bot)'}
              aria-label={isListening ? 'Stop voice input' : 'Start voice input'}
              style={
                isListening
                  ? {
                      backgroundColor: 'var(--status-local-bg)',
                      borderColor: 'var(--status-local-border)',
                      color: 'var(--status-local-text)',
                    }
                  : undefined
              }
              className={`inline-flex h-10 w-10 items-center justify-center rounded-lg border transition-colors disabled:opacity-40 ${
                isListening
                  ? ''
                  : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]'
              }`}
            >
              {isTranscribing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : isListening ? (
                <MicOff className="h-4 w-4" />
              ) : (
                <Mic className="h-4 w-4" />
              )}
            </button>
            <button
              type="button"
              onClick={() => photoInputRef.current?.click()}
              disabled={streaming}
              title="Attach photo / image"
              aria-label="Attach photo"
              className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-border)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <ImagePlus className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={streaming}
              title="Attach file (PDF, code, text)"
              aria-label="Attach file"
              className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-border)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <Paperclip className="h-4 w-4" />
            </button>
          </div>

          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendPrompt();
              }
            }}
            placeholder={
              isListening
                ? 'Listening… speak now or click Mic to send'
                : cloudAvailable
                  ? 'Ask by word or voice, drop/paste a photo, or attach a file...'
                  : 'Send words or voice to local llama-server (Offline Local Mode)...'
            }
            className="min-h-[44px] flex-1 resize-none rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
          />

          {streaming ? (
            <button
              type="button"
              onClick={handleStop}
              style={{
                backgroundColor: 'var(--status-err-bg)',
                borderColor: 'var(--status-err-border)',
                color: 'var(--status-err-text)',
              }}
              className="inline-flex h-10 items-center gap-1.5 rounded-lg border px-4 text-xs font-medium transition-opacity hover:opacity-90 whitespace-nowrap shrink-0"
            >
              <Square className="h-3.5 w-3.5" />
              Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim() && attachments.length === 0}
              className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 text-xs font-medium text-white transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
            >
              <ArrowUp className="h-3.5 w-3.5" />
              Send
            </button>
          )}
        </div>
        <div className="mt-2 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
          <span>
            {isListening
              ? 'Voice capture active · Speak clearly'
              : isTranscribing
                ? 'Transcribing audio…'
                : isSpeaking
                  ? 'Avatar speaking · Click Voice Bot or Stop to interrupt'
                  : 'Enter to send · Mic for voice · Ctrl/Cmd+\\ for Focus Mode'}
          </span>
          <span className="font-mono tabular-nums">~{estTokens} est. tokens</span>
        </div>
      </form>

      <AnimeVoiceBot
        visible={voicePrefs.voiceModeEnabled}
        botState={
          (isListening
            ? 'listening'
            : streaming || isTranscribing
              ? 'thinking'
              : isSpeaking
                ? 'speaking'
                : 'idle') as AvatarBotState
        }
        roamMode={voicePrefs.roamMode}
        mouthLevelRef={mouthLevelRef}
        bubbleText={bubbleText}
        interimTranscript={interimTranscript}
        activeEngine={lastActiveEngine}
        activeModelName={lastActiveModelName}
        isListening={isListening}
        isSpeaking={isSpeaking}
        voiceMuted={voiceMuted}
        onToggleListening={toggleListening}
        onStopSpeaking={stopSpeaking}
        onToggleMute={() => {
          const next = !voiceMuted;
          if (next) stopSpeaking();
          setVoiceMuted(next);
        }}
        onSendWordPrompt={(wordText) => {
          void sendPrompt(wordText);
        }}
        onCycleRoamMode={() => {
          const nextMode: AvatarRoamMode =
            voicePrefs.roamMode === 'walkway'
              ? 'free'
              : voicePrefs.roamMode === 'free'
                ? 'pinned'
                : 'walkway';
          updateVoicePrefs({ roamMode: nextMode });
        }}
        onCloseBot={() => {
          stopSpeaking();
          stopListening();
          updateVoicePrefs({ voiceModeEnabled: false });
        }}
      />
    </section>
  );
}
