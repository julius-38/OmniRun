import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildHardwareMatrixFromProbes,
  estimateModelVramMb,
  recommendLlamaFlags,
} from '../../server/hardwareMatrix';
import { observability } from '../../server/observability';
import {
  compareSemver,
  createBackup,
  deleteBackup,
  listBackups,
  restoreBackup,
} from '../../server/opsManager';

test('hardware compatibility matrix covers CPU, NVIDIA, AMD, Intel, and Apple Silicon targets', () => {
  const base = {
    platform: 'linux',
    arch: 'x64',
    cpuModel: 'AMD Ryzen 9 7950X',
    cpuCores: 32,
    totalRamBytes: 64 * 1024 ** 3,
    freeRamBytes: 48 * 1024 ** 3,
    simdFeatures: ['AVX-512', 'AVX2', 'FMA'],
  };

  // NVIDIA CUDA workstation
  const nvidiaMatrix = buildHardwareMatrixFromProbes({
    ...base,
    nvidia: {
      name: 'NVIDIA RTX 4090',
      memoryUsedMB: 2048,
      memoryTotalMB: 24576,
      utilizationPct: 12,
      driverVersion: '560.35',
    },
  });
  assert.equal(nvidiaMatrix.preferredBackend, 'cuda');
  assert.equal(nvidiaMatrix.supportedTargets.length, 5);
  assert.equal(nvidiaMatrix.supportedTargets.find((t) => t.target === 'NVIDIA')?.status, 'active');

  // AMD ROCm workstation
  const amdMatrix = buildHardwareMatrixFromProbes({
    ...base,
    amd: {
      name: 'AMD Radeon RX 7900 XTX',
      memoryUsedMB: 1024,
      memoryTotalMB: 24576,
      utilizationPct: 5,
      runtime: 'ROCm 6.2',
    },
  });
  assert.equal(amdMatrix.preferredBackend, 'rocm');
  assert.equal(amdMatrix.supportedTargets.find((t) => t.target === 'AMD')?.status, 'active');

  // Intel Arc SYCL
  const intelMatrix = buildHardwareMatrixFromProbes({
    ...base,
    intel: {
      name: 'Intel Arc A770',
      memoryUsedMB: 512,
      memoryTotalMB: 16384,
      utilizationPct: 0,
      runtime: 'oneAPI SYCL',
    },
  });
  assert.equal(intelMatrix.preferredBackend, 'sycl');
  assert.equal(intelMatrix.supportedTargets.find((t) => t.target === 'Intel')?.status, 'active');

  // Apple Silicon Metal (unified memory)
  const appleMatrix = buildHardwareMatrixFromProbes({
    ...base,
    platform: 'darwin',
    arch: 'arm64',
    cpuModel: 'Apple M3 Max',
    cpuCores: 16,
    simdFeatures: ['NEON', 'AMX', 'FP16'],
    appleMetal: {
      chipName: 'Apple M3 Max',
      unifiedMemoryTotalMB: 65536,
      unifiedMemoryUsedMB: 16384,
    },
  });
  assert.equal(appleMatrix.preferredBackend, 'metal');
  assert.equal(appleMatrix.accelerators[0].unifiedMemory, true);
  assert.equal(
    appleMatrix.supportedTargets.find((t) => t.target === 'Apple Silicon')?.status,
    'active'
  );

  // Pure CPU fallback
  const cpuMatrix = buildHardwareMatrixFromProbes(base);
  assert.equal(cpuMatrix.preferredBackend, 'cpu');
  assert.deepEqual(recommendLlamaFlags('cpu', 4096, -1), ['-c', '4096', '-ngl', '0']);
  assert.ok(recommendLlamaFlags('cuda', 8192, -1).includes('--flash-attn'));
  assert.ok(estimateModelVramMb(4 * 1024 ** 3, 4096, -1) > 4096);
  assert.equal(estimateModelVramMb(4 * 1024 ** 3, 4096, 0), 0);
});

test('observability engine records traces, alerts, Prometheus metrics, and redacts secrets in crashes', () => {
  const span = observability.startSpan('unit.test.span', 'tests', 'trace1234567890');
  const finished = span.end('ok', { unit: true });
  assert.equal(finished.traceId, 'trace1234567890');
  assert.equal(finished.status, 'ok');

  const alert = observability.raiseAlert(
    'UNIT_TEST_ALERT',
    'warning',
    'Unit test warning',
    'Synthetic warning for test coverage'
  );
  assert.equal(alert.acknowledged, false);
  const acked = observability.acknowledgeAlert(alert.id, 'tester');
  assert.equal(acked?.acknowledged, true);

  const prom = observability.renderPrometheusMetrics();
  assert.ok(prom.includes('# TYPE omnirun_http_requests_total counter'));
  assert.ok(prom.includes('omnirun_alerts_unacknowledged'));

  const crash = observability.recordCrashReport(
    'manualDiagnostic',
    new Error('Leaked Bearer secretToken123 and omr_1234567890abcdef')
  );
  assert.ok(!crash.stackPreview.includes('secretToken123'));
  assert.ok(!crash.stackPreview.includes('omr_1234567890abcdef'));
  assert.ok(crash.stackPreview.includes('[REDACTED]'));
});

test('backup and disaster recovery verifies SHA-256 checksums, blocks tampering, and restores cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnirun-bkp-test-'));
  try {
    const manifest = createBackup('Unit Test Backup', 'unit-admin', tmpDir);
    assert.equal(manifest.verified, true);
    assert.equal(manifest.sha256.length, 64);

    const listed = listBackups(tmpDir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, manifest.id);

    // Restore into isolated target file
    const restoreCfg = path.join(tmpDir, 'restored-omnirun.yaml');
    const restoreSec = path.join(tmpDir, 'restored-store.json');
    const restored = restoreBackup(manifest.id, 'unit-admin', {
      backupsDirOverride: tmpDir,
      configPathOverride: restoreCfg,
      securityStorePathOverride: restoreSec,
    });
    assert.ok(restored.restoredFiles.includes('omnirun.yaml'));
    assert.equal(fs.existsSync(restoreCfg), true);

    // Tamper with backup file and verify restore refuses it
    const backupFile = path.join(tmpDir, `${manifest.id}.json`);
    const doc = JSON.parse(fs.readFileSync(backupFile, 'utf8')) as {
      files: { omnirunYaml?: string };
    };
    doc.files.omnirunYaml = `${doc.files.omnirunYaml ?? ''}\n# tampered`;
    fs.writeFileSync(backupFile, JSON.stringify(doc), 'utf8');

    assert.throws(
      () =>
        restoreBackup(manifest.id, 'unit-admin', {
          backupsDirOverride: tmpDir,
          configPathOverride: restoreCfg,
        }),
      /SHA-256 mismatch/
    );

    // Path traversal must be rejected
    assert.throws(() => deleteBackup('../evil', tmpDir), /Invalid backup identifier/);
    assert.equal(deleteBackup(manifest.id, tmpDir), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('compareSemver orders semantic release versions accurately', () => {
  assert.equal(compareSemver('1.2.0', '1.1.9'), 1);
  assert.equal(compareSemver('0.1.0', 'v0.1.0'), 0);
  assert.equal(compareSemver('0.9.5', '1.0.0'), -1);
});
