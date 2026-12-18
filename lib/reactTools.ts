import type { OpenToolDescriptor, RssPreset } from './types';

export type ParsedReActTurn =
  | {
      kind: 'tool_call';
      thought: string;
      toolId: string;
      args: Record<string, unknown>;
    }
  | {
      kind: 'final';
      thought: string;
      text: string;
    };

export function buildReActSystemPrompt(
  tools: OpenToolDescriptor[],
  rssPresets: RssPreset[] = []
): string {
  if (tools.length === 0) return '';

  const toolLines = tools.map((tool) => {
    const paramsText =
      tool.parameters.length > 0
        ? tool.parameters
            .map(
              (p) =>
                `    - ${p.name} (${p.type}${p.required ? ', required' : ', optional'}): ${p.description}`
            )
            .join('\n')
        : '    - (no required parameters)';
    return `- ${tool.id}: ${tool.description}\n  Parameters:\n${paramsText}`;
  });

  const rssSection =
    tools.some((t) => t.id === 'rss_read') && rssPresets.length > 0
      ? `\nConfigured RSS presets (you may pass any preset URL or any public feed URL to rss_read):\n${rssPresets
          .map((p) => `- ${p.label}: ${p.url}`)
          .join('\n')}\n`
      : '';

  return [
    'You have access to OmniRun Open Tools for real-time data, web browsing, and physical/smart-home tasks.',
    'Every tool invocation is reviewed and confirmed by the user before running.',
    '',
    'Available Tools:',
    toolLines.join('\n\n'),
    rssSection,
    'Strict ReAct Response Protocol:',
    '1. When you need live data, an RSS feed, browser reading, or a physical action, respond ONLY with these lines and STOP immediately (wait for Observation):',
    'Thought: <short reasoning>',
    'Action: <exact tool id from Available Tools>',
    'Action Input: <single valid JSON object>',
    '',
    '2. Do NOT fabricate Observation results. Wait until an Observation message is provided.',
    '3. Once you have enough information (or if no tool is needed), answer the user directly using:',
    'Thought: <short reasoning>',
    'Final Answer: <clear, grounded response>',
  ].join('\n');
}

function extractFirstJsonObject(input: string): Record<string, unknown> | null {
  const cleaned = input
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const firstBrace = cleaned.indexOf('{');
  if (firstBrace === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = firstBrace; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = cleaned.slice(firstBrace, i + 1);
          try {
            const parsed = JSON.parse(candidate) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              return parsed as Record<string, unknown>;
            }
          } catch {
            return null;
          }
          break;
        }
      }
    }
  }
  return null;
}

function normalizeToolId(raw: string, allowedToolIds: string[]): string | null {
  const clean = raw
    .trim()
    .replace(/^[`"'[\]]+|[`"'[\]]+$/g, '')
    .trim();
  if (!clean) return null;
  if (allowedToolIds.length === 0) return clean;

  const exact = allowedToolIds.find((id) => id.toLowerCase() === clean.toLowerCase());
  if (exact) return exact;

  // Allow common shorthand aliases from smaller local GGUFs
  const aliases: Record<string, string> = {
    weather: 'weather_time',
    get_weather: 'weather_time',
    time: 'weather_time',
    search: 'web_search',
    duckduckgo: 'web_search',
    url: 'fetch_url',
    fetch: 'fetch_url',
    rss: 'rss_read',
    playwright: 'playwright_browse',
    browser: 'playwright_browse',
    browse: 'playwright_browse',
    ha: 'home_assistant',
    homeassistant: 'home_assistant',
  };
  const mapped = aliases[clean.toLowerCase()];
  if (mapped && allowedToolIds.includes(mapped)) return mapped;
  return clean;
}

export function stripReActEnvelope(text: string): string {
  const finalIdx = text.search(/(?:^|\n)\s*Final Answer\s*:/i);
  if (finalIdx !== -1) {
    return text
      .slice(finalIdx)
      .replace(/^\s*Final Answer\s*:\s*/i, '')
      .trim();
  }
  return text.replace(/^\s*Thought\s*:[^\n]*\n?/i, '').trim();
}

export function parseReActOutput(
  rawText: string,
  allowedToolIds: string[]
): ParsedReActTurn {
  const text = rawText.trim();
  if (!text) {
    return { kind: 'final', thought: '', text: '' };
  }

  const thoughtMatch = /(?:^|\n)\s*Thought\s*:\s*([\s\S]*?)(?=\n\s*(?:Action|Final Answer)\s*:|$)/i.exec(
    text
  );
  const thought = thoughtMatch ? thoughtMatch[1].trim() : '';

  // Check if Action: is present (and appears before any hallucinated Final Answer, or without Final Answer)
  const actionMatch = /(?:^|\n)\s*Action\s*:\s*([^\n\r]+)/i.exec(text);
  const finalMatch = /(?:^|\n)\s*Final Answer\s*:\s*([\s\S]*)$/i.exec(text);

  if (actionMatch && (!finalMatch || actionMatch.index < finalMatch.index)) {
    const toolId = normalizeToolId(actionMatch[1], allowedToolIds);
    const afterAction = text.slice(actionMatch.index + actionMatch[0].length);
    const inputMatch = /(?:^|\n)\s*Action Input\s*:\s*([\s\S]*)/i.exec(afterAction);

    let args: Record<string, unknown> = {};
    if (inputMatch) {
      const parsed = extractFirstJsonObject(inputMatch[1]);
      if (parsed) {
        args = parsed;
      } else {
        const rawArg = inputMatch[1]
          .split(/\n\s*(?:Observation|Thought|Final Answer)\s*:/i)[0]
          .trim()
          .replace(/^["'`]+|["'`]+$/g, '');
        if (rawArg) {
          args = { input: rawArg };
        }
      }
    }

    if (toolId) {
      return {
        kind: 'tool_call',
        thought,
        toolId,
        args,
      };
    }
  }

  // Fallback: raw JSON tool invocation emitted by some local models
  const standaloneJson = extractFirstJsonObject(text);
  if (
    standaloneJson &&
    (typeof standaloneJson.action === 'string' ||
      typeof standaloneJson.tool === 'string' ||
      typeof standaloneJson.name === 'string')
  ) {
    const rawToolName = String(
      standaloneJson.action ?? standaloneJson.tool ?? standaloneJson.name
    );
    const toolId = normalizeToolId(rawToolName, allowedToolIds);
    const rawParams =
      standaloneJson.action_input ??
      standaloneJson.arguments ??
      standaloneJson.input ??
      standaloneJson.params;
    const args =
      rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
        ? (rawParams as Record<string, unknown>)
        : {};
    if (toolId && (allowedToolIds.length === 0 || allowedToolIds.includes(toolId))) {
      return {
        kind: 'tool_call',
        thought,
        toolId,
        args,
      };
    }
  }

  return {
    kind: 'final',
    thought,
    text: stripReActEnvelope(text),
  };
}

export function formatToolObservationForModel(params: {
  toolId: string;
  ok: boolean;
  denied?: boolean;
  summary?: string;
  output?: unknown;
  error?: string;
}): string {
  if (params.denied) {
    return `Observation (${params.toolId}): Execution was DENIED by the user. Acknowledge this respectfully and do not retry the denied action unless the user asks again.`;
  }
  if (!params.ok) {
    return `Observation (${params.toolId} ERROR): ${params.error || 'Tool execution failed.'}`;
  }

  let body = '';
  try {
    body =
      typeof params.output === 'string'
        ? params.output
        : JSON.stringify(params.output, null, 2);
  } catch {
    body = String(params.summary ?? 'Completed.');
  }

  const MAX_LEN = 4800;
  if (body.length > MAX_LEN) {
    body = `${body.slice(0, MAX_LEN)}\n...[truncated ${body.length - MAX_LEN} chars]`;
  }

  return `Observation (${params.toolId}):\n${body}\n\nNow continue using either another Action or Final Answer:`;
}
