import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  chunkDocumentText,
  isGitignored,
  parseGitignore,
  scanCodebaseFolder,
  validateIndexableFolderPath,
} from '../../server/ragChunker';
import {
  buildRagGroundedPrompt,
  parseRagVirtualModel,
  RagManager,
  tokenizeForCodeSearch,
} from '../../server/ragManager';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('RAG Codebase Chunker & Safety Guardrails', () => {
  it('splits TypeScript files along function/class boundaries with accurate line ranges', () => {
    const code = [
      'import fs from "node:fs";',
      '',
      'export function alphaHelper(x: number): number {',
      '  const doubled = x * 2;',
      '  const tripled = x * 3;',
      '  const offset = doubled + tripled;',
      '  return offset + 1;',
      '}',
      '',
      'export class BetaScheduler {',
      '  private active = 0;',
      '  acquireSlot(modelId: string): boolean {',
      '    this.active += 1;',
      '    return Boolean(modelId);',
      '  }',
      '}',
    ].join('\n');

    const chunks = chunkDocumentText({
      content: code,
      language: 'typescript',
      mode: 'code',
    });

    assert.ok(chunks.length >= 2, `Expected at least 2 code chunks, got ${chunks.length}`);
    assert.equal(chunks[0].symbolName, 'alphaHelper');
    assert.equal(chunks[0].startLine, 1);
    const betaChunk = chunks.find((c) => c.symbolName === 'BetaScheduler');
    assert.ok(betaChunk, 'Expected chunk with symbolName BetaScheduler');
    assert.ok(betaChunk.startLine >= 9);
    assert.ok(betaChunk.endLine >= betaChunk.startLine);
  });

  it('chunks Markdown documents using nested heading stacks', () => {
    const md = [
      '# OmniRun Architecture',
      'Overview paragraph.',
      '',
      '## Hybrid Retrieval',
      'Uses Okapi BM25 and cosine similarity with Reciprocal Rank Fusion.',
      '',
      '### Virtual Model Syntax',
      'Pass model: rag:my-repo@auto in Cursor or Continue.dev.',
    ].join('\n');

    const chunks = chunkDocumentText({
      content: md,
      language: 'markdown',
      mode: 'markdown',
    });

    assert.equal(chunks.length, 3);
    assert.equal(chunks[0].symbolName, 'OmniRun Architecture');
    assert.equal(chunks[1].symbolName, 'OmniRun Architecture > Hybrid Retrieval');
    assert.equal(
      chunks[2].symbolName,
      'OmniRun Architecture > Hybrid Retrieval > Virtual Model Syntax'
    );
  });

  it('respects .gitignore rules and blocks sensitive system directories', () => {
    const rules = parseGitignore('*.log\nbuild/\n!important.log\n');
    assert.equal(isGitignored('debug.log', false, rules), true);
    assert.equal(isGitignored('important.log', false, rules), false);
    assert.equal(isGitignored('build', true, rules), true);
    assert.equal(isGitignored('src/index.ts', false, rules), false);

    assert.throws(
      () => validateIndexableFolderPath('/etc'),
      /sensitive system or credential directory/i
    );
    assert.throws(
      () => validateIndexableFolderPath(os.homedir()),
      /entire home directory is blocked/i
    );
  });

  it('scans a local project folder while skipping .gitignore matches, .env secrets, and binaries', () => {
    const repoDir = createTempDir('omnirun-rag-scan-');
    try {
      fs.writeFileSync(path.join(repoDir, '.gitignore'), 'ignored_dir/\n*.generated.ts\n');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'ignored_dir'), { recursive: true });

      fs.writeFileSync(
        path.join(repoDir, 'src', 'auth.ts'),
        'export function verifyBearerToken(token: string) { return token.startsWith("sk-"); }\n'
      );
      fs.writeFileSync(path.join(repoDir, '.env'), 'GEMINI_API_KEY=super-secret-value\n');
      fs.writeFileSync(path.join(repoDir, 'ignored_dir', 'skip.ts'), 'export const x = 1;\n');
      fs.writeFileSync(path.join(repoDir, 'src', 'types.generated.ts'), 'export type A = 1;\n');
      fs.writeFileSync(
        path.join(repoDir, 'src', 'binary.txt'),
        Buffer.from([0x41, 0x42, 0x00, 0x43])
      );

      const scan = scanCodebaseFolder(repoDir);
      assert.equal(scan.files.length, 1);
      assert.equal(scan.files[0].relativePath, 'src/auth.ts');
      assert.ok(scan.skippedCount >= 3);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('Hybrid RAG Manager (Vector + BM25 RRF + Incremental Sync)', () => {
  it('tokenizes camelCase and snake_case code symbols cleanly', () => {
    const tokens = tokenizeForCodeSearch('acquireInferenceSlot llama_server_port');
    assert.ok(tokens.includes('acquireinferenceslot'));
    assert.ok(tokens.includes('acquire'));
    assert.ok(tokens.includes('inference'));
    assert.ok(tokens.includes('slot'));
    assert.ok(tokens.includes('llama'));
    assert.ok(tokens.includes('server'));
    assert.ok(tokens.includes('port'));
  });

  it('parses virtual model names for coding agents and IDEs', () => {
    assert.deepEqual(parseRagVirtualModel('rag:core-repo@local-coder'), {
      collectionId: 'core-repo',
      targetModel: 'local-coder',
    });
    assert.deepEqual(parseRagVirtualModel('rag:docs-kb'), {
      collectionId: 'docs-kb',
      targetModel: 'auto',
    });
    assert.equal(parseRagVirtualModel('auto'), null);
    assert.equal(parseRagVirtualModel('gpt-4o'), null);
  });

  it('indexes folders incrementally, retrieves with Hybrid RRF / BM25 / Dense, and builds citations', async () => {
    const ragStoreDir = createTempDir('omnirun-rag-store-');
    const repoDir = createTempDir('omnirun-rag-repo-');

    try {
      const manager = new RagManager({
        rootDir: ragStoreDir,
        disableExternalEmbeddings: true,
      });

      const created = manager.createCollection(
        {
          id: 'test-repo',
          name: 'Test Codebase',
          description: 'Unit test project',
          chunkingMode: 'auto',
          shared: true,
        },
        null
      );
      assert.equal(created.id, 'test-repo');

      fs.mkdirSync(path.join(repoDir, 'server'), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, 'server', 'scheduler.ts'),
        [
          'export class VramScheduler {',
          '  acquireInferenceSlot(modelId: string, maxConcurrency: number) {',
          '    if (maxConcurrency <= 0) throw new Error("Queue backpressure limit reached");',
          '    return { modelId, granted: true };',
          '  }',
          '}',
        ].join('\n')
      );
      fs.writeFileSync(
        path.join(repoDir, 'server', 'billing.ts'),
        [
          'export function calculateMonthlyInvoice(seats: number, unitPriceCents: number) {',
          '  return seats * unitPriceCents;',
          '}',
        ].join('\n')
      );

      // Initial folder index
      const firstIndex = await manager.indexFolder('test-repo', repoDir, null);
      assert.equal(firstIndex.added, 2);
      assert.equal(firstIndex.updated, 0);
      assert.equal(firstIndex.removed, 0);
      assert.equal(firstIndex.embeddingBackend, 'hashed-projection');

      // Query with Hybrid RRF
      const hybridRes = await manager.queryCollection({
        collectionId: 'test-repo',
        query: 'How does acquireInferenceSlot handle queue backpressure?',
        mode: 'hybrid',
        topK: 3,
        actor: null,
      });
      assert.ok(hybridRes.hits.length >= 1);
      assert.equal(hybridRes.hits[0].relativePath, 'server/scheduler.ts');
      assert.equal(hybridRes.citations[0].index, 1);

      // Query with BM25 and Dense modes
      const bm25Res = await manager.queryCollection({
        collectionId: 'test-repo',
        query: 'calculateMonthlyInvoice unitPriceCents',
        mode: 'bm25',
        topK: 2,
        actor: null,
      });
      assert.equal(bm25Res.hits[0].relativePath, 'server/billing.ts');

      const denseRes = await manager.queryCollection({
        collectionId: 'test-repo',
        query: 'queue backpressure inference slot',
        mode: 'dense',
        topK: 2,
        actor: null,
      });
      assert.equal(denseRes.hits[0].relativePath, 'server/scheduler.ts');

      // Build grounded prompt with numbered citations
      const grounded = buildRagGroundedPrompt('test-repo', hybridRes.hits);
      assert.ok(grounded.includes('[1] server/scheduler.ts:L'));
      assert.ok(grounded.includes('cite them inline'));

      // Incremental re-sync: modify one file, delete another, add a new doc
      fs.writeFileSync(
        path.join(repoDir, 'server', 'scheduler.ts'),
        'export class VramScheduler {\n  acquireInferenceSlot() { return "updated-v2"; }\n}\n'
      );
      fs.unlinkSync(path.join(repoDir, 'server', 'billing.ts'));
      fs.writeFileSync(
        path.join(repoDir, 'README.md'),
        '# Guide\nUse rag:test-repo@auto in your IDE.\n'
      );

      const syncRes = await manager.syncLinkedFolder('test-repo', null);
      assert.equal(syncRes.added, 1);
      assert.equal(syncRes.updated, 1);
      assert.equal(syncRes.removed, 1);
      assert.equal(syncRes.totalDocuments, 2);

      // Second sync with no changes should mark all unchanged
      const noopSync = await manager.syncLinkedFolder('test-repo', null);
      assert.equal(noopSync.added, 0);
      assert.equal(noopSync.updated, 0);
      assert.equal(noopSync.unchanged, 2);
      assert.equal(noopSync.removed, 0);

      // Delete collection cleanly
      manager.deleteCollection('test-repo', null);
      assert.equal(manager.listCollections(null).length, 0);
    } finally {
      fs.rmSync(ragStoreDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
