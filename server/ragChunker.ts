import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RagChunkingMode } from '../lib/types';

export interface ChunkCandidate {
  symbolName: string | null;
  startLine: number;
  endLine: number;
  text: string;
  tokenEstimate: number;
}

export interface ScannedFolderFile {
  relativePath: string;
  absolutePath: string;
  language: string;
  sizeBytes: number;
  content: string;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB per file
const MAX_FOLDER_FILES = 1500;

const ALWAYS_IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.next',
  '.next-dev',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
]);

const ALWAYS_IGNORED_FILE_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|crt|der|jks|keystore)$/i,
  /\.(gguf|bin|safetensors|pt|pth|onnx|wasm|exe|dll|so|dylib|zip|tar|gz|7z|rar|png|jpg|jpeg|gif|webp|ico|pdf|mp3|mp4|mov|wav|woff|woff2|ttf|eot|sqlite|db)$/i,
  /^package-lock\.json$/i,
  /^yarn\.lock$/i,
  /^pnpm-lock\.yaml$/i,
  /^Cargo\.lock$/i,
];

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  ts: 'typescript',
  tsx: 'tsx',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'jsx',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  sql: 'sql',
  graphql: 'graphql',
  gql: 'graphql',
  md: 'markdown',
  mdx: 'markdown',
  txt: 'text',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  html: 'html',
  css: 'css',
  scss: 'scss',
  dockerfile: 'dockerfile',
};

const CODE_LANGUAGES = new Set([
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  'python',
  'rust',
  'go',
  'java',
  'kotlin',
  'c',
  'cpp',
  'csharp',
  'ruby',
  'php',
  'swift',
  'bash',
  'powershell',
  'sql',
]);

export function detectLanguageFromPath(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  const ext = path.extname(base).replace(/^\./, '');
  return EXTENSION_LANGUAGE_MAP[ext] ?? 'text';
}

export function isSupportedTextFilename(filename: string): boolean {
  const base = path.basename(filename);
  if (ALWAYS_IGNORED_FILE_PATTERNS.some((re) => re.test(base))) return false;
  const lower = base.toLowerCase();
  if (lower === 'dockerfile' || lower === 'makefile' || lower === 'readme' || lower === 'license') {
    return true;
  }
  const ext = path.extname(lower).replace(/^\./, '');
  return Boolean(EXTENSION_LANGUAGE_MAP[ext]);
}

export function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Validates that a user-provided local directory path is safe to index (blocking
 * sensitive system/credential roots and symlink escapes).
 */
export function validateIndexableFolderPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Folder path is required.');
  }
  const expanded = trimmed.startsWith('~/')
    ? path.join(os.homedir(), trimmed.slice(2))
    : trimmed;
  const resolved = path.resolve(expanded);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Directory does not exist: ${resolved}`);
  }
  const real = fs.realpathSync(resolved);
  const stat = fs.statSync(real);
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${real}`);
  }

  const normalized = real.replace(/\\/g, '/').toLowerCase();
  const homeNorm = os.homedir().replace(/\\/g, '/').toLowerCase();

  const blockedExactOrPrefix = [
    '/etc',
    '/proc',
    '/sys',
    '/dev',
    '/boot',
    '/root',
    '/private/etc',
    '/var/run',
    '/var/lib',
    'c:/windows',
    'c:/programdata',
    `${homeNorm}/.ssh`,
    `${homeNorm}/.aws`,
    `${homeNorm}/.gnupg`,
    `${homeNorm}/.kube`,
    `${homeNorm}/.omnirun/security`,
    `${homeNorm}/.omnirun/backups`,
  ];

  // Reject filesystem root or home directory itself to avoid accidentally scanning the entire machine
  if (normalized === '/' || normalized === homeNorm || /^[a-z]:\/?$/.test(normalized)) {
    throw new Error(
      'Indexing the filesystem root or entire home directory is blocked. Select a specific project or docs folder.'
    );
  }

  for (const blocked of blockedExactOrPrefix) {
    if (normalized === blocked || normalized.startsWith(`${blocked}/`)) {
      throw new Error(`Indexing sensitive system or credential directory "${real}" is not allowed.`);
    }
  }

  return real;
}

interface GitignoreRule {
  negated: boolean;
  dirOnly: boolean;
  regex: RegExp;
}

function globToRegex(pattern: string): RegExp {
  const anchored = pattern.startsWith('/');
  const clean = anchored ? pattern.slice(1) : pattern;
  let reStr = anchored ? '^' : '(^|/)';
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === '*' && clean[i + 1] === '*') {
      if (clean[i + 2] === '/') {
        reStr += '(?:.+/)?';
        i += 3;
      } else {
        reStr += '.*';
        i += 2;
      }
    } else if (ch === '*') {
      reStr += '[^/]*';
      i += 1;
    } else if (ch === '?') {
      reStr += '[^/]';
      i += 1;
    } else if ('\\^$+?.()|[]{}'.includes(ch)) {
      reStr += `\\${ch}`;
      i += 1;
    } else {
      reStr += ch;
      i += 1;
    }
  }
  reStr += '($|/)';
  return new RegExp(reStr);
}

export function parseGitignore(gitignoreText: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const rawLine of gitignoreText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let pattern = line;
    let negated = false;
    if (pattern.startsWith('!')) {
      negated = true;
      pattern = pattern.slice(1);
    }
    let dirOnly = false;
    if (pattern.endsWith('/')) {
      dirOnly = true;
      pattern = pattern.slice(0, -1);
    }
    if (!pattern) continue;
    try {
      rules.push({ negated, dirOnly, regex: globToRegex(pattern) });
    } catch {
      // skip malformed glob
    }
  }
  return rules;
}

export function isGitignored(
  relativePosixPath: string,
  isDir: boolean,
  rules: GitignoreRule[]
): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(relativePosixPath)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

export function scanCodebaseFolder(
  folderPath: string,
  maxFiles = MAX_FOLDER_FILES
): {
  rootRealPath: string;
  files: ScannedFolderFile[];
  skippedCount: number;
} {
  const rootRealPath = validateIndexableFolderPath(folderPath);
  const rootGitignorePath = path.join(rootRealPath, '.gitignore');
  const gitignoreRules = fs.existsSync(rootGitignorePath)
    ? parseGitignore(fs.readFileSync(rootGitignorePath, 'utf8'))
    : [];

  const files: ScannedFolderFile[] = [];
  let skippedCount = 0;

  const walk = (currentDir: string) => {
    if (files.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      skippedCount += 1;
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      const fullPath = path.resolve(currentDir, entry.name);
      if (!fullPath.startsWith(rootRealPath + path.sep)) {
        skippedCount += 1;
        continue;
      }

      const relPosix = path.relative(rootRealPath, fullPath).split(path.sep).join('/');

      if (entry.isSymbolicLink()) {
        // Prevent symlink escape outside the indexed project root
        try {
          const targetReal = fs.realpathSync(fullPath);
          if (!targetReal.startsWith(rootRealPath + path.sep)) {
            skippedCount += 1;
            continue;
          }
        } catch {
          skippedCount += 1;
          continue;
        }
      }

      if (entry.isDirectory()) {
        if (ALWAYS_IGNORED_DIRS.has(entry.name) || isGitignored(relPosix, true, gitignoreRules)) {
          skippedCount += 1;
          continue;
        }
        walk(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;

      if (
        !isSupportedTextFilename(entry.name) ||
        isGitignored(relPosix, false, gitignoreRules)
      ) {
        skippedCount += 1;
        continue;
      }

      try {
        const stat = fs.statSync(fullPath);
        if (stat.size === 0 || stat.size > MAX_FILE_BYTES) {
          skippedCount += 1;
          continue;
        }
        const rawBuf = fs.readFileSync(fullPath);
        if (isLikelyBinaryBuffer(rawBuf)) {
          skippedCount += 1;
          continue;
        }
        const content = rawBuf.toString('utf8');
        files.push({
          relativePath: relPosix,
          absolutePath: fullPath,
          language: detectLanguageFromPath(entry.name),
          sizeBytes: stat.size,
          content,
        });
      } catch {
        skippedCount += 1;
      }
    }
  };

  walk(rootRealPath);
  return { rootRealPath, files, skippedCount };
}

const CODE_BOUNDARY_REGEXES: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/,
  /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
  /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z0-9_$]+)/,
  /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/,
  /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/,
  /^\s*class\s+([A-Za-z0-9_]+)\s*[:(]/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z0-9_<>]+)/,
  /^\s*func\s+(?:\([^)]+\)\s+)?([A-Za-z0-9_]+)\s*\(/,
  /^\s*type\s+([A-Za-z0-9_]+)\s+(?:struct|interface)\b/,
];

function extractCodeSymbol(line: string): string | null {
  for (const re of CODE_BOUNDARY_REGEXES) {
    const match = re.exec(line);
    if (match?.[1]) return match[1];
  }
  return null;
}

function splitLargeLinesWindow(
  lines: string[],
  baseStartLine: number,
  symbolName: string | null,
  maxChars: number,
  overlapLines: number
): ChunkCandidate[] {
  const chunks: ChunkCandidate[] = [];
  let cursor = 0;

  while (cursor < lines.length) {
    let end = cursor;
    let charCount = 0;
    while (end < lines.length) {
      const nextLen = lines[end].length + 1;
      if (end > cursor && charCount + nextLen > maxChars) break;
      charCount += nextLen;
      end += 1;
    }
    const text = lines.slice(cursor, end).join('\n').trim();
    if (text.length > 0) {
      chunks.push({
        symbolName,
        startLine: baseStartLine + cursor,
        endLine: baseStartLine + end - 1,
        text,
        tokenEstimate: Math.max(1, Math.ceil(text.length / 4)),
      });
    }
    if (end >= lines.length) break;
    cursor = Math.max(cursor + 1, end - overlapLines);
  }

  return chunks;
}

function chunkCodeContent(
  content: string,
  maxChars = 1400,
  overlapLines = 4
): ChunkCandidate[] {
  const lines = content.split(/\r?\n/);
  const sections: Array<{ symbolName: string | null; startLine: number; lines: string[] }> = [];

  let currentSymbol: string | null = null;
  let currentStart = 1;
  let currentLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    const sym = extractCodeSymbol(line);

    if (sym && currentLines.length >= 6) {
      sections.push({
        symbolName: currentSymbol,
        startLine: currentStart,
        lines: currentLines,
      });
      currentSymbol = sym;
      currentStart = lineNo;
      currentLines = [line];
    } else {
      if (sym && !currentSymbol) {
        currentSymbol = sym;
      }
      currentLines.push(line);
    }
  }

  if (currentLines.length > 0) {
    sections.push({
      symbolName: currentSymbol,
      startLine: currentStart,
      lines: currentLines,
    });
  }

  // Merge tiny consecutive sections and split oversized ones cleanly
  const chunks: ChunkCandidate[] = [];
  for (const sec of sections) {
    const joined = sec.lines.join('\n').trim();
    if (!joined) continue;
    if (joined.length <= maxChars) {
      chunks.push({
        symbolName: sec.symbolName,
        startLine: sec.startLine,
        endLine: sec.startLine + sec.lines.length - 1,
        text: joined,
        tokenEstimate: Math.max(1, Math.ceil(joined.length / 4)),
      });
    } else {
      chunks.push(
        ...splitLargeLinesWindow(sec.lines, sec.startLine, sec.symbolName, maxChars, overlapLines)
      );
    }
  }

  return chunks;
}

function chunkMarkdownContent(
  content: string,
  maxChars = 1400,
  overlapLines = 3
): ChunkCandidate[] {
  const lines = content.split(/\r?\n/);
  const headingStack: Array<{ level: number; text: string }> = [];
  const sections: Array<{ symbolName: string | null; startLine: number; lines: string[] }> = [];

  let currentStart = 1;
  let currentHeading: string | null = null;
  let currentLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    const headingMatch = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      if (currentLines.length > 0 && currentLines.join('\n').trim().length > 0) {
        sections.push({
          symbolName: currentHeading,
          startLine: currentStart,
          lines: currentLines,
        });
      }
      const level = headingMatch[1].length;
      const title = headingMatch[2].replace(/#+\s*$/, '').trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text: title });
      currentHeading = headingStack.map((h) => h.text).join(' > ');
      currentStart = lineNo;
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }

  if (currentLines.length > 0) {
    sections.push({
      symbolName: currentHeading,
      startLine: currentStart,
      lines: currentLines,
    });
  }

  const chunks: ChunkCandidate[] = [];
  for (const sec of sections) {
    const joined = sec.lines.join('\n').trim();
    if (!joined) continue;
    if (joined.length <= maxChars) {
      chunks.push({
        symbolName: sec.symbolName,
        startLine: sec.startLine,
        endLine: sec.startLine + sec.lines.length - 1,
        text: joined,
        tokenEstimate: Math.max(1, Math.ceil(joined.length / 4)),
      });
    } else {
      chunks.push(
        ...splitLargeLinesWindow(sec.lines, sec.startLine, sec.symbolName, maxChars, overlapLines)
      );
    }
  }

  return chunks;
}

export function chunkDocumentText(params: {
  content: string;
  language: string;
  mode?: RagChunkingMode;
  maxChars?: number;
}): ChunkCandidate[] {
  const mode = params.mode ?? 'auto';
  const maxChars = params.maxChars ?? 1400;
  const trimmed = params.content.trim();
  if (!trimmed) return [];

  if (mode === 'markdown' || (mode === 'auto' && params.language === 'markdown')) {
    return chunkMarkdownContent(params.content, maxChars);
  }
  if (mode === 'code' || (mode === 'auto' && CODE_LANGUAGES.has(params.language))) {
    return chunkCodeContent(params.content, maxChars);
  }
  const lines = params.content.split(/\r?\n/);
  return splitLargeLinesWindow(lines, 1, null, maxChars, 3);
}
