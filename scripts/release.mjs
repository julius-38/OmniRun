#!/usr/bin/env node
/**
 * Signed Release Manifest & Checksum Generator / Verifier for OmniRun.
 * Usage:
 *   node scripts/release.mjs                  # Generate release/release-manifest.json + release/SHA256SUMS.txt
 *   node scripts/release.mjs --verify         # Verify release manifest checksums & optional Ed25519 signature
 *
 * Optional env:
 *   OMNIRUN_RELEASE_PRIVKEY   PEM-encoded Ed25519 private key to sign the release manifest
 *   OMNIRUN_RELEASE_PUBKEY    PEM-encoded Ed25519 public key to verify the signature
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const RELEASE_DIR = path.resolve(ROOT, 'release');
const MANIFEST_PATH = path.resolve(RELEASE_DIR, 'release-manifest.json');
const CHECKSUMS_PATH = path.resolve(RELEASE_DIR, 'SHA256SUMS.txt');

const ARTIFACT_PATHS = [
  'package.json',
  'server.ts',
  'Dockerfile',
  'docker-compose.yml',
  'scripts/install.sh',
  'scripts/install.ps1',
  'omnirun.yaml',
];

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function generateManifest() {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version || '0.1.0';
  fs.mkdirSync(RELEASE_DIR, { recursive: true });

  const files = [];
  const checksumLines = [];

  for (const rel of ARTIFACT_PATHS) {
    const abs = path.resolve(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const digest = sha256File(abs);
    const sizeBytes = fs.statSync(abs).size;
    files.push({ path: rel, sha256: digest, sizeBytes });
    checksumLines.push(`${digest}  ${rel}`);
  }

  const bundleDigest = crypto
    .createHash('sha256')
    .update(checksumLines.join('\n'))
    .digest('hex');

  const privKeyPem = process.env.OMNIRUN_RELEASE_PRIVKEY?.trim() || null;
  let signature = null;
  if (privKeyPem) {
    const payload = Buffer.from(`${version}:${bundleDigest}`, 'utf8');
    signature = crypto.sign(null, payload, privKeyPem).toString('base64');
  }

  const manifest = {
    name: pkg.name || 'omnirun',
    version,
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    sha256: bundleDigest,
    signatureAlgorithm: signature ? 'Ed25519' : null,
    signature,
    files,
  };

  fs.writeFileSync(CHECKSUMS_PATH, `${checksumLines.join('\n')}\n`, 'utf8');
  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  console.log(
    `[release] Generated ${MANIFEST_PATH} (v${version}, ${files.length} artifacts, signed=${Boolean(signature)})`
  );
}

function verifyManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error(`[release] Manifest not found: ${MANIFEST_PATH}`);
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const checksumLines = [];

  for (const item of manifest.files || []) {
    const abs = path.resolve(ROOT, item.path);
    if (!fs.existsSync(abs)) {
      console.error(`[release] Missing artifact: ${item.path}`);
      process.exit(1);
    }
    const actual = sha256File(abs);
    if (actual !== item.sha256) {
      console.error(`[release] Checksum mismatch for ${item.path}`);
      process.exit(1);
    }
    checksumLines.push(`${actual}  ${item.path}`);
  }

  const recomputedBundle = crypto
    .createHash('sha256')
    .update(checksumLines.join('\n'))
    .digest('hex');
  if (recomputedBundle !== manifest.sha256) {
    console.error('[release] Bundle SHA-256 mismatch');
    process.exit(1);
  }

  const pubKeyPem = process.env.OMNIRUN_RELEASE_PUBKEY?.trim() || null;
  if (manifest.signature && pubKeyPem) {
    const ok = crypto.verify(
      null,
      Buffer.from(`${manifest.version}:${manifest.sha256}`, 'utf8'),
      pubKeyPem,
      Buffer.from(manifest.signature, 'base64')
    );
    if (!ok) {
      console.error('[release] Ed25519 signature verification FAILED');
      process.exit(1);
    }
    console.log('[release] Ed25519 signature verified OK');
  }

  console.log(
    `[release] Verified v${manifest.version} (${manifest.files.length} artifacts, sha256=${manifest.sha256.slice(
      0,
      12
    )}...)`
  );
}

if (process.argv.includes('--verify')) {
  verifyManifest();
} else {
  generateManifest();
}
