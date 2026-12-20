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
  rssPresets: RssPreset[] = [],
  skillsSection = ''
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
    skillsSection ? `${skillsSection}\n` : '',
    '',
    'Available Tools:',
    toolLines.join('\n\n'),
    rssSection,
    'Strict ReAct Response Protocol:',
    '1. When you need live data, RSS/Atom articles, Playwright table extraction/screenshots, or a physical action, respond ONLY with these lines and STOP immediately (wait for Observation):',
    'Thought: <short reasoning>',
    'Action: <exact tool id from Available Tools>',
    'Action Input: <single valid JSON object>',
    '',
    '2. Tips for Browser & Feed tools:',
    '   - Use playwright_browse with {"url": "...", "action": "extract_tables"} to parse HTML tables into structured JSON, or {"url": "...", "action": "screenshot", "full_page": false} to save a local PNG screenshot.',
    '   - Use rss_read with {"preset": "Hacker News", "query": "topic", "limit": 8} or {"url": "...", "query": "..."} to query live RSS 2.0 / Atom feeds before summarizing.',
    '3. Do NOT fabricate Observation results. Wait until an Observation message is provided.',
    '4. Once you have enough information (or if no tool is needed), answer the user directly using:',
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

function normalizeToolCall(
  raw: string,
  allowedToolIds: string[],
  args: Record<string, unknown>
): { toolId: string | null; args: Record<string, unknown> } {
  const clean = raw
    .trim()
    .replace(/^[`"'[\]]+|[`"'[\]]+$/g, '')
    .trim();
  if (!clean) return { toolId: null, args };
  if (allowedToolIds.length === 0) return { toolId: clean, args };

  const exact = allowedToolIds.find((id) => id.toLowerCase() === clean.toLowerCase());
  if (exact) return { toolId: exact, args };

  const lower = clean.toLowerCase();
  const aliases: Record<string, { id: string; defaultAction?: string }> = {
    weather: { id: 'weather_time' },
    get_weather: { id: 'weather_time' },
    time: { id: 'weather_time' },
    search: { id: 'web_search' },
    duckduckgo: { id: 'web_search' },
    url: { id: 'fetch_url' },
    fetch: { id: 'fetch_url' },
    rss: { id: 'rss_read' },
    atom: { id: 'rss_read' },
    feed: { id: 'rss_read' },
    playwright: { id: 'playwright_browse' },
    browser: { id: 'playwright_browse' },
    browse: { id: 'playwright_browse' },
    extract_tables: { id: 'playwright_browse', defaultAction: 'extract_tables' },
    screenshot: { id: 'playwright_browse', defaultAction: 'screenshot' },
    ha: { id: 'home_assistant' },
    homeassistant: { id: 'home_assistant' },
  };
  const mapped = aliases[lower];
  if (mapped && allowedToolIds.includes(mapped.id)) {
    const nextArgs =
      mapped.defaultAction && !args.action
        ? { ...args, action: mapped.defaultAction }
        : args;
    return { toolId: mapped.id, args: nextArgs };
  }
  return { toolId: clean, args };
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

    const normalized = normalizeToolCall(actionMatch[1], allowedToolIds, args);
    if (normalized.toolId) {
      return {
        kind: 'tool_call',
        thought,
        toolId: normalized.toolId,
        args: normalized.args,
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
    const rawParams =
      standaloneJson.action_input ??
      standaloneJson.arguments ??
      standaloneJson.input ??
      standaloneJson.params;
    const args =
      rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
        ? (rawParams as Record<string, unknown>)
        : {};
    const normalized = normalizeToolCall(rawToolName, allowedToolIds, args);
    if (
      normalized.toolId &&
      (allowedToolIds.length === 0 || allowedToolIds.includes(normalized.toolId))
    ) {
      return {
        kind: 'tool_call',
        thought,
        toolId: normalized.toolId,
        args: normalized.args,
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
