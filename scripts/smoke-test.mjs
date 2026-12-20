#!/usr/bin/env node
/**
 * Live End-to-End Smoke Test for OmniRun.
 * Verifies health/readiness probes, correlation headers, auth bootstrap,
 * Prometheus metrics, Operations overview, GGUF compatibility, config validation,
 * verified backups, and OpenAI /v1/models.
 *
 * Usage:
 *   OMNIRUN_BASE_URL=http://127.0.0.1:3000 node scripts/smoke-test.mjs
 */
import assert from 'node:assert/strict';

const BASE = (process.env.OMNIRUN_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const SMOKE_USER = process.env.OMNIRUN_SMOKE_USER || 'smokeadmin';
const SMOKE_PASS = process.env.OMNIRUN_SMOKE_PASS || 'SmokePass#2026!';

async function run() {
  console.log(`[smoke] Target: ${BASE}`);

  // 1. Liveness probe
  const healthzRes = await fetch(`${BASE}/api/healthz`);
  assert.equal(healthzRes.status, 200, 'GET /api/healthz should return 200');
  const reqId = healthzRes.headers.get('x-request-id');
  assert.ok(reqId && reqId.length >= 8, 'X-Request-Id correlation header should be present');
  const healthz = await healthzRes.json();
  assert.equal(healthz.status, 'alive');
  console.log(`[smoke] 1. /api/healthz OK (v${healthz.version}, reqId=${reqId})`);

  // 2. Readiness probe
  const readyzRes = await fetch(`${BASE}/api/readyz`);
  assert.equal(readyzRes.status, 200, 'GET /api/readyz should return 200');
  const readyz = await readyzRes.json();
  assert.equal(readyz.ready, true);
  assert.equal(readyz.draining, false);
  console.log('[smoke] 2. /api/readyz OK (ready=true, draining=false)');

  // 3. Auth status & session acquisition
  const authStatus = await (await fetch(`${BASE}/api/auth/status`)).json();
  let token = process.env.OMNIRUN_SMOKE_TOKEN || '';

  if (!token) {
    if (authStatus.setupRequired) {
      const setupRes = await fetch(`${BASE}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: SMOKE_USER,
          password: SMOKE_PASS,
          displayName: 'Smoke Admin',
        }),
      });
      assert.ok(setupRes.ok, `Admin setup should succeed (got ${setupRes.status})`);
      const setupData = await setupRes.json();
      token = setupData.token;
      console.log('[smoke] 3. Bootstrapped admin account for smoke test');
    } else {
      const loginRes = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: SMOKE_USER, password: SMOKE_PASS }),
      });
      assert.equal(loginRes.status, 200, 'Admin login should succeed');
      const loginData = await loginRes.json();
      token = loginData.token;
      console.log('[smoke] 3. Authenticated existing admin account');
    }
  }

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  // 4. Verify unauthenticated access to /api/ops/overview is blocked
  const unauthOps = await fetch(`${BASE}/api/ops/overview`);
  assert.equal(unauthOps.status, 401, 'Unauthenticated /api/ops/overview must return 401');
  console.log('[smoke] 4. Unauthenticated /api/ops/overview properly blocked (401)');

  // 5. Prometheus metrics endpoint
  const metricsRes = await fetch(`${BASE}/api/metrics`, { headers: authHeaders });
  assert.equal(metricsRes.status, 200, 'GET /api/metrics should return 200');
  const metricsText = await metricsRes.text();
  assert.ok(metricsText.includes('omnirun_http_requests_total'), 'Prometheus metrics missing counter');
  assert.ok(metricsText.includes('omnirun_models_loaded'), 'Prometheus metrics missing gauge');
  console.log('[smoke] 5. /api/metrics Prometheus exposition verified');

  // 6. Operations overview + Hardware Matrix + Scheduler
  const opsRes = await fetch(`${BASE}/api/ops/overview`, { headers: authHeaders });
  assert.equal(opsRes.status, 200, 'GET /api/ops/overview should return 200');
  const ops = await opsRes.json();
  assert.ok(ops.hardwareMatrix?.supportedTargets?.length === 5, 'Hardware matrix should list 5 targets');
  assert.ok(typeof ops.scheduler?.maxConcurrentModels === 'number', 'Scheduler state missing');
  console.log(
    `[smoke] 6. /api/ops/overview OK (backend=${ops.hardwareMatrix.preferredBackend}, traces=${ops.traces.length})`
  );

  // 7. GGUF Compatibility report
  const compatRes = await fetch(`${BASE}/api/ops/compatibility`, { headers: authHeaders });
  assert.equal(compatRes.status, 200, 'GET /api/ops/compatibility should return 200');
  const compat = await compatRes.json();
  assert.ok(Array.isArray(compat.models), 'Compatibility report must list models');
  console.log(`[smoke] 7. /api/ops/compatibility OK (${compat.models.length} configured model(s))`);

  // 8. Config Dry-Run Validation
  const valRes = await fetch(`${BASE}/api/ops/config/validate`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(valRes.status, 200, 'POST /api/ops/config/validate should return 200');
  const valReport = await valRes.json();
  assert.equal(valReport.valid, true, 'Default omnirun.yaml must validate cleanly');
  console.log(
    `[smoke] 8. /api/ops/config/validate OK (v${valReport.fromVersion} -> v${valReport.toVersion})`
  );

  // 9. Backup Create + Verify + Delete lifecycle
  const bkpCreate = await fetch(`${BASE}/api/ops/backups`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ label: 'smoke-test-snapshot' }),
  });
  assert.equal(bkpCreate.status, 201, 'POST /api/ops/backups should return 201');
  const { backup } = await bkpCreate.json();
  assert.equal(backup.verified, true);
  assert.ok(backup.sha256.length === 64);

  const bkpDel = await fetch(`${BASE}/api/ops/backups/${encodeURIComponent(backup.id)}`, {
    method: 'DELETE',
    headers: authHeaders,
  });
  assert.equal(bkpDel.status, 200, 'DELETE /api/ops/backups/:id should succeed');
  console.log(`[smoke] 9. Verified backup create + cleanup OK (${backup.id})`);

  // 10. OpenAI /v1/models
  const modelsRes = await fetch(`${BASE}/v1/models`, { headers: authHeaders });
  assert.equal(modelsRes.status, 200, 'GET /v1/models should return 200');
  const modelsData = await modelsRes.json();
  assert.equal(modelsData.object, 'list');
  assert.ok(modelsData.data.length >= 1);
  console.log(`[smoke] 10. /v1/models OK (${modelsData.data.length} models listed)`);

  console.log('[smoke] ALL 10 LIVE SMOKE CHECKS PASSED');
}

run().catch((err) => {
  console.error('[smoke] FAILED:', err);
  process.exit(1);
});
