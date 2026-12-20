import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OllamaModelInfo, RuntimeMode } from '../lib/types';

interface OllamaManifestLayer {
  mediaType?: string;
  digest?: string;
  size?: number;
  from?: string;
}

interface OllamaManifestListEntry {
  mediaType?: string;
  digest?: string;
  runner?: string;
  format?: string;
}

interface OllamaManifestFile {
  layers?: OllamaManifestLayer[];
  manifests?: OllamaManifestListEntry[];
}

const SHA256_DIGEST_REGEX = /^sha256:[a-f0-9]{64}$/i;
const MODEL_LAYER_MEDIA_TYPE = 'application/vnd.ollama.image.model';

function getCandidateOllamaDirs(): string[] {
  const candidates: string[] = [];

  if (process.env.OLLAMA_MODELS && process.env.OLLAMA_MODELS.trim()) {
    candidates.push(path.resolve(process.env.OLLAMA_MODELS.trim()));
  }

  candidates.push(path.resolve(os.homedir(), '.ollama', 'models'));

  if (process.platform === 'linux') {
    candidates.push('/usr/share/ollama/.ollama/models');
  }

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      unique.push(resolved);
    }
  }
  return unique;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, out);
    } else if (entry.isFile()) {
      out.push(fullPath);
    }
  }
  return out;
}

function deriveLegacyNameAndTag(
  registryRoot: string,
  manifestPath: string
): { name: string; tag: string } | null {
  const rel = path.relative(registryRoot, manifestPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;

  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.length < 2) return null;

  const tag = parts[parts.length - 1];
  let nameParts = parts.slice(0, -1);
  if (nameParts[0] === 'library' && nameParts.length >= 2) {
    nameParts = nameParts.slice(1);
  }
  const name = nameParts.join('/');
  if (!name || !tag) return null;

  return { name, tag };
}

function deriveV2NameAndTag(
  v2Root: string,
  manifestPath: string
): { name: string; tag: string } | null {
  const rel = path.relative(v2Root, manifestPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;

  const parts = rel.split(path.sep).filter(Boolean);
  // Expected layout: <registry-host>(/<library>)/<name...>/<tag>
  if (parts.length < 3) return null;

  const tag = parts[parts.length - 1];
  let nameParts = parts.slice(0, -1);
  nameParts = nameParts.slice(1); // drop the registry host (e.g. ollama.com)
  if (nameParts[0] === 'library' && nameParts.length >= 2) {
    nameParts = nameParts.slice(1);
  }
  const name = nameParts.join('/');
  if (!name || !tag) return null;

  return { name, tag };
}

function parseJsonFile(filePath: string): OllamaManifestFile | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as OllamaManifestFile;
  } catch {
    return null;
  }
}

function extractModelLayer(manifest: OllamaManifestFile | null): OllamaManifestLayer | null {
  if (!manifest || !Array.isArray(manifest.layers)) return null;
  const layer = manifest.layers.find(
    (l) => l && l.mediaType === MODEL_LAYER_MEDIA_TYPE && typeof l.digest === 'string'
  );
  return layer ?? null;
}

function readManifestBlob(
  blobsRoot: string,
  digest: string
): OllamaManifestFile | null {
  if (!SHA256_DIGEST_REGEX.test(digest)) return null;
  const blobPath = path.resolve(blobsRoot, digest.replace(':', '-'));
  if (!blobPath.startsWith(blobsRoot + path.sep)) return null;
  if (!fs.existsSync(blobPath)) return null;
  return parseJsonFile(blobPath);
}

function resolveV2ModelLayer(
  blobsRoot: string,
  manifest: OllamaManifestFile | null
): OllamaManifestLayer | null {
  // Direct manifest: layers are inline.
  const direct = extractModelLayer(manifest);
  if (direct) return direct;

  // Manifest list: follow the llamacpp/gguf runner digest to the real
  // manifest, which Ollama stores as a blob in the same store.
  if (manifest && Array.isArray(manifest.manifests)) {
    const entries = manifest.manifests.filter(
      (e) => e && typeof e.digest === 'string' && SHA256_DIGEST_REGEX.test(e.digest)
    );
    const preferred =
      entries.find((e) => e.runner === 'llamacpp' || e.format === 'gguf') ?? entries[0];
    if (!preferred || !preferred.digest) return null;
    const inner = readManifestBlob(blobsRoot, preferred.digest);
    return extractModelLayer(inner);
  }
  return null;
}

function appendDiscoveredModel(
  rootDir: string,
  blobsRoot: string,
  modelDigest: string,
  identity: { name: string; tag: string },
  found: OllamaModelInfo[],
  seenIds: Set<string>
): void {
  if (!SHA256_DIGEST_REGEX.test(modelDigest)) return;
  const blobPath = path.resolve(blobsRoot, modelDigest.replace(':', '-'));
  if (!blobPath.startsWith(blobsRoot + path.sep)) return;
  if (!fs.existsSync(blobPath)) return;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(blobPath);
    if (!stat.isFile()) return;
  } catch {
    return;
  }

  const id = `ollama/${identity.name}:${identity.tag}`;
  if (seenIds.has(id)) return;
  seenIds.add(id);

  found.push({
    id,
    name: identity.name,
    tag: identity.tag,
    digest: modelDigest,
    blobPath,
    sizeBytes: stat.size,
    sourceDir: rootDir,
    status: 'downloaded',
    port: null,
    pid: null,
    error: null,
  });
}

let discoveredModels: OllamaModelInfo[] = [];

export function scanOllamaModels(runtimeMode: RuntimeMode): OllamaModelInfo[] {
  if (runtimeMode !== 'local') {
    discoveredModels = [];
    return discoveredModels;
  }

  const found: OllamaModelInfo[] = [];
  const seenIds = new Set<string>();

  for (const rootDir of getCandidateOllamaDirs()) {
    const blobsRoot = path.resolve(rootDir, 'blobs');
    if (!fs.existsSync(blobsRoot)) continue;

    // New-style Ollama manifest store (Ollama >= 0.12): manifests-v2.
    // Scanned first so the running daemon's view wins over the legacy store.
    const v2Root = path.resolve(rootDir, 'manifests-v2');
    if (fs.existsSync(v2Root)) {
      for (const manifestFile of walkFiles(v2Root)) {
        try {
          const manifest = parseJsonFile(manifestFile);
          const layer = resolveV2ModelLayer(blobsRoot, manifest);
          if (!layer || typeof layer.digest !== 'string') continue;
          const identity = deriveV2NameAndTag(v2Root, manifestFile);
          if (!identity) continue;
          appendDiscoveredModel(rootDir, blobsRoot, layer.digest, identity, found, seenIds);
        } catch {
          // Ignore malformed or non-JSON manifest entries safely
        }
      }
    }

    // Legacy Ollama manifest store: manifests/registry.ollama.ai.
    const legacyRoot = path.resolve(rootDir, 'manifests', 'registry.ollama.ai');
    if (fs.existsSync(legacyRoot)) {
      for (const manifestFile of walkFiles(legacyRoot)) {
        try {
          const manifest = parseJsonFile(manifestFile);
          const layer = extractModelLayer(manifest);
          if (!layer || typeof layer.digest !== 'string') continue;
          const identity = deriveLegacyNameAndTag(legacyRoot, manifestFile);
          if (!identity) continue;
          appendDiscoveredModel(rootDir, blobsRoot, layer.digest, identity, found, seenIds);
        } catch {
          // Ignore malformed or non-JSON manifest entries safely
        }
      }
    }
  }

  found.sort((a, b) => a.id.localeCompare(b.id));
  discoveredModels = found;
  return discoveredModels;
}

export function getDiscoveredOllamaModels(): OllamaModelInfo[] {
  return discoveredModels;
}
