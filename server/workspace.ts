import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BuildRunInfo,
  BuildStepInfo,
  WorkspaceFileInfo,
  WorkspaceSummary,
} from '../lib/types';
import { llamaManager } from './llamaManager';

const WORKSPACES_ROOT = path.resolve(process.cwd(), 'data', 'workspaces');
const MAX_FILES_PER_WORKSPACE = 60;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WORKSPACE_BYTES = 24 * 1024 * 1024;
const MAX_BUILD_STEPS = 24;
const MAX_RUNS_TRACKED = 40;
const ALLOWED_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.json',
  '.svg',
  '.txt',
  '.md',
  '.csv',
]);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

export function getWorkspacesRoot(): string {
  return WORKSPACES_ROOT;
}

function slugifyName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || 'build';
}

export function listWorkspaces(): WorkspaceSummary[] {
  fs.mkdirSync(WORKSPACES_ROOT, { recursive: true });
  const out: WorkspaceSummary[] = [];
  for (const entry of fs.readdirSync(WORKSPACES_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(WORKSPACES_ROOT, entry.name);
    const metaPath = path.join(dir, 'meta.json');
    let name = entry.name;
    let createdAt = '';
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        name?: string;
        createdAt?: string;
      };
      name = meta.name || entry.name;
      createdAt = meta.createdAt || '';
    } catch {
      // meta missing/corrupt - fall back to dir name
    }
    const files = collectWorkspaceFiles(dir);
    out.push({
      id: entry.name,
      name,
      createdAt,
      fileCount: files.length,
      totalBytes: files.reduce((acc, f) => acc + f.sizeBytes, 0),
    });
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return out;
}

export function createWorkspace(name: string): WorkspaceSummary {
  fs.mkdirSync(WORKSPACES_ROOT, { recursive: true });
  const id = `${slugifyName(name)}-${crypto.randomUUID().slice(0, 4)}`;
  const dir = path.join(WORKSPACES_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  const createdAt = new Date().toISOString();
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ name: name.trim() || id, createdAt }, null, 2),
    'utf8'
  );
  return {
    id,
    name: name.trim() || id,
    createdAt,
    fileCount: 0,
    totalBytes: 0,
  };
}

export function deleteWorkspace(id: string): boolean {
  const dir = getWorkspaceDir(id);
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

function getWorkspaceDir(id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error('Invalid workspace id.');
  }
  const dir = path.join(WORKSPACES_ROOT, id);
  if (!dir.startsWith(WORKSPACES_ROOT + path.sep)) {
    throw new Error('Invalid workspace path.');
  }
  return dir;
}

function safeWorkspaceFilePath(id: string, relPath: string): string {
  const clean = (relPath || '').trim().replace(/\\/g, '/');
  if (!clean || clean.startsWith('/') || clean.includes('..')) {
    throw new Error(`Unsafe file path "${relPath}".`);
  }
  const ext = path.extname(clean).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`File type "${ext || '(none)'}" is not allowed in workspaces.`);
  }
  const dir = getWorkspaceDir(id);
  const abs = path.resolve(dir, clean);
  if (!abs.startsWith(dir + path.sep)) {
    throw new Error(`Unsafe file path "${relPath}".`);
  }
  return abs;
}

function collectWorkspaceFiles(dir: string): WorkspaceFileInfo[] {
  const out: WorkspaceFileInfo[] = [];
  const walk = (current: string, relBase: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'meta.json') continue;
      const full = path.join(current, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(full);
          out.push({
            path: rel,
            sizeBytes: stat.size,
            modifiedAt: stat.mtime.toISOString(),
          });
        } catch {
          // ignore unreadable
        }
      }
    }
  };
  walk(dir, '');
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

export function listWorkspaceFiles(id: string): WorkspaceFileInfo[] {
  return collectWorkspaceFiles(getWorkspaceDir(id));
}

export function readWorkspaceFile(id: string, relPath: string): string {
  const abs = safeWorkspaceFilePath(id, relPath);
  if (!fs.existsSync(abs)) throw new Error(`File "${relPath}" not found.`);
  return fs.readFileSync(abs, 'utf8');
}

export function writeWorkspaceFile(
  id: string,
  relPath: string,
  content: string
): { path: string; bytes: number } {
  const abs = safeWorkspaceFilePath(id, relPath);
  const data = Buffer.from(content, 'utf8');
  if (data.length > MAX_FILE_BYTES) {
    throw new Error(`File "${relPath}" exceeds the ${MAX_FILE_BYTES} byte limit.`);
  }
  const dir = getWorkspaceDir(id);
  const existing = collectWorkspaceFiles(dir);
  const isNew = !fs.existsSync(abs);
  if (isNew && existing.length >= MAX_FILES_PER_WORKSPACE) {
    throw new Error(`Workspace file limit reached (${MAX_FILES_PER_WORKSPACE}).`);
  }
  const totalAfter =
    existing.reduce((acc, f) => acc + f.sizeBytes, 0) +
    data.length -
    (existing.find((f) => f.path === relPath)?.sizeBytes ?? 0);
  if (totalAfter > MAX_WORKSPACE_BYTES) {
    throw new Error('Workspace size limit reached.');
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
  return { path: relPath, bytes: data.length };
}

export function serveWorkspaceFile(
  id: string,
  relPath: string
): { bytes: Buffer; mime: string } | null {
  try {
    const abs = safeWorkspaceFilePath(id, relPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    const ext = path.extname(abs).toLowerCase();
    return {
      bytes: fs.readFileSync(abs),
      mime: MIME_BY_EXT[ext] ?? 'text/plain; charset=utf-8',
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The agent build loop (adapted from the proven Eyght Agent pattern)
// ---------------------------------------------------------------------------

interface ParsedCall {
  tool: 'write_file' | 'write_file_append' | 'read_file' | 'list_files' | 'read_skill';
  args: Record<string, unknown>;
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
          try {
            const parsed = JSON.parse(cleaned.slice(firstBrace, i + 1)) as unknown;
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

function stripContentFences(content: string): string {
  let c = content;
  const afterNewlines = c.replace(/^\r?\n+/, '');
  if (afterNewlines.startsWith('```')) {
    c = afterNewlines.replace(/^```[a-zA-Z]*\s*/, '');
    c = c.replace(/\s*```\s*$/, '');
  }
  return c;
}

function parseBuildCall(text: string): ParsedCall | null {
  const t = (text || '').trim();

  // 1. BLOCK FORMAT: write_file <path>\n<raw content>\nEOF  (no escaping)
  const blockRe =
    /(?:^|\r?\n)[ \t]*(write_file_append|write_file)[ \t]+["']?([A-Za-z0-9_\-./]+)["']?[ \t]*\r?\n([\s\S]*?)(?:\r?\n|^)[ \t]*(EOF|'''|```)[ \t]*(?=\r?\n|$)/i;
  const blockMatch = blockRe.exec(t);
  if (blockMatch) {
    const cmd = blockMatch[1].toLowerCase();
    const filePath = blockMatch[2];
    const content = stripContentFences(blockMatch[3]);
    return {
      tool: cmd === 'write_file_append' ? 'write_file_append' : 'write_file',
      args: { path: filePath, content },
    };
  }

  // 2. JSON call (small files / read_file / list_files)
  const obj = extractFirstJsonObject(t) as Record<string, unknown> | null;
  if (obj && typeof obj.tool === 'string') {
    const tool = String(obj.tool).toLowerCase().replace(/-/g, '_');
    const rawArgs =
      (obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)
        ? (obj.args as Record<string, unknown>)
        : {}) ?? {};
    const args: Record<string, unknown> = {
      path: (rawArgs.path as string) ?? (obj.path as string),
      content: (rawArgs.content as string) ?? (obj.content as string),
    };
    if (tool === 'write_file' && typeof args.content === 'string' && args.path) {
      return { tool: 'write_file', args };
    }
    if (tool === 'write_file_append' && typeof args.content === 'string' && args.path) {
      return { tool: 'write_file_append', args };
    }
    if (tool === 'read_file' && typeof args.path === 'string') {
      return { tool: 'read_file', args };
    }
    if (tool === 'list_files') {
      return { tool: 'list_files', args: {} };
    }
    if (tool === 'read_skill' || tool === 'skill_read') {
      return {
        tool: 'read_skill',
        args: { name: rawArgs.name ?? obj.name ?? args.path },
      };
    }
  }

  return null;
}

function looksLikeTruncatedWrite(text: string): boolean {
  const t = (text || '').trim();
  if (/(?:^|\n)[ \t]*(write_file_append|write_file)[ \t]+["']?[A-Za-z0-9_\-./]+/i.test(t)) {
    // a write command exists but no EOF terminator -> truncated
    return true;
  }
  if (/^\{\s*"tool"\s*:\s*"write_file/.test(t)) return true;
  return false;
}

function extractRawHtmlDocument(text: string): string | null {
  const t = (text || '').trim();
  const startMatch = /(?:<!DOCTYPE\s+html|<html[\s>])/i.exec(t);
  const endIdx = t.toLowerCase().lastIndexOf('</html>');
  if (startMatch && endIdx !== -1) {
    return t.slice(startMatch.index, endIdx + '</html>'.length);
  }
  return null;
}

function looksLikeStall(text: string): boolean {
  const t = (text || '').trim();
  if (!t) return true;
  if (t.length > 600) return false;
  if (t.endsWith(':')) return true;
  if (/^(let me|i will now|i'll now|now |next,|first,|okay,)/i.test(t) && t.length < 300) {
    return true;
  }
  return false;
}

const BUILD_SYSTEM_PROMPT = `You are a BUILD agent running inside OmniRun on the user's own PC.
You build things by writing files: websites, interactive diagrams, charts,
dashboards, explainers, tools - anything that renders in a browser. The user
watches your files appear LIVE as you write them, so build step by step.

HOW TO WRITE FILES:
For any file bigger than ~30 lines, use the BLOCK FORMAT (raw content, NO
JSON escaping, NO markdown fences):

write_file <path>
<the raw file content>
EOF

The last line must be exactly EOF on its own line.
To CONTINUE a big file that was cut off, use the same format with
write_file_append <path> ... EOF (appends to the file).
For SMALL files you may also use JSON:
{"tool": "write_file", "args": {"path": "...", "content": "..."}}

TO CHECK YOUR OWN WORK (required before finishing):
{"tool": "read_file", "args": {"path": "..."}}
or list the files: {"tool": "list_files", "args": {}}

EXPERT SKILLS (1,000+ how-to guides - diagram-design, websites, games,
security and more). For ANY task, first read the matching skill and follow
its rules: {"tool": "read_skill", "args": {"name": "diagram-design"}}
Use a partial name to search - the result lists close matches.

WHAT TO BUILD:
- Everything must be SELF-CONTAINED: pure HTML + CSS + vanilla JavaScript
  + SVG. NO external links, NO CDN, NO internet images or fonts - the
  build must work 100% offline.
- index.html is ALWAYS the entry point - create it (multi-page builds can
  link other pages with relative paths).
- DIAGRAMS / CHARTS: build them as interactive HTML + SVG - boxes, arrows,
  connectors, labels, hover tooltips, clickable nodes/steps, zoom or
  step-through controls where it helps. Never describe a diagram in text
  only - BUILD it as a working visual.
- WEBSITES: nav + hero + content sections + footer, fully responsive.
- GAMES / DASHBOARDS / TOOLS: fully working interactions, real state.

SELF-CHECK LOOP (REQUIRED before your final summary):
1. After writing index.html, read_file it back.
2. Check: is it complete? every requested section present? does it close
   </html>? any obvious bug?
3. If ANYTHING is missing or broken, rewrite the file with write_file.
   Never claim done without checking your work.

WHEN FINISHED, reply with:
Final Answer: <2-4 line summary of what you built>

RULES:
- ONE tool call per reply. The result comes back as the next message.
- NEVER put big file content inside JSON - BLOCK FORMAT only.
- Never leave the job half-finished - finish each file before the summary.`;

function buildSkillsIntro(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { buildSkillsPromptSection } = require('./skills') as {
      buildSkillsPromptSection: (max?: number) => string;
    };
    return buildSkillsPromptSection(25);
  } catch {
    return '';
  }
}

function buildUserInstruction(prompt: string, workspaceId: string): string {
  const files = listWorkspaceFiles(workspaceId);
  const fileList =
    files.length > 0
      ? files.map((f) => `- ${f.path} (${f.sizeBytes} bytes)`).join('\n')
      : '(empty - nothing built yet)';
  const today = new Date();
  const dateLine = today.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  return `CURRENT DATE: ${dateLine}. Any copyright/footer year must be ${today.getFullYear()}.

CURRENT WORKSPACE FILES:
${fileList}

USER TASK:
${prompt.trim()}`;
}

// A single build reply can take a long time: a 12B model writing a whole
// HTML file at ~1-2 tok/s (partially CPU-offloaded on a 12GB card) can run
// 10+ minutes. 20 minutes per attempt, with automatic retries on timeout,
// so a slow generation NEVER kills the build with 'aborted due to timeout'.
const BUILD_TURN_TIMEOUT_MS = 20 * 60 * 1000;
const MAX_TURN_RETRIES = 2;

function isTimeoutLikeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'TimeoutError' ||
    err.name === 'AbortError' ||
    /aborted due to timeout|signal has aborted|ETIMEDOUT|ECONNRESET/i.test(err.message)
  );
}

async function chatOnce(
  modelId: string,
  messages: Array<{ role: string; content: string }>,
  maxTokens: number
): Promise<string> {
  // Builds need a bigger window than chat: the model writes whole files and
  // reads its own work back. Ask llamaManager for at least 8192 context
  // (it reloads the model with the larger ctx if it was loaded smaller),
  // and escalate further if a single reply still overflows.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const minCtx = attempt === 1 ? 8192 : attempt === 2 ? 16384 : 32768;
    const proc = await llamaManager.ensureModelReadyForInference(modelId, {
      minCtx,
    });
    const res = await fetch(`http://127.0.0.1:${proc.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages,
        temperature: 0.4,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(BUILD_TURN_TIMEOUT_MS),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content ?? '';
    }
    const body = await res.text().catch(() => '');
    const isCtxOverflow =
      res.status === 400 &&
      /exceed_context_size|exceeds the available context/i.test(body);
    if (!isCtxOverflow || attempt === 3) {
      throw new Error(`Model call failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
    }
    // context overflow: the next attempt escalates minCtx and llamaManager
    // reloads the model with the larger window
  }
  throw new Error('Model call failed.');
}

// Keep the conversation inside the model's context: compact the OLDEST
// assistant/user pairs (after the system prompt and the task message) once
// the estimated token count approaches the budget.
const HISTORY_CHAR_BUDGET = 15000;

function historyCharCount(messages: Array<{ role: string; content: string }>): number {
  return messages.reduce((acc, m) => acc + m.content.length, 0);
}

function trimBuildHistory(messages: Array<{ role: string; content: string }>): void {
  let trimmed = false;
  // drop the oldest assistant+user pair after the system prompt and task
  while (historyCharCount(messages) > HISTORY_CHAR_BUDGET && messages.length > 5) {
    messages.splice(2, 2);
    trimmed = true;
  }
  if (trimmed) {
    messages.splice(2, 0, {
      role: 'user',
      content:
        '[context note] earlier steps from this build session were trimmed to fit the context window - your files on disk are unchanged.',
    });
  }
}

const buildRuns = new Map<string, BuildRunInfo>();

export function getBuildRun(runId: string): BuildRunInfo | null {
  return buildRuns.get(runId) ?? null;
}

function pruneOldRuns(): void {
  const runs = Array.from(buildRuns.values()).sort((a, b) =>
    b.startedAt.localeCompare(a.startedAt)
  );
  for (const stale of runs.slice(MAX_RUNS_TRACKED)) {
    buildRuns.delete(stale.id);
  }
}

function pushStep(run: BuildRunInfo, step: Omit<BuildStepInfo, 'n' | 'at'>): void {
  const full: BuildStepInfo = {
    ...step,
    n: run.steps.length + 1,
    at: new Date().toISOString(),
  };
  run.steps.push(full);
  notifyBuildRun(run, full);
}

type BuildRunListener = (event: {
  step?: BuildStepInfo;
  run: BuildRunInfo;
}) => void;

const buildRunListeners = new Map<string, Set<BuildRunListener>>();

// Live-stream every build step to the UI over SSE (no polling).
export function subscribeBuildRun(runId: string, listener: BuildRunListener): () => void {
  let set = buildRunListeners.get(runId);
  if (!set) {
    set = new Set();
    buildRunListeners.set(runId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) buildRunListeners.delete(runId);
  };
}

function notifyBuildRun(run: BuildRunInfo, step?: BuildStepInfo): void {
  const set = buildRunListeners.get(run.id);
  if (!set || set.size === 0) return;
  const payload = { step, run: { ...run, steps: [...run.steps] } };
  for (const listener of set) {
    try {
      listener(payload);
    } catch {
      // ignore listener errors
    }
  }
}

function finishRun(run: BuildRunInfo, status: 'done' | 'error', error?: string): void {
  run.status = status;
  run.error = error ?? null;
  run.finishedAt = new Date().toISOString();
  notifyBuildRun(run);
}

async function runBuildLoop(params: {
  run: BuildRunInfo;
  prompt: string;
  maxSteps: number;
}): Promise<void> {
  const { run, prompt } = params;
  const maxSteps = Math.max(2, Math.min(MAX_BUILD_STEPS, params.maxSteps || 10));
  const messages: Array<{ role: string; content: string }> = [
    {
      role: 'system',
      content: buildSkillsIntro()
        ? `${BUILD_SYSTEM_PROMPT}\n\n${buildSkillsIntro()}`
        : BUILD_SYSTEM_PROMPT,
    },
    { role: 'user', content: buildUserInstruction(prompt, run.workspaceId) },
  ];

  let stalls = 0;
  let indexNudges = 0;

  for (let step = 0; step < maxSteps; step++) {
    if (!buildRuns.has(run.id)) return; // deleted mid-run
    trimBuildHistory(messages);

    let reply: string | null = null;
    let lastErr: string | null = null;
    for (
      let turnAttempt = 0;
      turnAttempt <= MAX_TURN_RETRIES && reply === null;
      turnAttempt++
    ) {
      try {
        reply = await chatOnce(run.model, messages, 3500);
        lastErr = null;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : 'Model call failed.';
        if (isTimeoutLikeError(err) && turnAttempt < MAX_TURN_RETRIES) {
          pushStep(run, {
            type: 'correction',
            detail: `generation timed out after ${BUILD_TURN_TIMEOUT_MS / 60000} min - retrying the same step (attempt ${turnAttempt + 2} of ${MAX_TURN_RETRIES + 1})`,
          });
        }
      }
    }
    if (reply === null || lastErr !== null) {
      const msg = lastErr ?? 'Model call failed.';
      pushStep(run, { type: 'error', detail: msg });
      finishRun(run, 'error', msg);
      return;
    }

    const call = parseBuildCall(reply);

    if (call) {
      // ---- execute the tool ----
      const obsParts: string[] = [];
      try {
        if (call.tool === 'write_file') {
          const rel = String(call.args.path ?? '').trim();
          const content = String(call.args.content ?? '');
          const written = writeWorkspaceFile(run.workspaceId, rel, content);
          pushStep(run, {
            type: 'write',
            path: written.path,
            bytes: written.bytes,
            detail: `wrote ${written.path} (${written.bytes} bytes)`,
          });
          // Path-collision guard: writing to a NEW path while the workspace
          // already has a root file with the same basename is almost always
          // a path mistake - point it out so the model can correct itself.
          const base = written.path.split('/').pop() ?? '';
          const existingTwin = listWorkspaceFiles(run.workspaceId).find(
            (f) => f.path === base && f.path !== written.path
          );
          const pathNote = existingTwin
            ? `\nNOTE: you wrote "${written.path}" but the workspace already has "${existingTwin.path}" at its root - ` +
              `if you meant to UPDATE that existing file, rewrite it at its exact path "${existingTwin.path}" with write_file.`
            : '';
          obsParts.push(
            `TOOL RESULT (write_file): saved ${written.path} (${written.bytes} bytes). The user can see this file live in the preview now.${pathNote}`
          );
        } else if (call.tool === 'write_file_append') {
          const rel = String(call.args.path ?? '').trim();
          const content = String(call.args.content ?? '');
          const existing = readWorkspaceFile(run.workspaceId, rel);
          const written = writeWorkspaceFile(run.workspaceId, rel, existing + content);
          pushStep(run, {
            type: 'append',
            path: written.path,
            bytes: written.bytes,
            detail: `appended ${content.length} chars to ${written.path} (now ${written.bytes} bytes)`,
          });
          obsParts.push(
            `TOOL RESULT (write_file_append): appended ${content.length} chars to ${rel} (file is now ${written.bytes} bytes).`
          );
        } else if (call.tool === 'read_file') {
          const rel = String(call.args.path ?? '').trim();
          const content = readWorkspaceFile(run.workspaceId, rel);
          pushStep(run, { type: 'read', path: rel, detail: `read back ${rel}` });
          const body =
            content.length > 6000
              ? `${content.slice(0, 6000)}\n...[truncated, ${content.length} total chars]`
              : content;
          obsParts.push(
            `TOOL RESULT (read_file ${rel}):\n${body}\n\nNow CHECK it: if anything is missing or broken, rewrite the whole file with write_file. If it is complete, finish with "Final Answer: ..." if you have nothing else to build.`
          );
        } else if (call.tool === 'read_skill') {
          const { readSkillContent, getSkillsIndex } = await import('./skills');
          const needle = String(call.args.name ?? '').trim();
          const skill = needle ? readSkillContent(needle) : null;
          if (skill) {
            pushStep(run, {
              type: 'read',
              detail: `loaded skill "${skill.name}" (${skill.content.length} chars)`,
            });
            const body =
              skill.content.length > 9000
                ? `${skill.content.slice(0, 9000)}\n...[truncated - follow what you read]`
                : skill.content;
            obsParts.push(
              `TOOL RESULT (read_skill "${skill.name}"):\n${body}\n\nNow BUILD following this skill's rules (write_file BLOCK FORMAT). If you need another skill, call read_skill again.`
            );
          } else {
            const suggestions = getSkillsIndex()
              .filter((s) =>
                needle
                  .toLowerCase()
                  .split(/\s+/)
                  .some((w) => s.name.toLowerCase().includes(w))
              )
              .slice(0, 10)
              .map((s) => s.name);
            pushStep(run, {
              type: 'correction',
              detail: `skill "${needle}" not found${suggestions.length ? ' - close matches listed' : ''}`,
            });
            obsParts.push(
              `TOOL RESULT (read_skill ERROR): no skill matches "${needle}".${
                suggestions.length
                  ? ` Close skills: ${suggestions.join(', ')}. Call read_skill again with one of these.`
                  : ' Try a shorter/partial name.'
              }`
            );
          }
        } else {
          const files = listWorkspaceFiles(run.workspaceId);
          pushStep(run, { type: 'list', detail: `listed ${files.length} files` });
          obsParts.push(
            `TOOL RESULT (list_files):\n${
              files.length
                ? files.map((f) => `- ${f.path} (${f.sizeBytes} bytes)`).join('\n')
                : '(empty)'
            }`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Tool failed.';
        pushStep(run, { type: 'error', path: String(call.args.path ?? ''), detail: msg });
        obsParts.push(`TOOL RESULT (ERROR): ${msg} Fix the problem and try again.`);
      }
      messages.push({ role: 'assistant', content: reply });
      messages.push({ role: 'user', content: obsParts.join('\n\n') });
      continue;
    }

    // ---- no parseable call: guards (Eyght Agent pattern) ----

    // 1. truncated write: a write_file with no EOF must never be accepted
    if (looksLikeTruncatedWrite(reply)) {
      const correction =
        'CONTINUATION REQUIRED: your file write was cut off (no EOF line) - NOTHING was saved. ' +
        'NEVER wrap big files in JSON. If no part of the file is on disk yet, rewrite it from the START ' +
        'in BLOCK FORMAT: write_file <path>, raw content, then a line that reads exactly EOF. ' +
        'If a first part IS on disk, resume with write_file_append <same path> from where it stopped.';
      pushStep(run, { type: 'correction', detail: 'truncated write detected - asking model to resume' });
      messages.push({ role: 'assistant', content: reply });
      messages.push({ role: 'user', content: correction });
      continue;
    }

    // 2. fenced/raw HTML salvage: reply IS a full HTML document with no call
    const doc = extractRawHtmlDocument(reply);
    if (doc && doc.length > 400) {
      try {
        const written = writeWorkspaceFile(run.workspaceId, 'index.html', doc);
        pushStep(run, {
          type: 'salvage',
          path: 'index.html',
          bytes: written.bytes,
          detail: `salvaged a raw HTML reply -> index.html (${written.bytes} bytes)`,
        });
        const note =
          `TOOL RESULT (write_file): I saved your HTML reply to index.html (${written.bytes} bytes) for you - ` +
          'it may be INCOMPLETE. read_file it back and CHECK it against the task: ' +
          'is EVERY requested section really there? does it close </html>? If anything is missing or ' +
          'broken, reply with a COMPLETE rewrite in write_file BLOCK FORMAT (no fences, no prose). ' +
          'Only if it is complete, reply with "Final Answer: ...".';
        messages.push({ role: 'assistant', content: reply });
        messages.push({ role: 'user', content: note });
        continue;
      } catch {
        // fall through to final
      }
    }

    // 3. stall nudge: short preamble/announcement instead of a call
    if (stalls < 8 && looksLikeStall(reply)) {
      stalls += 1;
      const correction =
        'CONTINUATION REQUIRED: your last reply only announced a step or was empty. Your ENTIRE next ' +
        'reply must be ONE tool call (write_file BLOCK FORMAT for files, JSON for small calls), ' +
        'or the final summary ("Final Answer: ...") if the work is truly complete. No prose only.';
      pushStep(run, { type: 'correction', detail: 'stall detected - nudging model to act' });
      messages.push({ role: 'assistant', content: reply });
      messages.push({ role: 'user', content: correction });
      continue;
    }

    // ---- final answer ----
    // Enforce the entry point: the user's preview shows index.html.
    const wsFiles = listWorkspaceFiles(run.workspaceId);
    const hasIndex = wsFiles.some((f) => f.path === 'index.html' || f.path === 'index.htm');
    if (
      !hasIndex &&
      indexNudges < 2 &&
      wsFiles.some((f) => /\.html?$/i.test(f.path))
    ) {
      indexNudges += 1;
      const correction =
        'REQUIRED BEFORE FINISHING: the workspace has no index.html - the user preview ONLY shows index.html. ' +
        'Create index.html now with the write_file BLOCK FORMAT: either write the full page again as index.html, ' +
        'or write a small index.html that presents the build (redirect or embed). Then give your final summary.';
      pushStep(run, {
        type: 'correction',
        detail: 'no index.html - asking model to create the entry point',
      });
      messages.push({ role: 'assistant', content: reply });
      messages.push({ role: 'user', content: correction });
      continue;
    }

    let summaryText = (reply || '')
      .replace(/^```[a-zA-Z]*\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
    if (/^TOOL RESULT/i.test(summaryText) || /^\{"tool"/i.test(summaryText)) {
      summaryText = '(build updated - check the files and the preview)';
    }
    const summary = summaryText;
    pushStep(run, {
      type: 'final',
      detail: summary ? summary.slice(0, 500) : '(no summary text)',
    });
    run.summary = summary || 'Build finished.';
    finishRun(run, 'done');
    return;
  }

  pushStep(run, {
    type: 'info',
    detail: `step limit reached (${maxSteps}) - stopping. Files on disk are kept.`,
  });
  run.summary = `Stopped after ${maxSteps} steps. Files on disk are kept - you can send a fix instruction to continue.`;
  finishRun(run, 'done');
}

export function startBuildRun(params: {
  workspaceId: string;
  prompt: string;
  model: string;
  maxSteps?: number;
}): BuildRunInfo {
  // sanity: workspace must exist
  getWorkspaceDir(params.workspaceId);
  const run: BuildRunInfo = {
    id: `run-${crypto.randomUUID().slice(0, 10)}`,
    workspaceId: params.workspaceId,
    model: params.model,
    status: 'running',
    steps: [],
    summary: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  };
  buildRuns.set(run.id, run);
  pruneOldRuns();

  void runBuildLoop({
    run,
    prompt: params.prompt,
    maxSteps: params.maxSteps ?? 10,
  }).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : 'Build failed.';
    pushStep(run, { type: 'error', detail: msg });
    finishRun(run, 'error', msg);
  });

  return run;
}
