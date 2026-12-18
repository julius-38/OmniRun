import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  CURRENT_CONFIG_SCHEMA_VERSION,
  migrateConfigSchema,
  validateConfigDryRun,
} from '../../server/config';
import {
  parseGgufHeaderBuffer,
  parseLlamaVersionOutput,
  verifyEd25519Signature,
} from '../../server/ggufInspect';
import {
  InferenceQueueManager,
  planModelEvictions,
  QueueBackpressureError,
} from '../../server/modelScheduler';

function buildSyntheticGgufV3Header(arch: string): Buffer {
  const keyBuf = Buffer.from('general.architecture', 'utf8');
  const valBuf = Buffer.from(arch, 'utf8');
  const parts: Buffer[] = [];

  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4); // version 3
  header.writeBigUInt64LE(BigInt(291), 8); // tensor count
  header.writeBigUInt64LE(BigInt(1), 16); // kv count
  parts.push(header);

  const keyLen = Buffer.alloc(8);
  keyLen.writeBigUInt64LE(BigInt(keyBuf.length), 0);
  parts.push(keyLen, keyBuf);

  const valType = Buffer.alloc(4);
  valType.writeUInt32LE(8, 0); // GGUF_TYPE.STRING
  parts.push(valType);

  const valLen = Buffer.alloc(8);
  valLen.writeBigUInt64LE(BigInt(valBuf.length), 0);
  parts.push(valLen, valBuf);

  return Buffer.concat(parts);
}

test('config schema migration upgrades v1 legacy llama_cpp block to v2 runtime block', () => {
  const legacyRaw = {
    routing: { default_mode: 'auto', max_local_tokens: 4096 },
    cloud: { default_model: 'gemini-2.5-flash', reasoning_model: 'gemini-2.5-pro', temperature: 0.7 },
    llama_cpp: { max_parallel: 6, max_models: 3 },
    models: [
      {
        id: 'qwen-test',
        repo: 'Qwen/Qwen2.5-7B-GGUF',
        file: 'qwen2.5-7b-q4_k_m.gguf',
        n_gpu_layers: -1,
        ctx_size: 4096,
      },
    ],
  };

  const result = migrateConfigSchema(legacyRaw);
  assert.equal(result.migrated, true);
  assert.equal(result.fromVersion, 1);
  assert.equal(result.toVersion, CURRENT_CONFIG_SCHEMA_VERSION);
  assert.equal(result.config.runtime?.max_concurrency_per_model, 6);
  assert.equal(result.config.runtime?.max_concurrent_models, 3);
  assert.ok(result.changes.length >= 3);
});

test('validateConfigDryRun rejects invalid sha256 and accepts valid model integrity pins', () => {
  const badYaml = `
routing:
  default_mode: auto
models:
  bad-model:
    repo: org/model
    file: model.gguf
    sha256: not-a-sha256
`;
  const bad = validateConfigDryRun(badYaml);
  assert.equal(bad.valid, false);
  assert.ok(bad.errors[0].includes('sha256'));

  const validHash = 'a'.repeat(64);
  const goodYaml = `
schema_version: 2
routing:
  default_mode: local
models:
  good-model:
    repo: org/model
    file: model-Q4_K_M.gguf
    sha256: ${validHash}
    n_gpu_layers: -1
    ctx_size: 4096
`;
  const good = validateConfigDryRun(goodYaml);
  assert.equal(good.valid, true);
  assert.equal(good.errors.length, 0);
  assert.ok(good.normalizedYaml?.includes(validHash));
});

test('GGUF header parser detects GGUF v3 architecture, legacy GGML, and llama.cpp build mismatch', () => {
  const header = buildSyntheticGgufV3Header('qwen2');
  const okInfo = parseGgufHeaderBuffer(
    header,
    4 * 1024 ** 3,
    'qwen2.5-coder-7b-Q4_K_M.gguf',
    4096,
    4200
  );
  assert.equal(okInfo.validHeader, true);
  assert.equal(okInfo.ggufVersion, 3);
  assert.equal(okInfo.architecture, 'qwen2');
  assert.equal(okInfo.quantization, 'Q4_K_M');
  assert.equal(okInfo.compatible, true);

  const oldBuild = parseGgufHeaderBuffer(header, 4 * 1024 ** 3, 'qwen2.5-Q4_K_M.gguf', 4096, 1900);
  assert.equal(oldBuild.compatible, false);
  assert.ok(oldBuild.warnings.some((w) => w.includes('older than required')));

  const legacyBuf = Buffer.alloc(32);
  legacyBuf.write('ggml', 0, 'ascii');
  const legacy = parseGgufHeaderBuffer(legacyBuf, 1024, 'old-model.gguf');
  assert.equal(legacy.validHeader, false);
  assert.equal(legacy.compatible, false);
  assert.ok(legacy.migrationHint?.includes('convert_hf_to_gguf.py'));

  const ver = parseLlamaVersionOutput('version: 4125 (abc1234)\nbuilt with gcc', '/usr/bin/llama-server');
  assert.equal(ver.buildNumber, 4125);
  assert.equal(ver.compatible, true);
});

test('Ed25519 cryptographic signature verifier validates authentic and tampered digests', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const digest = crypto.createHash('sha256').update('gguf-payload-bytes').digest('hex');
  const sig = crypto.sign(null, Buffer.from(digest, 'utf8'), privateKey).toString('base64');

  assert.equal(verifyEd25519Signature(digest, sig, pubPem), true);
  assert.equal(verifyEd25519Signature('0'.repeat(64), sig, pubPem), false);
});

test('VRAM-aware LRU eviction planner protects active models and evicts lowest-priority LRU idle model', () => {
  const plan = planModelEvictions({
    loaded: [
      { modelId: 'busy-model', estimatedVramMb: 4000, lastUsedAtMs: 100, activeRequests: 2, priority: 10 },
      { modelId: 'idle-old', estimatedVramMb: 4500, lastUsedAtMs: 200, activeRequests: 0, priority: 50 },
      { modelId: 'idle-high-prio', estimatedVramMb: 4000, lastUsedAtMs: 150, activeRequests: 0, priority: 90 },
    ],
    incomingModelId: 'new-model',
    incomingVramMb: 4000,
    maxConcurrentModels: 3,
    vramBudgetMb: 12000,
    autoEvictLru: true,
  });

  assert.equal(plan.canFit, true);
  assert.deepEqual(plan.evictModelIds, ['idle-old']);

  const blocked = planModelEvictions({
    loaded: [
      { modelId: 'busy-a', estimatedVramMb: 6000, lastUsedAtMs: 100, activeRequests: 1, priority: 50 },
      { modelId: 'busy-b', estimatedVramMb: 6000, lastUsedAtMs: 200, activeRequests: 1, priority: 50 },
    ],
    incomingModelId: 'new-model',
    incomingVramMb: 4000,
    maxConcurrentModels: 2,
    vramBudgetMb: 12000,
    autoEvictLru: true,
  });
  assert.equal(blocked.canFit, false);
});

test('InferenceQueueManager enforces concurrency limits, queues FIFO waiters, and triggers backpressure', async () => {
  const queue = new InferenceQueueManager();
  queue.configure({ maxQueueDepth: 1, defaultMaxConcurrencyPerModel: 1 });

  const release1 = await queue.acquire('m1');
  assert.equal(queue.getActiveCount('m1'), 1);

  // Second request queues cleanly
  const waiter2Promise = queue.acquire('m1');
  assert.equal(queue.getQueuedCount('m1'), 1);

  // Third request exceeds maxQueueDepth=1 and throws QueueBackpressureError
  await assert.rejects(
    () => queue.acquire('m1'),
    (err: unknown) => err instanceof QueueBackpressureError && err.retryAfterSeconds > 0
  );

  // Releasing slot 1 wakes waiter 2 cleanly
  release1();
  const release2 = await waiter2Promise;
  assert.equal(queue.getActiveCount('m1'), 1);
  assert.equal(queue.getQueuedCount('m1'), 0);
  release2();
  assert.equal(queue.getActiveCount('m1'), 0);
  assert.equal(queue.getSnapshot().totalRejected, 1);
});
