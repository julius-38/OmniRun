import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { validateConfigDryRun } from '../../server/config';
import { computeFileSha256 } from '../../server/ggufInspect';
import { observability } from '../../server/observability';

test('integration: healthz, readyz, drain guard, correlation headers, and Prometheus metrics', async () => {
  const app = express();
  app.use(express.json());

  app.use((req, res, next) => {
    const reqId = crypto.randomUUID().slice(0, 16);
    res.setHeader('X-Request-Id', reqId);
    const isProbe = req.path === '/api/healthz' || req.path === '/api/readyz';
    if (observability.isDraining() && !isProbe) {
      res.setHeader('Retry-After', '5');
      res.status(503).json({ error: 'Draining' });
      return;
    }
    observability.trackRequestStart();
    res.once('finish', () => observability.trackRequestEnd(res.statusCode, 5));
    next();
  });

  app.get('/api/healthz', (_req, res) => res.json({ status: 'alive' }));
  app.get('/api/readyz', (_req, res) => {
    const draining = observability.isDraining();
    res.status(draining ? 503 : 200).json({ ready: !draining, draining });
  });
  app.get('/api/metrics', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4');
    res.send(observability.renderPrometheusMetrics());
  });
  app.post('/api/ops/config/validate', (req, res) => {
    res.json(validateConfigDryRun((req.body as { yaml?: string })?.yaml ?? ''));
  });

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    // Healthy state
    const hRes = await fetch(`${base}/api/healthz`);
    assert.equal(hRes.status, 200);
    assert.ok(hRes.headers.get('x-request-id'));

    const rRes = await fetch(`${base}/api/readyz`);
    assert.equal(rRes.status, 200);
    assert.equal(((await rRes.json()) as { ready: boolean }).ready, true);

    const mRes = await fetch(`${base}/api/metrics`);
    assert.equal(mRes.status, 200);
    assert.ok((await mRes.text()).includes('omnirun_http_requests_total'));

    // Enter graceful drain mode
    observability.setDraining(true);
    const drainReady = await fetch(`${base}/api/readyz`);
    assert.equal(drainReady.status, 503);

    const drainBlocked = await fetch(`${base}/api/ops/config/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ yaml: 'routing:\n  default_mode: auto' }),
    });
    assert.equal(drainBlocked.status, 503);
    assert.equal(drainBlocked.headers.get('retry-after'), '5');

    // Liveness stays alive during drain
    const drainHealth = await fetch(`${base}/api/healthz`);
    assert.equal(drainHealth.status, 200);
  } finally {
    observability.setDraining(false);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('integration: resumable HTTP Range (206 Partial Content) + atomic verified promotion', async () => {
  const payload = crypto.randomBytes(64 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  const fileServer = await new Promise<http.Server>((resolve) => {
    const srv = http.createServer((req, res) => {
      const range = req.headers.range;
      if (range && range.startsWith('bytes=')) {
        const start = Number(range.replace('bytes=', '').split('-')[0]) || 0;
        const slice = payload.subarray(start);
        res.writeHead(206, {
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { 'Content-Length': String(payload.length) });
      res.end(payload);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnirun-range-test-'));
  try {
    const addr = fileServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}/model.gguf`;
    const partPath = path.join(tmpDir, 'model.gguf.part');
    const finalPath = path.join(tmpDir, 'model.gguf');

    // Simulate interrupted first download (first 24 KB already written to .part)
    fs.writeFileSync(partPath, payload.subarray(0, 24 * 1024));

    // Resume from byte 24576
    const existing = fs.statSync(partPath).size;
    const res = await fetch(url, { headers: { Range: `bytes=${existing}-` } });
    assert.equal(res.status, 206);
    const tail = Buffer.from(await res.arrayBuffer());
    fs.appendFileSync(partPath, tail);

    // Verify checksum and atomically promote
    const actualSha = await computeFileSha256(partPath);
    assert.equal(actualSha, expectedSha);
    fs.renameSync(partPath, finalPath);
    assert.equal(fs.existsSync(finalPath), true);
    assert.equal(fs.existsSync(partPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise<void>((resolve) => fileServer.close(() => resolve()));
  }
});
