import fs from 'node:fs';
import path from 'node:path';

// The user's checked skill library (SkillSpector Studio territory).
// Override with OMNIRUN_SKILLS_DIR if the library moves.
export const SKILLS_DIR = process.env.OMNIRUN_SKILLS_DIR?.trim()
  ? path.resolve(process.env.OMNIRUN_SKILLS_DIR.trim())
  : path.resolve('D:\\', 'agent-skills');

export interface SkillEntry {
  id: string;
  name: string;
  description: string;
  folder: string;
  path: string;
}

const MAX_SKILLS = 1200;
const MAX_SKILL_CONTENT_BYTES = 120 * 1024;
const FRONTMATTER_NAME_RE = /^name:\s*(.+)$/im;
const FRONTMATTER_DESC_RE = /^description:\s*(.+)$/im;

let cachedIndex: SkillEntry[] | null = null;
let cachedAt = 0;
const CACHE_TTL_MS = 5 * 60 * 1000;

export function getSkillsIndex(force = false): SkillEntry[] {
  const now = Date.now();
  if (!force && cachedIndex && now - cachedAt < CACHE_TTL_MS) {
    return cachedIndex;
  }
  const entries: SkillEntry[] = [];
  const seen = new Set<string>();

  if (fs.existsSync(SKILLS_DIR)) {
    const walk = (dir: string, depth: number) => {
      if (entries.length >= MAX_SKILLS || depth > 6) return;
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of dirents) {
        if (entries.length >= MAX_SKILLS) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const lower = entry.name.toLowerCase();
          if (lower === 'node_modules' || lower === '.git' || lower === '__pycache__') continue;
          walk(full, depth + 1);
        } else if (entry.isFile() && entry.name.toLowerCase() === 'skill.md') {
          try {
            const raw = fs.readFileSync(full, 'utf8');
            const nameMatch = FRONTMATTER_NAME_RE.exec(raw);
            const descMatch = FRONTMATTER_DESC_RE.exec(raw);
            const name = (nameMatch?.[1] ?? path.basename(path.dirname(full))).trim();
            const description = (descMatch?.[1] ?? '').trim().replace(/\s+/g, ' ');
            if (seen.has(name.toLowerCase())) continue;
            seen.add(name.toLowerCase());
            entries.push({
              id: name.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
              name,
              description: description.slice(0, 160),
              folder: path.relative(SKILLS_DIR, path.dirname(full)).slice(0, 60),
              path: full,
            });
          } catch {
            // unreadable skill - skip
          }
        }
      }
    };
    walk(SKILLS_DIR, 0);
  }

  // Priority skills first (build/design relevant), then the rest by name.
  const PRIORITY = /diagram|design|website|game|frontend|chart|ui|dashboard|api|skill/i;
  entries.sort((a, b) => {
    const pa = PRIORITY.test(a.name) ? 0 : 1;
    const pb = PRIORITY.test(b.name) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name);
  });

  cachedIndex = entries;
  cachedAt = now;
  return entries;
}

export function readSkillContent(nameOrId: string): SkillEntry & { content: string } | null {
  const needle = nameOrId.trim().toLowerCase();
  if (!needle) return null;
  const index = getSkillsIndex();
  const words = needle.split(/[\s-]+/).filter((w) => w.length > 2);
  const match =
    index.find((s) => s.name.toLowerCase() === needle || s.id === needle) ??
    index.find((s) => s.name.toLowerCase().includes(needle)) ??
    // word-based partial match: "game platformer" / "game-platformer"
    (words.length > 0
      ? index.find((s) => {
          const hay = `${s.name} ${s.description}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        })
      : undefined);
  if (!match) return null;
  try {
    let content = fs.readFileSync(match.path, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_CONTENT_BYTES) {
      content = `${content.slice(0, MAX_SKILL_CONTENT_BYTES)}\n...[truncated]`;
    }
    return { ...match, content };
  } catch {
    return null;
  }
}

// Compact index block for system prompts: the model sees the library and
// calls the skill_read tool for the full skill text when it needs one.
export function buildSkillsPromptSection(maxEntries = 40): string {
  const index = getSkillsIndex();
  if (index.length === 0) return '';
  const shown = index.slice(0, maxEntries);
  const lines = shown.map(
    (s) => `- ${s.name}: ${s.description.slice(0, 110)}`
  );
  return [
    'SKILL LIBRARY (expert how-to guides you can read with the skill_read tool):',
    ...lines,
    index.length > shown.length
      ? `(+${index.length - shown.length} more - call skill_read with a partial name to search)`
      : '',
    'To use a skill: call skill_read with {"name": "<skill name>"} FIRST, study it, then do the work following its rules.',
  ]
    .filter(Boolean)
    .join('\n');
}
