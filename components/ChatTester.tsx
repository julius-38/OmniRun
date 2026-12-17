'use client';

import { ArrowUp, Check, Copy, Cpu, Loader2, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import type {
  ConfiguredModelState,
  OllamaModelInfo,
  OmniRunMeta,
  RuntimeMode,
} from '@/lib/types';

interface ChatTesterProps {
  runtimeMode: RuntimeMode;
  cloudAvailable: boolean;
  configuredModels: ConfiguredModelState[];
  ollamaModels: OllamaModelInfo[];
  defaultCloudModel: string;
  reasoningCloudModel: string;
  maxLocalTokens: number;
  onRequestCompleted: () => void;
}

interface TranscriptMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  meta?: OmniRunMeta;
  error?: string;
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
    <div className="my-2.5 overflow-hidden rounded-md border border-[#27272F] bg-[#09090B]">
      <div className="flex items-center justify-between border-b border-[#1E1E24] px-3 py-1.5 text-[11px] text-[#71717A]">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 text-[#A1A1AA] hover:text-[#FAFAFA]"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-[#E4E4E7]">
        <code>{text}</code>
      </pre>
    </div>
  );
}

const STARTER_PROMPTS = [
  {
    label: 'Fast Local / Flash Query',
    prompt: 'Explain KV caching in transformer inference in 3 concise bullet points.',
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
  onRequestCompleted,
}: ChatTesterProps) {
  const [selectedModel, setSelectedModel] = useState<string>('auto');
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const effectiveModel =
    !cloudAvailable && (selectedModel === 'cloud' || selectedModel.startsWith('gemini-'))
      ? 'auto'
      : selectedModel;

  const nextIdRef = useRef(0);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, streaming]);

  const estTokens = Math.ceil(input.length / 4);

  const sendPrompt = async (promptText?: string) => {
    const text = (promptText ?? input).trim();
    if (!text || streaming) return;

    nextIdRef.current += 1;
    const userId = `user-${nextIdRef.current}`;
    nextIdRef.current += 1;
    const assistantId = `asst-${nextIdRef.current}`;

    const userMsg: TranscriptMessage = {
      id: userId,
      role: 'user',
      content: text,
    };
    const assistantPlaceholder: TranscriptMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
    };

    const historyForApi = [...messages, userMsg].map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setMessages((prev) => [...prev, userMsg, assistantPlaceholder]);
    if (!promptText) setInput('');
    setStreaming(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const response = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: effectiveModel,
          messages: historyForApi,
          stream: true,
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
        return;
      }

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('text/event-stream') || !response.body) {
        const json = (await response.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          omnirun_meta?: OmniRunMeta;
        };
        const content = json.choices?.[0]?.message?.content || '';
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId ? { ...m, content, meta: json.omnirun_meta } : m
          )
        );
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finalMeta: OmniRunMeta | undefined;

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
              continue;
            }
            const delta = parsed.choices?.[0]?.delta?.content;
            if (typeof delta === 'string' && delta.length > 0) {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, content: m.content + delta } : m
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

      if (finalMeta) {
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, meta: finalMeta } : m))
        );
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        const message = err instanceof Error ? err.message : 'Streaming request failed.';
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, error: message } : m))
        );
      }
    } finally {
      setStreaming(false);
      abortRef.current = null;
      onRequestCompleted();
    }
  };

  const handleClear = () => {
    if (streaming) {
      abortRef.current?.abort();
    }
    setMessages([]);
  };

  return (
    <section className="flex h-[calc(100vh-8.5rem)] min-h-[580px] flex-col rounded-lg border border-[#1E1E24] bg-[#111114]">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1E1E24] px-4 py-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <h1 className="text-sm font-semibold text-[#FAFAFA] whitespace-nowrap">
            Live Chat Tester
          </h1>
          <span className="hidden sm:inline font-mono text-xs text-[#71717A] whitespace-nowrap">
            /v1/chat/completions
          </span>
        </div>

        <div className="flex items-center gap-2">
          <label htmlFor="omnirun-model-select" className="sr-only">
            Target model
          </label>
          <select
            id="omnirun-model-select"
            value={effectiveModel}
            onChange={(e) => setSelectedModel(e.target.value)}
            className="rounded border border-[#27272F] bg-[#16161B] px-2.5 py-1.5 font-mono text-xs text-[#FAFAFA] focus:border-[#6366F1] focus:outline-none"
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
            onClick={handleClear}
            disabled={messages.length === 0 && !streaming}
            title="Clear conversation"
            className="inline-flex items-center gap-1 rounded border border-[#27272F] bg-[#16161B] px-2.5 py-1.5 text-xs font-medium text-[#A1A1AA] hover:text-[#FAFAFA] disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear
          </button>
        </div>
      </div>

      {/* Transcript */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center px-4">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#27272F] bg-[#16161B] text-[#6366F1]">
              {cloudAvailable ? <Sparkles className="h-5 w-5" /> : <Cpu className="h-5 w-5" />}
            </div>
            <h2 className="mt-3 text-sm font-semibold text-[#FAFAFA]">
              Test Hybrid Inference Routing
            </h2>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-[#A1A1AA]">
              {cloudAvailable
                ? 'In auto mode, prompts under the token budget route to local llama-server (with automatic cloud fallback if in sandbox), while complexity triggers route to cloud reasoning.'
                : 'Offline Local Mode is active. 100% of requests route directly to your local llama-server instances.'}
            </p>

            <div className="mt-5 grid w-full max-w-lg grid-cols-1 gap-2 sm:grid-cols-2">
              {STARTER_PROMPTS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => void sendPrompt(item.prompt)}
                  className="rounded-md border border-[#1E1E24] bg-[#16161B] p-3 text-left transition-colors hover:border-[#6366F1]/50 hover:bg-[#1A1A22]"
                >
                  <div className="text-[11px] font-medium text-[#FAFAFA]">{item.label}</div>
                  <div className="mt-1 line-clamp-2 text-xs text-[#A1A1AA]">{item.prompt}</div>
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
                <div className="max-w-[85%] rounded-lg border border-[#27272F] bg-[#18181F] px-3.5 py-2.5 text-sm leading-relaxed text-[#FAFAFA]">
                  {msg.content}
                </div>
              ) : (
                <div className="w-full rounded-lg border border-[#1E1E24] bg-[#0D0D10] px-4 py-3">
                  {msg.error ? (
                    <div className="text-xs text-red-400">{msg.error}</div>
                  ) : msg.content ? (
                    <div className="text-sm leading-relaxed text-[#E4E4E7] space-y-2">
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
                              <code className="rounded bg-[#18181F] px-1.5 py-0.5 font-mono text-xs text-[#FAFAFA]">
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
                            return <h3 className="text-base font-semibold text-[#FAFAFA] mt-2">{children}</h3>;
                          },
                          h2({ children }) {
                            return <h4 className="text-sm font-semibold text-[#FAFAFA] mt-2">{children}</h4>;
                          },
                          h3({ children }) {
                            return <h5 className="text-sm font-medium text-[#FAFAFA] mt-1">{children}</h5>;
                          },
                        }}
                      >
                        {msg.content}
                      </Markdown>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 text-xs text-[#71717A]">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Generating response...
                    </div>
                  )}

                  {msg.meta && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#1E1E24] pt-2.5 text-[11px]">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap ${
                            msg.meta.engine === 'local'
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                              : 'border-sky-500/30 bg-sky-500/10 text-sky-400'
                          }`}
                        >
                          {msg.meta.engine === 'local' ? 'LOCAL' : 'CLOUD'}
                        </span>
                        <span className="font-mono text-[#FAFAFA]">{msg.meta.model}</span>
                        <span aria-hidden="true" className="text-[#52525B]">·</span>
                        <span className="text-[#A1A1AA] truncate">{msg.meta.reason}</span>
                      </div>

                      <div className="font-mono text-[#A1A1AA] tabular-nums whitespace-nowrap shrink-0">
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

      {/* Composer */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void sendPrompt();
        }}
        className="border-t border-[#1E1E24] bg-[#0D0D10] p-3"
      >
        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendPrompt();
              }
            }}
            placeholder={
              cloudAvailable
                ? 'Send a prompt (include "architect", "debug", or "refactor" to test reasoning routing)...'
                : 'Send a prompt to local llama-server (Offline Local Mode)...'
            }
            className="min-h-[44px] flex-1 resize-none rounded-md border border-[#27272F] bg-[#16161B] px-3 py-2 text-sm text-[#FAFAFA] placeholder:text-[#71717A] focus:border-[#6366F1] focus:outline-none"
          />
          <button
            type="submit"
            disabled={!input.trim() || streaming}
            className="inline-flex h-10 items-center gap-1.5 rounded-md bg-[#6366F1] px-4 text-xs font-medium text-white transition-colors hover:bg-[#5558E6] disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
          >
            {streaming ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ArrowUp className="h-3.5 w-3.5" />
            )}
            Send
          </button>
        </div>
        <div className="mt-1.5 flex items-center justify-between text-[11px] text-[#71717A]">
          <span>Enter to send · Shift+Enter for newline</span>
          <span className="font-mono tabular-nums">~{estTokens} est. tokens</span>
        </div>
      </form>
    </section>
  );
}
