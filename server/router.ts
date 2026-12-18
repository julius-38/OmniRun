import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import express, { type Request, type Response } from 'express';
import { buildReActSystemPrompt } from '../lib/reactTools';
import type {
  ChatContentPart,
  ChatMessage,
  OmniRunMeta,
  OmniRunRagRequestOptions,
  RagRetrievalMode,
} from '../lib/types';
import { getConfig } from './config';
import { llamaManager, QueueBackpressureError } from './llamaManager';
import { observability } from './observability';
import { getDiscoveredOllamaModels } from './ollamaScanner';
import {
  buildRagGroundedPrompt,
  parseRagVirtualModel,
  ragManager,
} from './ragManager';
import {
  type AuthenticatedContext,
  getClientIp,
  securityManager,
} from './securityManager';
import { getRecentTelemetry, recordTelemetry } from './telemetry';
import { getToolsRegistryPayload } from './tools';

export function isCloudAvailable(): boolean {
  return Boolean(securityManager.resolveServerSecret('GEMINI_API_KEY'));
}

let cachedClient: GoogleGenAI | null = null;
let cachedKey = '';

function getGeminiClient(): GoogleGenAI | null {
  const key = securityManager.resolveServerSecret('GEMINI_API_KEY');
  if (!key) return null;
  if (!cachedClient || cachedKey !== key) {
    cachedClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedKey = key;
  }
  return cachedClient;
}

type GeminiContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mime_type: string; data: string }
  | { type: 'document'; mime_type: string; data: string };

type GeminiTurnBlock = {
  type: 'user_input' | 'model_output';
  content: GeminiContentBlock[];
};

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(url);
  if (!match) return null;
  return { mimeType: match[1], data: match[2] };
}

function messageTextOnly(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .map((part) => {
      if (part.type === 'text') return part.text;
      if (part.type === 'file' && !part.file.mimeType.startsWith('image/') && part.file.mimeType !== 'application/pdf') {
        return part.file.data;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function estimateTokensFromMessages(messages: ChatMessage[]): number {
  let tokens = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') {
      tokens += Math.ceil(m.content.length / 4);
    } else {
      for (const part of m.content) {
        if (part.type === 'text') {
          tokens += Math.ceil(part.text.length / 4);
        } else if (part.type === 'image_url') {
          tokens += 258;
        } else if (part.type === 'file') {
          if (part.file.mimeType.startsWith('image/')) tokens += 258;
          else if (part.file.mimeType === 'application/pdf') tokens += 512;
          else tokens += Math.ceil(part.file.data.length / 4);
        }
      }
    }
  }
  return tokens;
}

function findMatchedComplexityTrigger(
  messages: ChatMessage[],
  triggers: string[]
): string | null {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  if (!lastUser) return null;
  const text = messageTextOnly(lastUser.content);
  if (!text) return null;
  const lower = text.toLowerCase();
  for (const trigger of triggers) {
    const clean = trigger.trim().toLowerCase();
    if (!clean) continue;
    if (lower.includes(clean)) {
      return trigger.trim();
    }
  }
  return null;
}

function toGeminiContentBlocks(content: ChatMessage['content']): GeminiContentBlock[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }

  const blocks: GeminiContentBlock[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const parsed = parseDataUrl(part.image_url.url);
      if (parsed) {
        blocks.push({
          type: 'image',
          mime_type: parsed.mimeType,
          data: parsed.data,
        });
      }
    } else if (part.type === 'file') {
      if (part.file.mimeType.startsWith('image/')) {
        const rawBase64 = part.file.data.startsWith('data:')
          ? (parseDataUrl(part.file.data)?.data ?? '')
          : part.file.data;
        if (rawBase64) {
          blocks.push({
            type: 'image',
            mime_type: part.file.mimeType,
            data: rawBase64,
          });
        }
      } else if (part.file.mimeType === 'application/pdf') {
        const rawBase64 = part.file.data.startsWith('data:')
          ? (parseDataUrl(part.file.data)?.data ?? '')
          : part.file.data;
        if (rawBase64) {
          blocks.push({
            type: 'document',
            mime_type: 'application/pdf',
            data: rawBase64,
          });
        }
      } else {
        blocks.push({
          type: 'text',
          text: `[Attached file: ${part.file.name}]\n\`\`\`\n${part.file.data}\n\`\`\``,
        });
      }
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: ' ' });
  }
  return blocks;
}

function extractGeminiInput(messages: ChatMessage[]): {
  systemInstruction?: string;
  input: string | GeminiContentBlock[] | GeminiTurnBlock[];
} {
  const systemParts: string[] = [];
  const convoParts: ChatMessage[] = [];

  for (const m of messages) {
    if (m.role === 'system') {
      const text = messageTextOnly(m.content).trim();
      if (text) systemParts.push(text);
    } else {
      convoParts.push(m);
    }
  }

  const systemInstruction = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;

  if (convoParts.length === 1 && convoParts[0].role === 'user') {
    const blocks = toGeminiContentBlocks(convoParts[0].content);
    if (blocks.length === 1 && blocks[0].type === 'text') {
      return { systemInstruction, input: blocks[0].text };
    }
    return { systemInstruction, input: blocks };
  }

  const turns: GeminiTurnBlock[] = convoParts.map((m) => ({
    type: m.role === 'user' ? 'user_input' : 'model_output',
    content: toGeminiContentBlocks(m.content),
  }));

  return { systemInstruction, input: turns };
}

function buildGeminiGenerationConfig(
  model: string,
  temperature: number
): Record<string, unknown> | undefined {
  if (model.startsWith('gemini-4-')) {
    return undefined;
  }
  return { temperature };
}

function isTransientCloudError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('high demand') ||
    msg.includes('RESOURCE_EXHAUSTED')
  );
}

async function createInteractionWithRetry(
  ai: GoogleGenAI,
  payload: Parameters<GoogleGenAI['interactions']['create']>[0]
) {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await ai.interactions.create(payload);
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isTransientCloudError(err)) {
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function executeCloudCompletion(params: {
  res: Response;
  model: string;
  fallbackModel?: string;
  requestedModel: string;
  messages: ChatMessage[];
  temperature: number;
  stream: boolean;
  reason: string;
  estPromptTokens: number;
  startTime: number;
  ragMeta?: OmniRunMeta['rag'];
}): Promise<void> {
  const {
    res,
    model: primaryModel,
    fallbackModel,
    requestedModel,
    messages,
    temperature,
    stream,
    reason: initialReason,
    estPromptTokens,
    startTime,
    ragMeta,
  } = params;

  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('Cloud inference unavailable: GEMINI_API_KEY is not configured.');
  }

  const { systemInstruction, input } = extractGeminiInput(messages);
  const completionId = `chatcmpl-${crypto.randomUUID().slice(0, 12)}`;
  const created = Math.floor(Date.now() / 1000);

  let activeModel = primaryModel;
  let activeReason = initialReason;

  const createCloudCall = async (targetModel: string, isStream: boolean) => {
    const generationConfig = buildGeminiGenerationConfig(targetModel, temperature);
    return createInteractionWithRetry(ai, {
      model: targetModel,
      input: input as Parameters<GoogleGenAI['interactions']['create']>[0]['input'],
      ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
      ...(generationConfig ? { generation_config: generationConfig } : {}),
      stream: isStream,
      store: false,
    });
  };

  if (stream) {
    let streamRes: AsyncIterable<{
      event_type: string;
      delta?: { type?: string; text?: string };
    }>;

    try {
      streamRes = (await createCloudCall(activeModel, true)) as AsyncIterable<{
        event_type: string;
        delta?: { type?: string; text?: string };
      }>;
    } catch (err) {
      if (fallbackModel && fallbackModel !== activeModel && isTransientCloudError(err)) {
        activeModel = fallbackModel;
        activeReason = `${initialReason} (fallback to ${fallbackModel})`;
        streamRes = (await createCloudCall(activeModel, true)) as AsyncIterable<{
          event_type: string;
          delta?: { type?: string; text?: string };
        }>;
      } else {
        throw err;
      }
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    let fullText = '';
    let sentRole = false;

    for await (const event of streamRes) {
      if (
        event.event_type === 'step.delta' &&
        event.delta?.type === 'text' &&
        event.delta.text
      ) {
        const chunkText = event.delta.text;
        fullText += chunkText;
        const deltaPayload: Record<string, unknown> = { content: chunkText };
        if (!sentRole) {
          deltaPayload.role = 'assistant';
          sentRole = true;
        }
        const chunk = {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: activeModel,
          choices: [
            {
              index: 0,
              delta: deltaPayload,
              finish_reason: null,
            },
          ],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
    }

    const latencyMs = Math.max(1, Date.now() - startTime);
    const completionTokens = Math.max(1, Math.ceil(fullText.length / 4));
    const tokensPerSec = Math.round((completionTokens / (latencyMs / 1000)) * 10) / 10;

    const meta: OmniRunMeta = {
      engine: 'cloud',
      model: activeModel,
      reason: activeReason,
      latency_ms: latencyMs,
      tokens_per_sec: tokensPerSec,
      ...(ragMeta ? { rag: ragMeta } : {}),
    };

    const finalChunk = {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: activeModel,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: estPromptTokens,
        completion_tokens: completionTokens,
        total_tokens: estPromptTokens + completionTokens,
      },
      omnirun_meta: meta,
    };

    res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();

    recordTelemetry({
      id: completionId,
      timestamp: new Date().toISOString(),
      engine: 'cloud',
      model: activeModel,
      requestedModel,
      reason: activeReason,
      latency_ms: latencyMs,
      tokens_per_sec: tokensPerSec,
      promptTokens: estPromptTokens,
      completionTokens,
      status: 'ok',
    });
    return;
  }

  let interaction: { output_text?: string };
  try {
    interaction = (await createCloudCall(activeModel, false)) as { output_text?: string };
  } catch (err) {
    if (fallbackModel && fallbackModel !== activeModel && isTransientCloudError(err)) {
      activeModel = fallbackModel;
      activeReason = `${initialReason} (fallback to ${fallbackModel})`;
      interaction = (await createCloudCall(activeModel, false)) as { output_text?: string };
    } else {
      throw err;
    }
  }

  const text = interaction.output_text ?? '';
  const latencyMs = Math.max(1, Date.now() - startTime);
  const completionTokens = Math.max(1, Math.ceil(text.length / 4));
  const tokensPerSec = Math.round((completionTokens / (latencyMs / 1000)) * 10) / 10;

  const meta: OmniRunMeta = {
    engine: 'cloud',
    model: activeModel,
    reason: activeReason,
    latency_ms: latencyMs,
    tokens_per_sec: tokensPerSec,
    ...(ragMeta ? { rag: ragMeta } : {}),
  };

  recordTelemetry({
    id: completionId,
    timestamp: new Date().toISOString(),
    engine: 'cloud',
    model: activeModel,
    requestedModel,
    reason: activeReason,
    latency_ms: latencyMs,
    tokens_per_sec: tokensPerSec,
    promptTokens: estPromptTokens,
    completionTokens,
    status: 'ok',
  });

  res.json({
    id: completionId,
    object: 'chat.completion',
    created,
    model: activeModel,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: estPromptTokens,
      completion_tokens: completionTokens,
      total_tokens: estPromptTokens + completionTokens,
    },
    omnirun_meta: meta,
  });
}

async function executeLocalCompletion(params: {
  res: Response;
  targetLocalModelId?: string;
  requestedModel: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  stream: boolean;
  reason: string;
  estPromptTokens: number;
  startTime: number;
  ragMeta?: OmniRunMeta['rag'];
}): Promise<void> {
  const {
    res,
    targetLocalModelId,
    requestedModel,
    messages,
    temperature,
    maxTokens,
    stop,
    stream,
    reason,
    estPromptTokens,
    startTime,
    ragMeta,
  } = params;

  const proc = await llamaManager.ensureModelReadyForInference(targetLocalModelId);
  const traceId =
    typeof res.getHeader('X-Request-Id') === 'string'
      ? String(res.getHeader('X-Request-Id'))
      : undefined;
  const span = observability.startSpan('inference.local', 'router', traceId, {
    model: proc.modelId,
    stream,
  });

  const releaseSlot = await llamaManager.acquireInferenceSlot(proc.modelId);
  try {
    const localMessages = llamaManager.buildLocalMessages(messages, proc.systemPrompt);
    const completionId = `chatcmpl-${crypto.randomUUID().slice(0, 12)}`;
    const created = Math.floor(Date.now() / 1000);

    const upstreamBody: Record<string, unknown> = {
      model: proc.modelId,
      messages: localMessages,
      stream,
    };
    if (typeof temperature === 'number') upstreamBody.temperature = temperature;
    if (typeof maxTokens === 'number') upstreamBody.max_tokens = maxTokens;
    if (stop && stop.length > 0) upstreamBody.stop = stop;

    const upstream = await fetch(`http://127.0.0.1:${proc.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(upstreamBody),
    });

    if (!upstream.ok) {
      const errText = await upstream.text();
      throw new Error(`llama-server error (${upstream.status}): ${errText}`);
    }

  if (stream) {
    if (!upstream.body) {
      throw new Error('llama-server returned empty stream body.');
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let generatedChars = 0;
    let llamaTimingsTps: number | null = null;
    let completionTokensFromUsage: number | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          continue;
        }
        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
            usage?: { completion_tokens?: number };
            timings?: { predicted_per_second?: number; predicted_n?: number };
          };
          const deltaText = parsed.choices?.[0]?.delta?.content;
          if (typeof deltaText === 'string') {
            generatedChars += deltaText.length;
          }
          if (typeof parsed.timings?.predicted_per_second === 'number') {
            llamaTimingsTps = Math.round(parsed.timings.predicted_per_second * 10) / 10;
          }
          if (typeof parsed.usage?.completion_tokens === 'number') {
            completionTokensFromUsage = parsed.usage.completion_tokens;
          } else if (typeof parsed.timings?.predicted_n === 'number') {
            completionTokensFromUsage = parsed.timings.predicted_n;
          }
          res.write(`data: ${JSON.stringify(parsed)}\n\n`);
        } catch {
          // ignore malformed partial SSE line
        }
      }
    }

    const latencyMs = Math.max(1, Date.now() - startTime);
    const completionTokens =
      completionTokensFromUsage ?? Math.max(1, Math.ceil(generatedChars / 4));
    const tokensPerSec =
      llamaTimingsTps ?? Math.round((completionTokens / (latencyMs / 1000)) * 10) / 10;

    const meta: OmniRunMeta = {
      engine: 'local',
      model: proc.modelId,
      reason,
      latency_ms: latencyMs,
      tokens_per_sec: tokensPerSec,
      ...(ragMeta ? { rag: ragMeta } : {}),
    };

    const metaChunk = {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: proc.modelId,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: estPromptTokens,
        completion_tokens: completionTokens,
        total_tokens: estPromptTokens + completionTokens,
      },
      omnirun_meta: meta,
    };

    res.write(`data: ${JSON.stringify(metaChunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();

    recordTelemetry({
      id: completionId,
      timestamp: new Date().toISOString(),
      engine: 'local',
      model: proc.modelId,
      requestedModel,
      reason,
      latency_ms: latencyMs,
      tokens_per_sec: tokensPerSec,
      promptTokens: estPromptTokens,
      completionTokens,
      status: 'ok',
    });
    return;
  }

  const data = (await upstream.json()) as {
    id?: string;
    created?: number;
    choices?: Array<{
      index: number;
      message: { role: string; content: string };
      finish_reason: string;
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
    timings?: {
      predicted_per_second?: number;
      predicted_n?: number;
    };
  };

  const latencyMs = Math.max(1, Date.now() - startTime);
  const replyText = data.choices?.[0]?.message?.content ?? '';
  const completionTokens =
    data.usage?.completion_tokens ??
    data.timings?.predicted_n ??
    Math.max(1, Math.ceil(replyText.length / 4));
  const promptTokens = data.usage?.prompt_tokens ?? estPromptTokens;
  const tokensPerSec =
    typeof data.timings?.predicted_per_second === 'number'
      ? Math.round(data.timings.predicted_per_second * 10) / 10
      : Math.round((completionTokens / (latencyMs / 1000)) * 10) / 10;

  const meta: OmniRunMeta = {
    engine: 'local',
    model: proc.modelId,
    reason,
    latency_ms: latencyMs,
    tokens_per_sec: tokensPerSec,
    ...(ragMeta ? { rag: ragMeta } : {}),
  };

  recordTelemetry({
    id: completionId,
    timestamp: new Date().toISOString(),
    engine: 'local',
    model: proc.modelId,
    requestedModel,
    reason,
    latency_ms: latencyMs,
    tokens_per_sec: tokensPerSec,
    promptTokens,
    completionTokens,
    status: 'ok',
  });

    res.json({
      id: data.id || completionId,
      object: 'chat.completion',
      created: data.created || created,
      model: proc.modelId,
      choices: data.choices || [
        {
          index: 0,
          message: { role: 'assistant', content: replyText },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
      omnirun_meta: meta,
    });
    span.end('ok', { completionTokens, tokensPerSec });
  } catch (err) {
    span.end('error');
    throw err;
  } finally {
    releaseSlot();
  }
}

function validateContentParts(rawContent: unknown): string | ChatContentPart[] | null {
  if (typeof rawContent === 'string') return rawContent;
  if (!Array.isArray(rawContent) || rawContent.length === 0) return null;

  const parts: ChatContentPart[] = [];
  for (const item of rawContent) {
    if (!item || typeof item !== 'object') return null;
    const rec = item as Record<string, unknown>;
    if (rec.type === 'text' && typeof rec.text === 'string') {
      parts.push({ type: 'text', text: rec.text });
    } else if (
      rec.type === 'image_url' &&
      rec.image_url &&
      typeof rec.image_url === 'object' &&
      typeof (rec.image_url as Record<string, unknown>).url === 'string'
    ) {
      const url = (rec.image_url as Record<string, unknown>).url as string;
      if (!url.startsWith('data:image/')) {
        return null;
      }
      parts.push({ type: 'image_url', image_url: { url } });
    } else if (
      rec.type === 'file' &&
      rec.file &&
      typeof rec.file === 'object' &&
      typeof (rec.file as Record<string, unknown>).name === 'string' &&
      typeof (rec.file as Record<string, unknown>).mimeType === 'string' &&
      typeof (rec.file as Record<string, unknown>).data === 'string'
    ) {
      const f = rec.file as Record<string, unknown>;
      parts.push({
        type: 'file',
        file: {
          name: String(f.name),
          mimeType: String(f.mimeType),
          data: String(f.data),
          sizeBytes: typeof f.sizeBytes === 'number' ? f.sizeBytes : undefined,
        },
      });
    } else {
      return null;
    }
  }
  return parts;
}

export function createOpenAIRouter(): express.Router {
  const router = express.Router();

  router.get('/models', (req: Request, res: Response) => {
    const authCtx = (req as Request & { omnirunAuth?: AuthenticatedContext }).omnirunAuth ?? null;
    const config = getConfig();
    const cloudReady = isCloudAvailable();
    const created = Math.floor(Date.now() / 1000);

    const models: Array<{
      id: string;
      object: 'model';
      created: number;
      owned_by: string;
      omnirun_engine: 'auto' | 'local' | 'cloud';
    }> = [
      {
        id: 'auto',
        object: 'model',
        created,
        owned_by: 'omnirun-router',
        omnirun_engine: 'auto',
      },
    ];

    for (const m of config.models) {
      models.push({
        id: m.id,
        object: 'model',
        created,
        owned_by: 'huggingface-gguf',
        omnirun_engine: 'local',
      });
    }

    for (const om of getDiscoveredOllamaModels()) {
      models.push({
        id: om.id,
        object: 'model',
        created,
        owned_by: 'ollama-blob',
        omnirun_engine: 'local',
      });
    }

    if (cloudReady) {
      models.push(
        {
          id: 'cloud',
          object: 'model',
          created,
          owned_by: 'google-gemini',
          omnirun_engine: 'cloud',
        },
        {
          id: config.cloud.default_model,
          object: 'model',
          created,
          owned_by: 'google-gemini',
          omnirun_engine: 'cloud',
        },
        {
          id: config.cloud.reasoning_model,
          object: 'model',
          created,
          owned_by: 'google-gemini',
          omnirun_engine: 'cloud',
        },
        {
          id: 'gemini-embedding-2',
          object: 'model',
          created,
          owned_by: 'google-gemini',
          omnirun_engine: 'cloud',
        }
      );
    }

    try {
      for (const col of ragManager.listCollections(authCtx)) {
        models.push({
          id: `rag:${col.id}@auto`,
          object: 'model',
          created,
          owned_by: 'omnirun-rag',
          omnirun_engine: 'local',
        });
      }
    } catch {
      // ignore transient RAG catalog read error
    }

    const filteredModels =
      authCtx && authCtx.user.role !== 'admin'
        ? models.filter((m) => {
            const virtual = parseRagVirtualModel(m.id);
            return securityManager.canAccessModel(authCtx, virtual ? virtual.targetModel : m.id);
          })
        : models;

    res.json({ object: 'list', data: filteredModels });
  });

  router.post('/embeddings', async (req: Request, res: Response) => {
    const startTime = Date.now();
    const authCtx = (req as Request & { omnirunAuth?: AuthenticatedContext }).omnirunAuth ?? null;
    const ip = getClientIp(req);
    const body = req.body as { model?: unknown; input?: unknown };
    const reqModel =
      typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : 'auto';

    if (authCtx) {
      if (!securityManager.canAccessModel(authCtx, reqModel)) {
        securityManager.recordAudit({
          actor: authCtx,
          action: 'v1.embeddings',
          resource: `model:${reqModel}`,
          outcome: 'deny',
          ip,
          detail: 'Model permission or inference scope denied',
        });
        res.status(403).json({
          error: {
            message: `Access denied for embedding model "${reqModel}".`,
            type: 'permission_denied',
          },
        });
        return;
      }
      const gate = securityManager.enforceRateAndQuota(authCtx);
      if (!gate.allowed) {
        if (gate.retryAfterSec) res.setHeader('Retry-After', String(gate.retryAfterSec));
        securityManager.recordAudit({
          actor: authCtx,
          action: 'v1.embeddings',
          resource: `model:${reqModel}`,
          outcome: 'deny',
          ip,
          detail: gate.error,
        });
        res.status(gate.statusCode ?? 429).json({
          error: { message: gate.error || 'Rate limit exceeded.', type: 'rate_limit_exceeded' },
        });
        return;
      }
      securityManager.recordTokenUsage(authCtx.user.id, 64);
    }

    const rawInputs: string[] = [];
    if (typeof body?.input === 'string') {
      if (body.input.length > 0) rawInputs.push(body.input);
    } else if (Array.isArray(body?.input)) {
      for (const item of body.input) {
        if (typeof item === 'string') rawInputs.push(item);
      }
    }

    if (rawInputs.length === 0) {
      res.status(400).json({
        error: {
          message: 'Request body must include "input" as a non-empty string or array of strings.',
          type: 'invalid_request_error',
        },
      });
      return;
    }

    const requestedModel =
      typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'auto';
    const config = getConfig();
    const cloudReady = isCloudAvailable();
    const estPromptTokens = Math.ceil(
      rawInputs.reduce((sum, s) => sum + s.length, 0) / 4
    );

    const runCloudEmbeddings = async (reason: string) => {
      const ai = getGeminiClient();
      if (!ai) {
        throw new Error('Cloud embeddings unavailable: GEMINI_API_KEY is not configured.');
      }
      const embedRes = await ai.models.embedContent({
        model: 'gemini-embedding-2',
        contents: rawInputs,
      });

      const vectors = (embedRes.embeddings ?? []).map((emb, index) => ({
        object: 'embedding' as const,
        index,
        embedding: emb.values ?? [],
      }));

      const latencyMs = Math.max(1, Date.now() - startTime);
      const tokensPerSec =
        Math.round((estPromptTokens / (latencyMs / 1000)) * 10) / 10;

      const meta: OmniRunMeta = {
        engine: 'cloud',
        model: 'gemini-embedding-2',
        reason,
        latency_ms: latencyMs,
        tokens_per_sec: tokensPerSec,
      };

      recordTelemetry({
        id: `emb-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        engine: 'cloud',
        model: 'gemini-embedding-2',
        requestedModel,
        reason,
        latency_ms: latencyMs,
        tokens_per_sec: tokensPerSec,
        promptTokens: estPromptTokens,
        completionTokens: 0,
        status: 'ok',
      });

      res.json({
        object: 'list',
        data: vectors,
        model: 'gemini-embedding-2',
        usage: {
          prompt_tokens: estPromptTokens,
          total_tokens: estPromptTokens,
        },
        omnirun_meta: meta,
      });
    };

    const runLocalEmbeddings = async (targetModel: string | undefined, reason: string) => {
      const proc = await llamaManager.ensureEmbeddingModelReady(targetModel);
      const upstream = await fetch(`http://127.0.0.1:${proc.port}/v1/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: proc.modelId,
          input: rawInputs.length === 1 ? rawInputs[0] : rawInputs,
        }),
      });

      if (!upstream.ok) {
        const errText = await upstream.text();
        throw new Error(`llama-server embeddings error (${upstream.status}): ${errText}`);
      }

      const json = (await upstream.json()) as {
        data?: Array<{ index?: number; embedding?: number[] }>;
        usage?: { prompt_tokens?: number; total_tokens?: number };
      };

      const latencyMs = Math.max(1, Date.now() - startTime);
      const promptTokens = json.usage?.prompt_tokens ?? estPromptTokens;
      const tokensPerSec =
        Math.round((promptTokens / (latencyMs / 1000)) * 10) / 10;

      const meta: OmniRunMeta = {
        engine: 'local',
        model: proc.modelId,
        reason,
        latency_ms: latencyMs,
        tokens_per_sec: tokensPerSec,
      };

      recordTelemetry({
        id: `emb-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        engine: 'local',
        model: proc.modelId,
        requestedModel,
        reason,
        latency_ms: latencyMs,
        tokens_per_sec: tokensPerSec,
        promptTokens,
        completionTokens: 0,
        status: 'ok',
      });

      res.json({
        object: 'list',
        data: (json.data ?? []).map((item, idx) => ({
          object: 'embedding',
          index: item.index ?? idx,
          embedding: item.embedding ?? [],
        })),
        model: proc.modelId,
        usage: {
          prompt_tokens: promptTokens,
          total_tokens: json.usage?.total_tokens ?? promptTokens,
        },
        omnirun_meta: meta,
      });
    };

    try {
      if (!cloudReady) {
        if (llamaManager.runtimeMode !== 'local') {
          res.status(503).json({
            error: {
              message:
                'Offline Local Mode (No API Key): llama-server is not detected for local embeddings.',
              type: 'runtime_unavailable',
            },
          });
          return;
        }
        const target =
          requestedModel !== 'auto' &&
          requestedModel !== 'cloud' &&
          !requestedModel.startsWith('gemini-')
            ? requestedModel
            : undefined;
        await runLocalEmbeddings(target, 'Offline Local Mode (No API Key)');
        return;
      }

      if (requestedModel === 'cloud' || requestedModel.startsWith('gemini-')) {
        await runCloudEmbeddings('Explicit cloud embeddings');
        return;
      }

      if (requestedModel === 'auto' && config.routing.default_mode === 'cloud') {
        await runCloudEmbeddings('Configured default_mode: cloud');
        return;
      }

      if (llamaManager.runtimeMode === 'local') {
        try {
          await runLocalEmbeddings(
            requestedModel === 'auto' ? undefined : requestedModel,
            requestedModel === 'auto'
              ? 'Local embeddings (auto)'
              : `Explicit local embeddings (${requestedModel})`
          );
          return;
        } catch (localErr) {
          if (requestedModel === 'auto' && config.routing.fallback_on_local_error) {
            await runCloudEmbeddings('Cloud fallback after local embeddings error');
            return;
          }
          throw localErr;
        }
      }

      if (requestedModel === 'auto' && config.routing.fallback_on_local_error) {
        await runCloudEmbeddings('Cloud sandbox fallback (llama-server not installed)');
        return;
      }

      res.status(503).json({
        error: {
          message: 'Local embeddings unavailable in Cloud Sandbox mode.',
          type: 'runtime_unavailable',
        },
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Embeddings request failed.';
      recordTelemetry({
        id: `err-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        engine: cloudReady ? 'cloud' : 'local',
        model: requestedModel,
        requestedModel,
        reason: 'Embeddings error',
        latency_ms: Math.max(1, Date.now() - startTime),
        tokens_per_sec: 0,
        promptTokens: estPromptTokens,
        completionTokens: 0,
        status: 'error',
        errorMessage: errMsg,
      });
      res.status(500).json({ error: { message: errMsg, type: 'server_error' } });
    }
  });

  router.post('/chat/completions', async (req: Request, res: Response) => {
    const startTime = Date.now();
    const body = req.body as {
      model?: unknown;
      messages?: unknown;
      stream?: unknown;
      temperature?: unknown;
      max_tokens?: unknown;
      omnirun_tools?: unknown;
      omnirun_rag?: unknown;
    };

    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      res.status(400).json({
        error: {
          message: 'Request body must include a non-empty "messages" array.',
          type: 'invalid_request_error',
        },
      });
      return;
    }

    const rawMessages: ChatMessage[] = [];
    for (const msg of body.messages) {
      if (
        !msg ||
        typeof msg !== 'object' ||
        (msg.role !== 'system' && msg.role !== 'user' && msg.role !== 'assistant')
      ) {
        res.status(400).json({
          error: {
            message: 'Each message must have role ("system" | "user" | "assistant").',
            type: 'invalid_request_error',
          },
        });
        return;
      }
      const validContent = validateContentParts((msg as { content?: unknown }).content);
      if (validContent === null) {
        res.status(400).json({
          error: {
            message:
              'Each message content must be a string or an array of text, data-URL image_url, or file parts.',
            type: 'invalid_request_error',
          },
        });
        return;
      }
      rawMessages.push({ role: msg.role, content: validContent });
    }

    const authCtx = (req as Request & { omnirunAuth?: AuthenticatedContext }).omnirunAuth ?? null;
    const ip = getClientIp(req);

    let messages: ChatMessage[] = rawMessages;
    let reactStopSequences: string[] | undefined;

    if (Array.isArray(body.omnirun_tools) && body.omnirun_tools.length > 0) {
      const requestedIds = body.omnirun_tools.map((t) => String(t).trim()).filter(Boolean);
      const registry = getToolsRegistryPayload();
      const activeDescriptors = registry.tools.filter(
        (t) =>
          t.enabled &&
          requestedIds.includes(t.id) &&
          (!authCtx || securityManager.canExecuteTool(authCtx, t.id))
      );
      if (activeDescriptors.length > 0) {
        const reactPrompt = buildReActSystemPrompt(activeDescriptors, registry.rssPresets);
        messages = [{ role: 'system', content: reactPrompt }, ...rawMessages];
        reactStopSequences = ['Observation:', '\nObservation:'];
      }
    }

    const rawRequestedModel =
      typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'auto';
    const virtualRag = parseRagVirtualModel(rawRequestedModel);
    const requestedModel = virtualRag ? virtualRag.targetModel : rawRequestedModel;

    let ragRequest: OmniRunRagRequestOptions | null = null;
    if (body.omnirun_rag && typeof body.omnirun_rag === 'object' && !Array.isArray(body.omnirun_rag)) {
      const rawRag = body.omnirun_rag as Record<string, unknown>;
      const col =
        typeof rawRag.collection === 'string' && rawRag.collection.trim()
          ? rawRag.collection.trim()
          : virtualRag?.collectionId ?? '';
      if (col) {
        const rawMode = rawRag.mode;
        const mode: RagRetrievalMode =
          rawMode === 'bm25' || rawMode === 'dense' || rawMode === 'hybrid'
            ? rawMode
            : 'hybrid';
        ragRequest = {
          collection: col,
          top_k: typeof rawRag.top_k === 'number' ? rawRag.top_k : 5,
          mode,
          min_score: typeof rawRag.min_score === 'number' ? rawRag.min_score : 0,
          include_citations: rawRag.include_citations !== false,
          max_context_tokens:
            typeof rawRag.max_context_tokens === 'number' ? rawRag.max_context_tokens : 2800,
        };
      }
    } else if (virtualRag) {
      ragRequest = {
        collection: virtualRag.collectionId,
        top_k: 5,
        mode: 'hybrid',
        include_citations: true,
        max_context_tokens: 2800,
      };
    }

    const stream = Boolean(body.stream);
    const config = getConfig();
    const cloudReady = isCloudAvailable();
    const temperature =
      typeof body.temperature === 'number' && Number.isFinite(body.temperature)
        ? body.temperature
        : config.cloud.temperature;
    let maxTokens =
      typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens)
        ? body.max_tokens
        : undefined;

    if (authCtx) {
      if (!securityManager.canAccessModel(authCtx, requestedModel)) {
        securityManager.recordAudit({
          actor: authCtx,
          action: 'v1.chat.completions',
          resource: `model:${requestedModel}`,
          outcome: 'deny',
          ip,
          detail: 'Model permission or inference scope denied',
        });
        res.status(403).json({
          error: {
            message: `Access denied: user "${authCtx.user.username}" is not permitted to invoke model "${requestedModel}".`,
            type: 'permission_denied',
          },
        });
        return;
      }

      const gate = securityManager.enforceRateAndQuota(authCtx, maxTokens);
      if (!gate.allowed) {
        if (gate.retryAfterSec) res.setHeader('Retry-After', String(gate.retryAfterSec));
        securityManager.recordAudit({
          actor: authCtx,
          action: 'v1.chat.completions',
          resource: `model:${requestedModel}`,
          outcome: 'deny',
          ip,
          detail: gate.error,
        });
        res.status(gate.statusCode ?? 429).json({
          error: {
            message: gate.error || 'Rate limit or daily token quota exceeded.',
            type: 'rate_limit_exceeded',
          },
        });
        return;
      }
      maxTokens = gate.effectiveMaxTokens;
    }

    let ragMeta: OmniRunMeta['rag'] | undefined;
    if (ragRequest) {
      const traceId =
        typeof res.getHeader('X-Request-Id') === 'string'
          ? String(res.getHeader('X-Request-Id'))
          : undefined;
      const ragSpan = observability.startSpan('rag.retrieve', 'router', traceId, {
        collection: ragRequest.collection,
        mode: ragRequest.mode ?? 'hybrid',
      });
      try {
        const lastUser = [...rawMessages].reverse().find((m) => m.role === 'user');
        const userQuery = lastUser ? messageTextOnly(lastUser.content).trim() : '';
        const queryRes = await ragManager.queryCollection({
          collectionId: ragRequest.collection,
          query: userQuery,
          topK: ragRequest.top_k,
          mode: ragRequest.mode,
          minScore: ragRequest.min_score,
          actor: authCtx,
        });
        if (queryRes.hits.length > 0) {
          const groundedBlock = buildRagGroundedPrompt(
            queryRes.collectionId,
            queryRes.hits,
            ragRequest.max_context_tokens
          );
          if (groundedBlock) {
            messages = [{ role: 'system', content: groundedBlock }, ...messages];
          }
        }
        ragMeta = {
          collection: queryRes.collectionId,
          mode: queryRes.mode,
          embeddingBackend: queryRes.embeddingBackend,
          retrievedChunks: queryRes.hits.length,
          latencyMs: queryRes.latencyMs,
          citations: ragRequest.include_citations === false ? [] : queryRes.citations,
        };
        ragSpan.end('ok', {
          hits: queryRes.hits.length,
          backend: queryRes.embeddingBackend,
        });
      } catch (ragErr) {
        ragSpan.end('error');
        const msg = ragErr instanceof Error ? ragErr.message : 'Knowledge retrieval failed.';
        const status = msg.includes('Access denied')
          ? 403
          : msg.includes('not found')
            ? 404
            : 400;
        res.status(status).json({
          error: {
            message: msg,
            type: status === 403 ? 'permission_denied' : 'rag_retrieval_error',
          },
        });
        return;
      }
    }

    const estPromptTokens = estimateTokensFromMessages(messages);
    const matchedTrigger = findMatchedComplexityTrigger(
      rawMessages,
      config.routing.complexity_triggers
    );

    const prevTopTelemetryId = getRecentTelemetry()[0]?.id;
    const finalizeTenantBilling = () => {
      if (!authCtx) return;
      const latest = getRecentTelemetry()[0];
      const consumed =
        latest && latest.id !== prevTopTelemetryId
          ? Math.max(1, latest.promptTokens + latest.completionTokens)
          : estPromptTokens;
      securityManager.recordTokenUsage(authCtx.user.id, consumed);
      securityManager.recordAudit({
        actor: authCtx,
        action: 'v1.chat.completions',
        resource: `model:${latest?.model ?? requestedModel}`,
        outcome: latest?.status === 'error' ? 'error' : 'allow',
        ip,
        detail: `tokens=${consumed}, stream=${stream}`,
      });
    };
    res.once('finish', finalizeTenantBilling);

    const recordErrorMetric = (
      engine: 'local' | 'cloud',
      modelName: string,
      reason: string,
      errMsg: string
    ) => {
      recordTelemetry({
        id: `err-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        engine,
        model: modelName,
        requestedModel,
        reason,
        latency_ms: Math.max(1, Date.now() - startTime),
        tokens_per_sec: 0,
        promptTokens: estPromptTokens,
        completionTokens: 0,
        status: 'error',
        errorMessage: errMsg,
      });
    };

    try {
      // Zero-API-Key Mode: 100% offline local routing
      if (!cloudReady) {
        const targetLocal =
          requestedModel !== 'auto' &&
          requestedModel !== 'cloud' &&
          !requestedModel.startsWith('gemini-')
            ? requestedModel
            : undefined;
        const reason = 'Offline Local Mode (No API Key)';

        if (llamaManager.runtimeMode !== 'local') {
          const msg =
            'Offline Local Mode (No API Key): llama-server binary is not installed in this Cloud Sandbox. Export OmniRun and run it locally with llama.cpp, or configure GEMINI_API_KEY for cloud inference.';
          recordErrorMetric('local', targetLocal || 'local', reason, msg);
          res.status(503).json({
            error: { message: msg, type: 'runtime_unavailable' },
          });
          return;
        }

        await executeLocalCompletion({
          res,
          targetLocalModelId: targetLocal,
          requestedModel,
          messages,
          temperature,
          maxTokens,
          stop: reactStopSequences,
          stream,
          reason,
          estPromptTokens,
          startTime,
          ragMeta,
        });
        return;
      }

      // Explicit Cloud Model selection
      if (requestedModel === 'cloud' || requestedModel.startsWith('gemini-')) {
        const cloudModel =
          requestedModel === 'cloud' ? config.cloud.default_model : requestedModel;
        await executeCloudCompletion({
          res,
          model: cloudModel,
          fallbackModel:
            cloudModel === config.cloud.reasoning_model ? config.cloud.default_model : undefined,
          requestedModel,
          messages,
          temperature,
          stream,
          reason: 'Explicit cloud selection',
          estPromptTokens,
          startTime,
          ragMeta,
        });
        return;
      }

      // Explicit Local or Ollama Model selection
      if (requestedModel !== 'auto') {
        const reason = `Explicit local selection (${requestedModel})`;
        try {
          await executeLocalCompletion({
            res,
            targetLocalModelId: requestedModel,
            requestedModel,
            messages,
            temperature,
            maxTokens,
            stop: reactStopSequences,
            stream,
            reason,
            estPromptTokens,
            startTime,
            ragMeta,
          });
        } catch (localErr) {
          const errMsg = localErr instanceof Error ? localErr.message : 'Local inference failed.';
          if (config.routing.fallback_on_local_error && llamaManager.runtimeMode === 'local') {
            await executeCloudCompletion({
              res,
              model: config.cloud.default_model,
              requestedModel,
              messages,
              temperature,
              stream,
              reason: `Cloud fallback after local error (${requestedModel})`,
              estPromptTokens,
              startTime,
              ragMeta,
            });
            return;
          }
          recordErrorMetric('local', requestedModel, reason, errMsg);
          if (!res.headersSent) {
            res.status(503).json({ error: { message: errMsg, type: 'local_runtime_error' } });
          } else {
            res.end();
          }
        }
        return;
      }

      // Smart Auto Routing
      if (config.routing.default_mode === 'cloud') {
        const cloudModel = matchedTrigger
          ? config.cloud.reasoning_model
          : config.cloud.default_model;
        const reason = matchedTrigger
          ? `Default cloud mode + trigger "${matchedTrigger}"`
          : 'Configured default_mode: cloud';

        await executeCloudCompletion({
          res,
          model: cloudModel,
          fallbackModel: config.cloud.default_model,
          requestedModel,
          messages,
          temperature,
          stream,
          reason,
          estPromptTokens,
          startTime,
          ragMeta,
        });
        return;
      }

      if (config.routing.default_mode === 'auto') {
        if (estPromptTokens > config.routing.max_local_tokens) {
          await executeCloudCompletion({
            res,
            model: config.cloud.default_model,
            requestedModel,
            messages,
            temperature,
            stream,
            reason: `Prompt budget exceeded (${estPromptTokens} > ${config.routing.max_local_tokens} tok)`,
            estPromptTokens,
            startTime,
            ragMeta,
          });
          return;
        }

        if (matchedTrigger) {
          await executeCloudCompletion({
            res,
            model: config.cloud.reasoning_model,
            fallbackModel: config.cloud.default_model,
            requestedModel,
            messages,
            temperature,
            stream,
            reason: `Complexity trigger matched: "${matchedTrigger}"`,
            estPromptTokens,
            startTime,
            ragMeta,
          });
          return;
        }
      }

      // Otherwise attempt local llama-server (for default_mode: "auto" or "local")
      try {
        await executeLocalCompletion({
          res,
          requestedModel,
          messages,
          temperature,
          maxTokens,
          stop: reactStopSequences,
          stream,
          reason:
            config.routing.default_mode === 'local'
              ? 'Configured default_mode: local'
              : `Under local token budget (${estPromptTokens} <= ${config.routing.max_local_tokens} tok)`,
          estPromptTokens,
          startTime,
          ragMeta,
        });
      } catch (localErr) {
        if (config.routing.fallback_on_local_error) {
          const fallbackReason =
            llamaManager.runtimeMode === 'cloud-sandbox'
              ? 'Cloud sandbox fallback (llama-server not installed)'
              : 'Fallback to cloud after local inference error';
          await executeCloudCompletion({
            res,
            model: config.cloud.default_model,
            requestedModel,
            messages,
            temperature,
            stream,
            reason: fallbackReason,
            estPromptTokens,
            startTime,
            ragMeta,
          });
          return;
        }
        const errMsg = localErr instanceof Error ? localErr.message : 'Local inference failed.';
        recordErrorMetric('local', 'local', 'Local routing failed', errMsg);
        if (!res.headersSent) {
          res.status(502).json({ error: { message: errMsg, type: 'local_runtime_error' } });
        } else {
          res.end();
        }
      }
    } catch (err) {
      if (err instanceof QueueBackpressureError) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
        if (!res.headersSent) {
          res.status(503).json({
            error: {
              message: err.message,
              type: 'queue_backpressure',
            },
          });
        } else {
          res.end();
        }
        return;
      }
      const errMsg = err instanceof Error ? err.message : 'Inference request failed.';
      recordErrorMetric('cloud', requestedModel, 'Inference failure', errMsg);
      if (!res.headersSent) {
        res.status(500).json({ error: { message: errMsg, type: 'server_error' } });
      } else {
        res.write(`data: ${JSON.stringify({ error: { message: errMsg } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }
  });

  return router;
}
