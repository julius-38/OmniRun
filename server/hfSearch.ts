import type { HfModelFile, HfRepoSummary } from '../lib/types';

const REPO_REGEX = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const QUANT_REGEX = /(IQ[1-4]_(?:XS|XXS|S|M|NL)|Q[2-8]_(?:K_(?:S|M|L|XL)|[01]|K)|F16|BF16|F32)/i;

interface RawHfModelEntry {
  id?: string;
  author?: string;
  downloads?: number;
  likes?: number;
  lastModified?: string;
  tags?: string[];
}

interface RawHfTreeEntry {
  type?: string;
  path?: string;
  size?: number;
  lfs?: { size?: number };
}

export async function searchHuggingFaceGgufRepos(query: string): Promise<HfRepoSummary[]> {
  const trimmed = query.trim();
  const url = new URL('https://huggingface.co/api/models');
  url.searchParams.set('filter', 'gguf');
  url.searchParams.set('sort', 'downloads');
  url.searchParams.set('direction', '-1');
  url.searchParams.set('limit', '15');
  if (trimmed) {
    url.searchParams.set('search', trimmed);
  }

  const res = await fetch(url.toString(), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Hugging Face search failed (${res.status} ${res.statusText}).`);
  }

  const data = (await res.json()) as RawHfModelEntry[];
  if (!Array.isArray(data)) return [];

  return data
    .filter((item) => typeof item.id === 'string' && REPO_REGEX.test(item.id))
    .map((item) => {
      const id = item.id!;
      const author = item.author || id.split('/')[0] || '';
      return {
        id,
        author,
        downloads: typeof item.downloads === 'number' ? item.downloads : 0,
        likes: typeof item.likes === 'number' ? item.likes : 0,
        lastModified: typeof item.lastModified === 'string' ? item.lastModified : '',
        tags: Array.isArray(item.tags) ? item.tags.slice(0, 6) : [],
      };
    });
}

export async function listHuggingFaceRepoGgufFiles(repo: string): Promise<HfModelFile[]> {
  const cleanRepo = repo.trim();
  if (!REPO_REGEX.test(cleanRepo)) {
    throw new Error(`Invalid Hugging Face repository "${cleanRepo}".`);
  }

  const [owner, name] = cleanRepo.split('/');
  const url = new URL(
    `https://huggingface.co/api/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/tree/main`
  );
  url.searchParams.set('recursive', 'false');

  const res = await fetch(url.toString(), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    throw new Error(`Failed to fetch files for "${cleanRepo}" (${res.status}).`);
  }

  const tree = (await res.json()) as RawHfTreeEntry[];
  if (!Array.isArray(tree)) return [];

  const files: HfModelFile[] = [];
  for (const entry of tree) {
    if (entry.type !== 'file' || typeof entry.path !== 'string') continue;
    const filename = entry.path;
    if (!filename.toLowerCase().endsWith('.gguf') || filename.includes('/')) continue;

    const sizeBytes =
      typeof entry.lfs?.size === 'number'
        ? entry.lfs.size
        : typeof entry.size === 'number'
          ? entry.size
          : 0;
    const isMmproj = filename.toLowerCase().includes('mmproj');
    const quantMatch = QUANT_REGEX.exec(filename);

    files.push({
      filename,
      sizeBytes,
      isMmproj,
      quantLabel: quantMatch ? quantMatch[1].toUpperCase() : null,
    });
  }

  files.sort((a, b) => {
    if (a.isMmproj !== b.isMmproj) return a.isMmproj ? 1 : -1;
    return a.filename.localeCompare(b.filename);
  });

  return files;
}
