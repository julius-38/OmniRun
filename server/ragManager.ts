import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import type {
  RagChunkingMode,
  RagCitation,
  RagCollectionDetailPayload,
  RagCollectionSummary,
  RagDocumentInfo,
  RagEmbeddingBackend,
  RagFolderIndexResult,
  RagQueryResponse,
  RagRetrievalMode,
  RagSearchHit,
} from '../lib/types';
import { llamaManager } from './llamaManager';
import {
  chunkDocumentText,
  detectLanguageFromPath,
  scanCodebaseFolder,
} from './ragChunker';
import { type AuthenticatedContext, securityManager } from './securityManager';

export const DEFAULT_RAG_ROOT_DIR = path.join(os.homedir(), '.omnirun', 'rag');
const COLLECTION_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const HASHED_VECTOR_DIMS = 256;

interface StoredChunk {
  id: string;
  documentId: string;
  relativePath: string;
  language: string;
  symbolName: string | null;
  startLine: number;
  endLine: number;
  text: string;
  tokenEstimate: number;
}

interface CollectionManifest {
  id: string;
  name: string;
  description: string;
  ownerId: string;
  ownerUsername: string;
  shared: boolean;
  chunkingMode: RagChunkingMode;
  linkedFolderPath: string | null;
  lastSyncedAt: string | null;
  embeddingBackend: RagEmbeddingBackend;
  embeddingDims: number;
  createdAt: string;
  updatedAt: string;
  documents: RagDocumentInfo[];
}

interface LoadedCollection {
  manifest: CollectionManifest;
  chunks: StoredChunk[];
  vectors: Float32Array;
}

export interface UpsertRagDocumentInput {
  relativePath: string;
  content: string;
  language?: string;
  sourceType?: 'folder' | 'upload' | 'note';
}

export interface ParsedRagVirtualModel {
  collectionId: string;
  targetModel: string;
}

export function validateCollectionId(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!COLLECTION_ID_REGEX.test(clean)) {
    throw new Error(
      'Collection ID must be 1–48 lowercase letters, digits, dots, underscores, or hyphens (starting with a letter or digit).'
    );
  }
  return clean;
}

export function slugifyCollectionName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (base && COLLECTION_ID_REGEX.test(base)) return base;
  return `kb-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Parses virtual model names for IDEs / coding agents:
 * - "rag:my-repo@local-coder" -> { collectionId: "my-repo", targetModel: "local-coder" }
 * - "rag:my-repo@auto" -> { collectionId: "my-repo", targetModel: "auto" }
 * - "rag:my-repo" -> { collectionId: "my-repo", targetModel: "auto" }
 */
export function parseRagVirtualModel(modelStr: string): ParsedRagVirtualModel | null {
  const trimmed = modelStr.trim();
  const match = /^rag:([a-z0-9][a-z0-9._-]{0,47})(?:@(.+))?$/i.exec(trimmed);
  if (!match) return null;
  const collectionId = match[1].toLowerCase();
  const targetModel = match[2]?.trim() || 'auto';
  return { collectionId, targetModel };
}

/**
 * Code-aware tokenizer that splits camelCase, PascalCase, snake_case, kebab-case,
 * and path separators while preserving full lowercase identifiers for exact symbol hits.
 */
export function tokenizeForCodeSearch(text: string): string[] {
  const tokens: string[] = [];
  const rawIdentifiers = text.match(/[A-Za-z0-9_]+/g);
  if (!rawIdentifiers) return tokens;

  for (const raw of rawIdentifiers) {
    const lowerFull = raw.toLowerCase();
    if (lowerFull.length >= 2) {
      tokens.push(lowerFull);
    }

    // Split camelCase and snake_case into sub-tokens
    const splitParts = raw
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/[_\s]+/);

    if (splitParts.length > 1) {
      for (const part of splitParts) {
        const lp = part.toLowerCase();
        if (lp.length >= 2 && lp !== lowerFull) {
          tokens.push(lp);
        }
      }
    }
  }
  return tokens;
}

function fnv1a32(str: string, seed = 2166136261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function normalizeVector(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i] * vec[i];
  }
  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < vec.length; i++) {
      vec[i] *= invNorm;
    }
  }
  return vec;
}

/**
 * Deterministic 256-dim signed random projection over code-aware tokens, bigrams,
 * and character trigrams. Provides zero-dependency offline dense similarity when
 * neither a local embedding llama-server nor GEMINI_API_KEY is available.
 */
export function computeHashedProjectionVector(
  text: string,
  dims = HASHED_VECTOR_DIMS
): Float32Array {
  const vec = new Float32Array(dims);
  const tokens = tokenizeForCodeSearch(text);

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const h1 = fnv1a32(tok, 2166136261);
    const h2 = fnv1a32(tok, 374761393);
    const idx = h1 % dims;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vec[idx] += sign * 2.0;

    // Add token bigrams for phrase/call-site structure
    if (i + 1 < tokens.length) {
      const bigram = `${tok}_${tokens[i + 1]}`;
      const bh1 = fnv1a32(bigram, 1469598103);
      const bh2 = fnv1a32(bigram, 668265263);
      vec[bh1 % dims] += ((bh2 & 1) === 0 ? 1 : -1) * 1.25;
    }

    // Add character trigrams for fuzzy identifier / typo resilience
    if (tok.length >= 4) {
      const limit = Math.min(tok.length - 2, 16);
      for (let j = 0; j < limit; j++) {
        const tri = tok.slice(j, j + 3);
        const th1 = fnv1a32(tri, 2654435761);
        const th2 = fnv1a32(tri, 2246822519);
        vec[th1 % dims] += ((th2 & 1) === 0 ? 1 : -1) * 0.35;
      }
    }
  }

  return normalizeVector(vec);
}

/**
 * Standard Okapi BM25 scorer over pre-tokenized chunks.
 */
export function computeBm25Scores(
  queryTokens: string[],
  docsTokens: string[][],
  k1 = 1.5,
  b = 0.75
): number[] {
  const N = docsTokens.length;
  if (N === 0 || queryTokens.length === 0) {
    return new Array<number>(N).fill(0);
  }

  const uniqueQueryTerms = Array.from(new Set(queryTokens));
  let totalLen = 0;
  const docTermFreqs: Array<Map<string, number>> = new Array(N);
  const docFreq = new Map<string, number>();

  for (let i = 0; i < N; i++) {
    const tokens = docsTokens[i];
    totalLen += tokens.length;
    const tfMap = new Map<string, number>();
    for (const tok of tokens) {
      tfMap.set(tok, (tfMap.get(tok) ?? 0) + 1);
    }
    docTermFreqs[i] = tfMap;
    for (const term of uniqueQueryTerms) {
      if (tfMap.has(term)) {
        docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
      }
    }
  }

  const avgdl = totalLen / N || 1;
  const scores = new Array<number>(N).fill(0);

  for (let i = 0; i < N; i++) {
    const tfMap = docTermFreqs[i];
    const dl = docsTokens[i].length;
    let score = 0;
    for (const term of uniqueQueryTerms) {
      const tf = tfMap.get(term) ?? 0;
      if (tf === 0) continue;
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const num = tf * (k1 + 1);
      const den = tf + k1 * (1 - b + (b * dl) / avgdl);
      score += idf * (num / den);
    }
    scores[i] = score;
  }

  return scores;
}

export function cosineSimilarityAt(
  vectors: Float32Array,
  chunkIndex: number,
  dims: number,
  queryVec: Float32Array
): number {
  const offset = chunkIndex * dims;
  if (offset + dims > vectors.length || queryVec.length !== dims) return 0;
  let dot = 0;
  for (let i = 0; i < dims; i++) {
    dot += vectors[offset + i] * queryVec[i];
  }
  return dot;
}

/**
 * Reciprocal Rank Fusion (Cormack et al., 2009): combines BM25 and Dense rankings
 * robustly without sensitive score calibration.
 */
export function fuseReciprocalRank(
  bm25RankedIndices: number[],
  vectorRankedIndices: number[],
  k = 60
): Map<number, number> {
  const fused = new Map<number, number>();
  for (let rank = 0; rank < bm25RankedIndices.length; rank++) {
    const idx = bm25RankedIndices[rank];
    fused.set(idx, (fused.get(idx) ?? 0) + 1 / (k + rank + 1));
  }
  for (let rank = 0; rank < vectorRankedIndices.length; rank++) {
    const idx = vectorRankedIndices[rank];
    fused.set(idx, (fused.get(idx) ?? 0) + 1 / (k + rank + 1));
  }
  return fused;
}

/**
 * Builds a clean, token-budgeted grounded context system block with numbered citations.
 */
export function buildRagGroundedPrompt(
  collectionName: string,
  hits: RagSearchHit[],
  maxContextTokens = 2800
): string {
  if (hits.length === 0) return '';

  const lines: string[] = [
    `You have retrieved relevant excerpts from the local OmniRun knowledge base "${collectionName}".`,
    'Ground your response in these verified sources whenever they answer the question, and cite them inline using bracketed numbers like [1], [2]. Do not fabricate file paths or line numbers.',
    '',
    '### Retrieved Knowledge Context',
  ];

  let usedTokens = 80;
  let includedCount = 0;

  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i];
    const header = `[${i + 1}] ${hit.relativePath}:L${hit.startLine}-L${hit.endLine}${
      hit.symbolName ? ` (${hit.symbolName})` : ''
    }`;
    const block = `${header}\n\`\`\`${hit.language}\n${hit.text}\n\`\`\``;
    const blockTokens = Math.ceil(block.length / 4);
    if (includedCount > 0 && usedTokens + blockTokens > maxContextTokens) {
      break;
    }
    lines.push(block);
    lines.push('');
    usedTokens += blockTokens;
    includedCount += 1;
  }

  return lines.join('\n').trim();
}

function writeFileAtomic(filePath: string, data: string | Buffer | Uint8Array): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function sanitizeRelativeDocPath(raw: string): string {
  const normalized = raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\.\.+/g, '');
  if (!normalized) return `note-${crypto.randomUUID().slice(0, 8)}.md`;
  return normalized.slice(0, 240);
}

export interface RagManagerOptions {
  rootDir?: string;
  disableExternalEmbeddings?: boolean;
}

export class RagManager {
  private readonly rootDir: string;
  private readonly disableExternalEmbeddings: boolean;
  private readonly cache = new Map<string, LoadedCollection>();
  private geminiClient: GoogleGenAI | null = null;
  private geminiKey = '';

  constructor(options: RagManagerOptions = {}) {
    this.rootDir = path.resolve(options.rootDir ?? DEFAULT_RAG_ROOT_DIR);
    this.disableExternalEmbeddings = Boolean(options.disableExternalEmbeddings);
  }

  private ensureRootDir(): void {
    if (!fs.existsSync(this.rootDir)) {
      fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    }
  }

  private resolveCollectionDir(id: string): string {
    const cleanId = validateCollectionId(id);
    this.ensureRootDir();
    const resolved = path.resolve(this.rootDir, cleanId);
    if (!resolved.startsWith(this.rootDir + path.sep)) {
      throw new Error('Invalid collection storage path.');
    }
    return resolved;
  }

  private canRead(manifest: CollectionManifest, actor: AuthenticatedContext | null): boolean {
    if (!actor || actor.user.role === 'admin') return true;
    return manifest.shared || manifest.ownerId === actor.user.id;
  }

  private canWrite(manifest: CollectionManifest, actor: AuthenticatedContext | null): boolean {
    if (!actor || actor.user.role === 'admin') return true;
    return manifest.ownerId === actor.user.id;
  }

  private toSummary(loaded: LoadedCollection): RagCollectionSummary {
    const { manifest, chunks } = loaded;
    const totalBytes = manifest.documents.reduce((sum, d) => sum + d.sizeBytes, 0);
    return {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      ownerId: manifest.ownerId,
      ownerUsername: manifest.ownerUsername,
      shared: manifest.shared,
      chunkingMode: manifest.chunkingMode,
      linkedFolderPath: manifest.linkedFolderPath,
      lastSyncedAt: manifest.lastSyncedAt,
      embeddingBackend: manifest.embeddingBackend,
      embeddingDims: manifest.embeddingDims,
      documentCount: manifest.documents.length,
      chunkCount: chunks.length,
      totalBytes,
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt,
    };
  }

  private loadCollectionRaw(id: string): LoadedCollection | null {
    const cleanId = validateCollectionId(id);
    const cached = this.cache.get(cleanId);
    if (cached) return cached;

    const dir = this.resolveCollectionDir(cleanId);
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return null;

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as CollectionManifest;
    const chunksPath = path.join(dir, 'chunks.json');
    const chunks: StoredChunk[] = fs.existsSync(chunksPath)
      ? (JSON.parse(fs.readFileSync(chunksPath, 'utf8')) as StoredChunk[])
      : [];

    const vectorsPath = path.join(dir, 'vectors.f32');
    let vectors = new Float32Array(0);
    if (fs.existsSync(vectorsPath)) {
      const buf = fs.readFileSync(vectorsPath);
      const aligned = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      vectors = new Float32Array(aligned);
    }

    const loaded: LoadedCollection = { manifest, chunks, vectors };
    this.cache.set(cleanId, loaded);
    return loaded;
  }

  private persistCollection(loaded: LoadedCollection): void {
    const dir = this.resolveCollectionDir(loaded.manifest.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    writeFileAtomic(path.join(dir, 'manifest.json'), JSON.stringify(loaded.manifest, null, 2));
    writeFileAtomic(path.join(dir, 'chunks.json'), JSON.stringify(loaded.chunks));
    const vecBytes = new Uint8Array(
      loaded.vectors.buffer,
      loaded.vectors.byteOffset,
      loaded.vectors.byteLength
    );
    writeFileAtomic(path.join(dir, 'vectors.f32'), vecBytes);
    this.cache.set(loaded.manifest.id, loaded);
  }

  private getGeminiEmbedClient(): GoogleGenAI | null {
    if (this.disableExternalEmbeddings) return null;
    const key = securityManager.resolveServerSecret('GEMINI_API_KEY');
    if (!key) return null;
    if (!this.geminiClient || this.geminiKey !== key) {
      this.geminiClient = new GoogleGenAI({
        apiKey: key,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      this.geminiKey = key;
    }
    return this.geminiClient;
  }

  private findRunningLocalEmbeddingPort(): { port: number; modelId: string } | null {
    if (this.disableExternalEmbeddings) return null;
    if (llamaManager.runtimeMode !== 'local') return null;
    const candidates = [
      ...llamaManager.getConfiguredModelsState(),
      ...llamaManager.getOllamaModelsState(),
    ];
    const embedProc = candidates.find(
      (m) =>
        m.status === 'loaded' &&
        typeof m.port === 'number' &&
        /embed|nomic|bge|mxbai|e5|gte|minilm/i.test(m.id)
    );
    return embedProc && typeof embedProc.port === 'number'
      ? { port: embedProc.port, modelId: embedProc.id }
      : null;
  }

  /**
   * Embeds a batch of strings using the best available backend:
   * 1. Running local llama-server embedding model (/v1/embeddings)
   * 2. Gemini gemini-embedding-001 via @google/genai (if GEMINI_API_KEY is set)
   * 3. Deterministic 256-dim hashed projection fallback (100% offline & zero-dependency)
   */
  async embedTexts(
    texts: string[],
    preferredBackend?: RagEmbeddingBackend
  ): Promise<{
    backend: RagEmbeddingBackend;
    dims: number;
    vectors: Float32Array[];
  }> {
    if (texts.length === 0) {
      return {
        backend: preferredBackend ?? 'hashed-projection',
        dims: HASHED_VECTOR_DIMS,
        vectors: [],
      };
    }

    // 1. Local running llama-server embedding model
    if (!preferredBackend || preferredBackend === 'llama-local') {
      const localProc = this.findRunningLocalEmbeddingPort();
      if (localProc) {
        try {
          const allVectors: Float32Array[] = [];
          const batchSize = 32;
          let dims = 0;
          for (let i = 0; i < texts.length; i += batchSize) {
            const batch = texts.slice(i, i + batchSize);
            const res = await fetch(`http://127.0.0.1:${localProc.port}/v1/embeddings`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: localProc.modelId, input: batch }),
              signal: AbortSignal.timeout(15_000),
            });
            if (!res.ok) throw new Error(`Local embeddings HTTP ${res.status}`);
            const json = (await res.json()) as {
              data?: Array<{ embedding?: number[] }>;
            };
            const items = json.data ?? [];
            if (items.length !== batch.length) {
              throw new Error('Embedding count mismatch from llama-server.');
            }
            for (const item of items) {
              const raw = item.embedding ?? [];
              if (!dims) dims = raw.length;
              allVectors.push(normalizeVector(Float32Array.from(raw)));
            }
          }
          if (dims > 0 && allVectors.length === texts.length) {
            return { backend: 'llama-local', dims, vectors: allVectors };
          }
        } catch {
          // Fall through cleanly to next backend
        }
      }
    }

    // 2. Gemini cloud embeddings if configured
    if (!preferredBackend || preferredBackend === 'gemini-embedding') {
      const ai = this.getGeminiEmbedClient();
      if (ai) {
        try {
          const allVectors: Float32Array[] = [];
          const batchSize = 32;
          let dims = 0;
          for (let i = 0; i < texts.length; i += batchSize) {
            const batch = texts.slice(i, i + batchSize).map((t) => t.slice(0, 6000));
            const embedRes = await ai.models.embedContent({
              model: 'gemini-embedding-001',
              contents: batch,
            });
            const embeddings = embedRes.embeddings ?? [];
            if (embeddings.length !== batch.length) {
              throw new Error('Embedding count mismatch from Gemini API.');
            }
            for (const emb of embeddings) {
              const values = emb.values ?? [];
              if (!dims) dims = values.length;
              allVectors.push(normalizeVector(Float32Array.from(values)));
            }
          }
          if (dims > 0 && allVectors.length === texts.length) {
            return { backend: 'gemini-embedding', dims, vectors: allVectors };
          }
        } catch {
          // Fall through cleanly to offline hashed projection
        }
      }
    }

    // 3. Deterministic offline hashed projection (always succeeds)
    const vectors = texts.map((t) => computeHashedProjectionVector(t, HASHED_VECTOR_DIMS));
    return {
      backend: 'hashed-projection',
      dims: HASHED_VECTOR_DIMS,
      vectors,
    };
  }

  private packVectors(vectors: Float32Array[], dims: number): Float32Array {
    const flat = new Float32Array(vectors.length * dims);
    for (let i = 0; i < vectors.length; i++) {
      flat.set(vectors[i], i * dims);
    }
    return flat;
  }

  private extractVectorSlice(vectors: Float32Array, index: number, dims: number): Float32Array {
    return vectors.slice(index * dims, (index + 1) * dims);
  }

  listCollections(actor: AuthenticatedContext | null): RagCollectionSummary[] {
    this.ensureRootDir();
    const entries = fs.readdirSync(this.rootDir, { withFileTypes: true });
    const list: RagCollectionSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!COLLECTION_ID_REGEX.test(entry.name)) continue;
      try {
        const loaded = this.loadCollectionRaw(entry.name);
        if (loaded && this.canRead(loaded.manifest, actor)) {
          list.push(this.toSummary(loaded));
        }
      } catch {
        // skip corrupted directory entry
      }
    }
    return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getCollectionDetail(
    id: string,
    actor: AuthenticatedContext | null
  ): RagCollectionDetailPayload {
    const loaded = this.loadCollectionRaw(id);
    if (!loaded) {
      throw new Error(`Knowledge collection "${id}" not found.`);
    }
    if (!this.canRead(loaded.manifest, actor)) {
      throw new Error(`Access denied to knowledge collection "${id}".`);
    }
    return {
      collection: this.toSummary(loaded),
      documents: [...loaded.manifest.documents].sort((a, b) =>
        a.relativePath.localeCompare(b.relativePath)
      ),
    };
  }

  createCollection(
    input: {
      id?: string;
      name: string;
      description?: string;
      shared?: boolean;
      chunkingMode?: RagChunkingMode;
    },
    actor: AuthenticatedContext | null
  ): RagCollectionSummary {
    const name = input.name.trim();
    if (!name) {
      throw new Error('Collection name is required.');
    }
    const id = input.id?.trim()
      ? validateCollectionId(input.id)
      : slugifyCollectionName(name);

    if (this.loadCollectionRaw(id)) {
      throw new Error(`A collection with ID "${id}" already exists.`);
    }

    const now = new Date().toISOString();
    const manifest: CollectionManifest = {
      id,
      name: name.slice(0, 80),
      description: (input.description ?? '').trim().slice(0, 280),
      ownerId: actor?.user.id ?? 'local-admin',
      ownerUsername: actor?.user.username ?? 'admin',
      shared: Boolean(input.shared),
      chunkingMode: input.chunkingMode ?? 'auto',
      linkedFolderPath: null,
      lastSyncedAt: null,
      embeddingBackend: 'hashed-projection',
      embeddingDims: HASHED_VECTOR_DIMS,
      createdAt: now,
      updatedAt: now,
      documents: [],
    };

    const loaded: LoadedCollection = {
      manifest,
      chunks: [],
      vectors: new Float32Array(0),
    };
    this.persistCollection(loaded);
    return this.toSummary(loaded);
  }

  deleteCollection(id: string, actor: AuthenticatedContext | null): void {
    const loaded = this.loadCollectionRaw(id);
    if (!loaded) {
      throw new Error(`Knowledge collection "${id}" not found.`);
    }
    if (!this.canWrite(loaded.manifest, actor)) {
      throw new Error(`You do not have permission to delete collection "${id}".`);
    }
    const dir = this.resolveCollectionDir(loaded.manifest.id);
    fs.rmSync(dir, { recursive: true, force: true });
    this.cache.delete(loaded.manifest.id);
  }

  async upsertDocuments(
    collectionId: string,
    docs: UpsertRagDocumentInput[],
    actor: AuthenticatedContext | null,
    chunkingModeOverride?: RagChunkingMode
  ): Promise<{
    added: number;
    updated: number;
    unchanged: number;
    totalDocuments: number;
    totalChunks: number;
    embeddingBackend: RagEmbeddingBackend;
  }> {
    const loaded = this.loadCollectionRaw(collectionId);
    if (!loaded) {
      throw new Error(`Knowledge collection "${collectionId}" not found.`);
    }
    if (!this.canWrite(loaded.manifest, actor)) {
      throw new Error(`You do not have permission to modify collection "${collectionId}".`);
    }
    if (docs.length === 0) {
      return {
        added: 0,
        updated: 0,
        unchanged: 0,
        totalDocuments: loaded.manifest.documents.length,
        totalChunks: loaded.chunks.length,
        embeddingBackend: loaded.manifest.embeddingBackend,
      };
    }

    const chunkingMode = chunkingModeOverride ?? loaded.manifest.chunkingMode;
    const now = new Date().toISOString();

    const existingDocsByPath = new Map<string, RagDocumentInfo>();
    for (const d of loaded.manifest.documents) {
      existingDocsByPath.set(d.relativePath, d);
    }

    const replacedDocIds = new Set<string>();
    const newDocs: RagDocumentInfo[] = [];
    const newChunks: StoredChunk[] = [];
    let added = 0;
    let updated = 0;
    let unchanged = 0;

    for (const rawDoc of docs) {
      const relPath = sanitizeRelativeDocPath(rawDoc.relativePath);
      const content = rawDoc.content ?? '';
      if (!content.trim()) continue;

      const hash = sha256Hex(content);
      const prev = existingDocsByPath.get(relPath);
      if (prev && prev.contentHash === hash) {
        unchanged += 1;
        continue;
      }

      if (prev) {
        replacedDocIds.add(prev.id);
        updated += 1;
      } else {
        added += 1;
      }

      const language = rawDoc.language || detectLanguageFromPath(relPath);
      const docId = prev?.id ?? `doc-${crypto.randomUUID().slice(0, 10)}`;
      const candidates = chunkDocumentText({
        content,
        language,
        mode: chunkingMode,
      });

      const docChunks: StoredChunk[] = candidates.map((c, idx) => ({
        id: `${docId}-c${idx}`,
        documentId: docId,
        relativePath: relPath,
        language,
        symbolName: c.symbolName,
        startLine: c.startLine,
        endLine: c.endLine,
        text: c.text,
        tokenEstimate: c.tokenEstimate,
      }));

      newChunks.push(...docChunks);
      newDocs.push({
        id: docId,
        relativePath: relPath,
        language,
        sourceType: rawDoc.sourceType ?? 'upload',
        sizeBytes: Buffer.byteLength(content, 'utf8'),
        contentHash: hash,
        chunkCount: docChunks.length,
        updatedAt: now,
      });
    }

    if (newChunks.length === 0) {
      return {
        added,
        updated,
        unchanged,
        totalDocuments: loaded.manifest.documents.length,
        totalChunks: loaded.chunks.length,
        embeddingBackend: loaded.manifest.embeddingBackend,
      };
    }

    // Keep surviving chunks & vectors from unmodified documents
    const survivingChunks: StoredChunk[] = [];
    const survivingVectors: Float32Array[] = [];
    const oldDims = loaded.manifest.embeddingDims;
    const oldBackend = loaded.manifest.embeddingBackend;

    for (let i = 0; i < loaded.chunks.length; i++) {
      const ch = loaded.chunks[i];
      if (!replacedDocIds.has(ch.documentId)) {
        survivingChunks.push(ch);
        if (oldDims > 0 && (i + 1) * oldDims <= loaded.vectors.length) {
          survivingVectors.push(this.extractVectorSlice(loaded.vectors, i, oldDims));
        }
      }
    }

    const embedInputs = newChunks.map((c) =>
      `${c.relativePath}${c.symbolName ? ` ${c.symbolName}` : ''}\n${c.text}`
    );
    const embedResult = await this.embedTexts(embedInputs);

    let finalChunks: StoredChunk[];
    let finalVectors: Float32Array;
    const finalBackend = embedResult.backend;
    const finalDims = embedResult.dims;

    if (
      survivingChunks.length > 0 &&
      (survivingVectors.length !== survivingChunks.length ||
        oldDims !== finalDims ||
        oldBackend !== finalBackend)
    ) {
      // Backend or dimensionality changed — re-embed surviving chunks to keep vector space uniform
      const reembedInputs = survivingChunks.map((c) =>
        `${c.relativePath}${c.symbolName ? ` ${c.symbolName}` : ''}\n${c.text}`
      );
      const reembedded = await this.embedTexts(reembedInputs, finalBackend);
      finalChunks = [...survivingChunks, ...newChunks];
      finalVectors = this.packVectors([...reembedded.vectors, ...embedResult.vectors], finalDims);
    } else {
      finalChunks = [...survivingChunks, ...newChunks];
      finalVectors = this.packVectors([...survivingVectors, ...embedResult.vectors], finalDims);
    }

    const survivingDocs = loaded.manifest.documents.filter((d) => !replacedDocIds.has(d.id));
    loaded.manifest.documents = [...survivingDocs, ...newDocs];
    loaded.manifest.embeddingBackend = finalBackend;
    loaded.manifest.embeddingDims = finalDims;
    loaded.manifest.updatedAt = now;
    loaded.chunks = finalChunks;
    loaded.vectors = finalVectors;

    this.persistCollection(loaded);

    return {
      added,
      updated,
      unchanged,
      totalDocuments: loaded.manifest.documents.length,
      totalChunks: loaded.chunks.length,
      embeddingBackend: finalBackend,
    };
  }

  deleteDocument(
    collectionId: string,
    documentId: string,
    actor: AuthenticatedContext | null
  ): RagCollectionSummary {
    const loaded = this.loadCollectionRaw(collectionId);
    if (!loaded) {
      throw new Error(`Knowledge collection "${collectionId}" not found.`);
    }
    if (!this.canWrite(loaded.manifest, actor)) {
      throw new Error(`You do not have permission to modify collection "${collectionId}".`);
    }
    const target = loaded.manifest.documents.find((d) => d.id === documentId);
    if (!target) {
      throw new Error(`Document "${documentId}" not found in collection "${collectionId}".`);
    }

    const dims = loaded.manifest.embeddingDims;
    const nextChunks: StoredChunk[] = [];
    const nextVectors: Float32Array[] = [];

    for (let i = 0; i < loaded.chunks.length; i++) {
      if (loaded.chunks[i].documentId !== documentId) {
        nextChunks.push(loaded.chunks[i]);
        if (dims > 0 && (i + 1) * dims <= loaded.vectors.length) {
          nextVectors.push(this.extractVectorSlice(loaded.vectors, i, dims));
        }
      }
    }

    loaded.manifest.documents = loaded.manifest.documents.filter((d) => d.id !== documentId);
    loaded.manifest.updatedAt = new Date().toISOString();
    loaded.chunks = nextChunks;
    loaded.vectors = this.packVectors(nextVectors, dims);
    this.persistCollection(loaded);

    return this.toSummary(loaded);
  }

  async indexFolder(
    collectionId: string,
    folderPath: string,
    actor: AuthenticatedContext | null,
    chunkingModeOverride?: RagChunkingMode
  ): Promise<RagFolderIndexResult> {
    const startMs = Date.now();
    const loaded = this.loadCollectionRaw(collectionId);
    if (!loaded) {
      throw new Error(`Knowledge collection "${collectionId}" not found.`);
    }
    if (!this.canWrite(loaded.manifest, actor)) {
      throw new Error(`You do not have permission to index into collection "${collectionId}".`);
    }

    const scanned = scanCodebaseFolder(folderPath);
    const scannedPaths = new Set(scanned.files.map((f) => f.relativePath));

    // Prune previously folder-indexed documents that were removed from disk
    const removedDocIds = new Set<string>();
    for (const doc of loaded.manifest.documents) {
      if (doc.sourceType === 'folder' && !scannedPaths.has(doc.relativePath)) {
        removedDocIds.add(doc.id);
      }
    }

    if (removedDocIds.size > 0) {
      const dims = loaded.manifest.embeddingDims;
      const keptChunks: StoredChunk[] = [];
      const keptVectors: Float32Array[] = [];
      for (let i = 0; i < loaded.chunks.length; i++) {
        if (!removedDocIds.has(loaded.chunks[i].documentId)) {
          keptChunks.push(loaded.chunks[i]);
          if (dims > 0 && (i + 1) * dims <= loaded.vectors.length) {
            keptVectors.push(this.extractVectorSlice(loaded.vectors, i, dims));
          }
        }
      }
      loaded.manifest.documents = loaded.manifest.documents.filter(
        (d) => !removedDocIds.has(d.id)
      );
      loaded.chunks = keptChunks;
      loaded.vectors = this.packVectors(keptVectors, dims);
    }

    if (chunkingModeOverride) {
      loaded.manifest.chunkingMode = chunkingModeOverride;
    }

    const upsertRes = await this.upsertDocuments(
      collectionId,
      scanned.files.map((f) => ({
        relativePath: f.relativePath,
        content: f.content,
        language: f.language,
        sourceType: 'folder',
      })),
      actor,
      chunkingModeOverride
    );

    const refreshed = this.loadCollectionRaw(collectionId)!;
    const now = new Date().toISOString();
    refreshed.manifest.linkedFolderPath = scanned.rootRealPath;
    refreshed.manifest.lastSyncedAt = now;
    refreshed.manifest.updatedAt = now;
    this.persistCollection(refreshed);

    return {
      collectionId: refreshed.manifest.id,
      folderPath: scanned.rootRealPath,
      added: upsertRes.added,
      updated: upsertRes.updated,
      unchanged: upsertRes.unchanged,
      removed: removedDocIds.size,
      skipped: scanned.skippedCount,
      totalDocuments: refreshed.manifest.documents.length,
      totalChunks: refreshed.chunks.length,
      embeddingBackend: refreshed.manifest.embeddingBackend,
      durationMs: Math.max(1, Date.now() - startMs),
    };
  }

  async syncLinkedFolder(
    collectionId: string,
    actor: AuthenticatedContext | null
  ): Promise<RagFolderIndexResult> {
    const loaded = this.loadCollectionRaw(collectionId);
    if (!loaded) {
      throw new Error(`Knowledge collection "${collectionId}" not found.`);
    }
    if (!loaded.manifest.linkedFolderPath) {
      throw new Error(
        `Collection "${collectionId}" does not have a linked local folder yet. Index a folder first.`
      );
    }
    return this.indexFolder(collectionId, loaded.manifest.linkedFolderPath, actor);
  }

  async queryCollection(params: {
    collectionId: string;
    query: string;
    topK?: number;
    mode?: RagRetrievalMode;
    minScore?: number;
    actor: AuthenticatedContext | null;
  }): Promise<RagQueryResponse> {
    const startMs = Date.now();
    const loaded = this.loadCollectionRaw(params.collectionId);
    if (!loaded) {
      throw new Error(`Knowledge collection "${params.collectionId}" not found.`);
    }
    if (!this.canRead(loaded.manifest, params.actor)) {
      throw new Error(`Access denied to knowledge collection "${params.collectionId}".`);
    }

    const queryText = params.query.trim();
    const mode: RagRetrievalMode = params.mode ?? 'hybrid';
    const topK = Math.max(1, Math.min(20, Math.floor(params.topK ?? 5)));
    const minScore = typeof params.minScore === 'number' ? params.minScore : 0;

    if (!queryText || loaded.chunks.length === 0) {
      return {
        collectionId: loaded.manifest.id,
        query: queryText,
        mode,
        embeddingBackend: loaded.manifest.embeddingBackend,
        latencyMs: Math.max(1, Date.now() - startMs),
        totalChunksSearched: loaded.chunks.length,
        hits: [],
        citations: [],
      };
    }

    const N = loaded.chunks.length;
    const queryTokens = tokenizeForCodeSearch(queryText);

    // Lexical Okapi BM25 scores
    let bm25Scores = new Array<number>(N).fill(0);
    if (mode === 'hybrid' || mode === 'bm25') {
      const docsTokens = loaded.chunks.map((c) =>
        tokenizeForCodeSearch(`${c.relativePath} ${c.symbolName ?? ''} ${c.text}`)
      );
      bm25Scores = computeBm25Scores(queryTokens, docsTokens);
    }

    // Dense vector cosine similarity
    const vectorScores = new Array<number>(N).fill(0);
    if (mode === 'hybrid' || mode === 'dense') {
      const dims = loaded.manifest.embeddingDims;
      let queryVec: Float32Array;
      const embedRes = await this.embedTexts([queryText], loaded.manifest.embeddingBackend);
      if (embedRes.dims === dims && embedRes.vectors[0]) {
        queryVec = embedRes.vectors[0];
      } else {
        queryVec = computeHashedProjectionVector(queryText, dims || HASHED_VECTOR_DIMS);
      }
      for (let i = 0; i < N; i++) {
        vectorScores[i] = Math.max(0, cosineSimilarityAt(loaded.vectors, i, dims, queryVec));
      }
    }

    // Rank and fuse
    const scoredIndices: Array<{ index: number; score: number }> = [];

    if (mode === 'bm25') {
      for (let i = 0; i < N; i++) {
        if (bm25Scores[i] > minScore) {
          scoredIndices.push({ index: i, score: bm25Scores[i] });
        }
      }
    } else if (mode === 'dense') {
      for (let i = 0; i < N; i++) {
        if (vectorScores[i] > minScore) {
          scoredIndices.push({ index: i, score: vectorScores[i] });
        }
      }
    } else {
      const bm25Ranked = Array.from({ length: N }, (_, i) => i)
        .filter((i) => bm25Scores[i] > 0)
        .sort((a, b) => bm25Scores[b] - bm25Scores[a]);
      const vectorRanked = Array.from({ length: N }, (_, i) => i)
        .filter((i) => vectorScores[i] > 0)
        .sort((a, b) => vectorScores[b] - vectorScores[a]);

      const fusedMap = fuseReciprocalRank(bm25Ranked, vectorRanked, 60);
      // Normalize RRF score to a human-friendly 0..1 scale (max theoretical RRF = 2/61)
      const maxTheoretical = 2 / 61;
      for (const [idx, rawRrf] of fusedMap.entries()) {
        const normalized = Math.min(1, rawRrf / maxTheoretical);
        if (normalized >= minScore) {
          scoredIndices.push({ index: idx, score: normalized });
        }
      }
    }

    scoredIndices.sort((a, b) => b.score - a.score);
    const topItems = scoredIndices.slice(0, topK);

    const hits: RagSearchHit[] = topItems.map((item, rankIdx) => {
      const ch = loaded.chunks[item.index];
      return {
        rank: rankIdx + 1,
        chunkId: ch.id,
        documentId: ch.documentId,
        relativePath: ch.relativePath,
        language: ch.language,
        symbolName: ch.symbolName,
        startLine: ch.startLine,
        endLine: ch.endLine,
        text: ch.text,
        tokenEstimate: ch.tokenEstimate,
        score: Math.round(item.score * 1000) / 1000,
        bm25Score: Math.round(bm25Scores[item.index] * 1000) / 1000,
        vectorScore: Math.round(vectorScores[item.index] * 1000) / 1000,
      };
    });

    const citations: RagCitation[] = hits.map((h, idx) => ({
      index: idx + 1,
      chunkId: h.chunkId,
      documentId: h.documentId,
      relativePath: h.relativePath,
      language: h.language,
      symbolName: h.symbolName,
      startLine: h.startLine,
      endLine: h.endLine,
      score: h.score,
      excerpt: h.text.length > 260 ? `${h.text.slice(0, 260).trimEnd()}…` : h.text,
    }));

    return {
      collectionId: loaded.manifest.id,
      query: queryText,
      mode,
      embeddingBackend: loaded.manifest.embeddingBackend,
      latencyMs: Math.max(1, Date.now() - startMs),
      totalChunksSearched: N,
      hits,
      citations,
    };
  }
}

export const ragManager = new RagManager();
