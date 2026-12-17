import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OllamaModelInfo, RuntimeMode } from '../lib/types';

interface OllamaManifestLayer {
  mediaType?: string;
  digest?: string;
  size?: number;
}

interface OllamaManifestFile {
  layers?: OllamaManifestLayer[];
}

const SHA256_DIGEST_REGEX = /^sha256:[a-f0-9]{64}$/i;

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

function deriveModelNameAndTag(registryRoot: string, manifestPath: string): { name: string; tag: string } | null {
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

let discoveredModels: OllamaModelInfo[] = [];

export function scanOllamaModels(runtimeMode: RuntimeMode): OllamaModelInfo[] {
  if (runtimeMode !== 'local') {
    discoveredModels = [];
    return discoveredModels;
  }

  const found: OllamaModelInfo[] = [];
  const seenIds = new Set<string>();

  for (const rootDir of getCandidateOllamaDirs()) {
    const registryRoot = path.resolve(rootDir, 'manifests', 'registry.ollama.ai');
    const blobsRoot = path.resolve(rootDir, 'blobs');

    if (!fs.existsSync(registryRoot) || !fs.existsSync(blobsRoot)) {
      continue;
    }

    const manifestFiles = walkFiles(registryRoot);
    for (const manifestFile of manifestFiles) {
      try {
        const parsedRaw = fs.readFileSync(manifestFile, 'utf8');
        const manifest = JSON.parse(parsedRaw) as OllamaManifestFile;
        if (!Array.isArray(manifest.layers)) continue;

        const modelLayer = manifest.layers.find(
          (layer) => layer && layer.mediaType === 'application/vnd.ollama.image.model'
        );
        if (!modelLayer || typeof modelLayer.digest !== 'string') continue;
        if (!SHA256_DIGEST_REGEX.test(modelLayer.digest)) continue;

        const blobName = modelLayer.digest.replace(':', '-');
        const blobPath = path.resolve(blobsRoot, blobName);
        if (!blobPath.startsWith(blobsRoot + path.sep)) continue;

        if (!fs.existsSync(blobPath)) continue;
        const stat = fs.statSync(blobPath);
        if (!stat.isFile()) continue;

        const identity = deriveModelNameAndTag(registryRoot, manifestFile);
        if (!identity) continue;

        const id = `ollama/${identity.name}:${identity.tag}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);

        found.push({
          id,
          name: identity.name,
          tag: identity.tag,
          digest: modelLayer.digest,
          blobPath,
          sizeBytes: stat.size,
          sourceDir: rootDir,
          status: 'downloaded',
          port: null,
          pid: null,
          error: null,
        });
      } catch {
        // Ignore malformed or non-JSON manifest entries safely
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
