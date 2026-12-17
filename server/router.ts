import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import express, { type Request, type Response } from 'express';
import type { ChatMessage, OmniRunMeta } from '../lib/types';
import { getConfig } from './config';
import { llamaManager } from './llamaManager';
import { getDiscoveredOllamaModels } from './ollamaScanner';
import { recordTelemetry } from './telemetry';

export function isCloudAvailable(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}

let cachedClient: GoogleGenAI | null = null;
let cachedKey = '';

function getGeminiClient(): GoogleGenAI | null {
  if (!isCloudAvailable()) return null;
  const key = process.env.GEMINI_API_KEY!.trim();
  if (!cachedClient || cachedKey !== key) {
    cachedClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedKey = key;
  }
  return cachedClient;
}

function estimateTokensFromMessages(messages: ChatMessage[]): number {
  const totalChars = messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
  return Math.ceil(totalChars / 4);
}

function findMatchedComplexityTrigger(
  messages: ChatMessage[],
  triggers: string[]
): string | null {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  if (!lastUser?.content) return null;
  const lower = lastUser.content.toLowerCase();
  for (const trigger of triggers) {
    const clean = trigger.trim().toLowerCase();
    if (!clean) continue;
    if (lower.includes(clean)) {
      return trigger.trim();
    }
  }
  return null;
}

function extractGeminiInput(messages: ChatMessage[]): {
  systemInstruction?: string;
  input: string;
} {
  const systemParts: string[] = [];
  const convoParts: ChatMessage[] = [];

  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content.trim()) systemParts.push(m.content.trim());
    } else {
      convoParts.push(m);
    }
  }

  const systemInstruction = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;

  if (convoParts.length === 1 && convoParts[0].role === 'user') {
    return { systemInstruction, input: convoParts[0].content };
  }

  const transcript = convoParts
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
    .join('\n\n');

  return { systemInstruction, input: transcript };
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

async function executeCloudCompletion(params: {
  res: Response;
  model: string;
  requestedModel: string;
  messages: ChatMessage[];
  temperature: number;
  stream: boolean;
  reason: string;
  estPromptTokens: number;
  startTime: number;
}): Promise<void> {
  const {
    res,
    model,
    requestedModel,
    messages,
    temperature,
    stream,
    reason,
    estPromptTokens,
    startTime,
  } = params;

  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('Cloud inference unavailable: GEMINI_API_KEY is not configured.');
  }

  const { systemInstruction, input } = extractGeminiInput(messages);
  const generationConfig = buildGeminiGenerationConfig(model, temperature);
  const completionId = `chatcmpl-${crypto.randomUUID().slice(0, 12)}`;
  const created = Math.floor(Date.now() / 1000);

  if (stream) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    const streamRes = await ai.interactions.create({
      model,
      input,
      ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
      ...(generationConfig ? { generation_config: generationConfig } : {}),
      stream: true,
      store: false,
    });

    let fullText = '';
    let sentRole = false;

    for await (const event of streamRes) {
      if (
        event.event_type === 'step.delta' &&
        event.delta.type === 'text' &&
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
          model,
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
      model,
      reason,
      latency_ms: latencyMs,
      tokens_per_sec: tokensPerSec,
    };

    const finalChunk = {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model,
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
      model,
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

  const interaction = await ai.interactions.create({
    model,
    input,
    ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
    ...(generationConfig ? { generation_config: generationConfig } : {}),
    store: false,
  });

  const text = interaction.output_text ?? '';
  const latencyMs = Math.max(1, Date.now() - startTime);
  const completionTokens = Math.max(1, Math.ceil(text.length / 4));
  const tokensPerSec = Math.round((completionTokens / (latencyMs / 1000)) * 10) / 10;

  const meta: OmniRunMeta = {
    engine: 'cloud',
    model,
    reason,
    latency_ms: latencyMs,
    tokens_per_sec: tokensPerSec,
  };

  recordTelemetry({
    id: completionId,
    timestamp: new Date().toISOString(),
    engine: 'cloud',
    model,
    requestedModel,
    reason,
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
    model,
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
  stream: boolean;
  reason: string;
  estPromptTokens: number;
  startTime: number;
}): Promise<void> {
  const {
    res,
    targetLocalModelId,
    requestedModel,
    messages,
    temperature,
    maxTokens,
    stream,
    reason,
    estPromptTokens,
    startTime,
  } = params;

  const proc = await llamaManager.ensureModelReadyForInference(targetLocalModelId);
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
}

export function createOpenAIRouter(): express.Router {
  const router = express.Router();

  router.get('/models', (_req: Request, res: Response) => {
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
        }
      );
    }

    res.json({ object: 'list', data: models });
  });

  router.post('/chat/completions', async (req: Request, res: Response) => {
    const startTime = Date.now();
    const body = req.body as {
      model?: unknown;
      messages?: unknown;
      stream?: unknown;
      temperature?: unknown;
      max_tokens?: unknown;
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

    const messages: ChatMessage[] = [];
    for (const msg of body.messages) {
      if (
        !msg ||
        typeof msg !== 'object' ||
        (msg.role !== 'system' && msg.role !== 'user' && msg.role !== 'assistant') ||
        typeof msg.content !== 'string'
      ) {
        res.status(400).json({
          error: {
            message: 'Each message must have role ("system" | "user" | "assistant") and string content.',
            type: 'invalid_request_error',
          },
        });
        return;
      }
      messages.push({ role: msg.role, content: msg.content });
    }

    const requestedModel =
      typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'auto';
    const stream = Boolean(body.stream);
    const config = getConfig();
    const cloudReady = isCloudAvailable();
    const temperature =
      typeof body.temperature === 'number' && Number.isFinite(body.temperature)
        ? body.temperature
        : config.cloud.temperature;
    const maxTokens =
      typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens)
        ? body.max_tokens
        : undefined;

    const estPromptTokens = estimateTokensFromMessages(messages);
    const matchedTrigger = findMatchedComplexityTrigger(
      messages,
      config.routing.complexity_triggers
    );

    const recordErrorMetric = (engine: 'local' | 'cloud', modelName: string, reason: string, errMsg: string) => {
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
          requestedModel !== 'auto' && requestedModel !== 'cloud' && !requestedModel.startsWith('gemini-')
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
          stream,
          reason,
          estPromptTokens,
          startTime,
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
          requestedModel,
          messages,
          temperature,
          stream,
          reason: 'Explicit cloud selection',
          estPromptTokens,
          startTime,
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
            stream,
            reason,
            estPromptTokens,
            startTime,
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
          requestedModel,
          messages,
          temperature,
          stream,
          reason,
          estPromptTokens,
          startTime,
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
          });
          return;
        }

        if (matchedTrigger) {
          await executeCloudCompletion({
            res,
            model: config.cloud.reasoning_model,
            requestedModel,
            messages,
            temperature,
            stream,
            reason: `Complexity trigger matched: "${matchedTrigger}"`,
            estPromptTokens,
            startTime,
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
          stream,
          reason:
            config.routing.default_mode === 'local'
              ? 'Configured default_mode: local'
              : `Under local token budget (${estPromptTokens} <= ${config.routing.max_local_tokens} tok)`,
          estPromptTokens,
          startTime,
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
