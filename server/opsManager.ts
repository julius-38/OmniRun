import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BackupManifest, UpdateCheckResult } from '../lib/types';
import { CONFIG_PATH, CURRENT_CONFIG_SCHEMA_VERSION, loadConfig, validateConfigDryRun } from './config';
import { verifyEd25519Signature } from './ggufInspect';
import { APP_VERSION, observability } from './observability';

const OMNIRUN_HOME = path.resolve(os.homedir(), '.omnirun');
export const BACKUPS_DIR = path.resolve(OMNIRUN_HOME, 'backups');
const SECURITY_STORE_PATH = path.resolve(OMNIRUN_HOME, 'security', 'store.json');
const BENCHMARK_HISTORY_PATH = path.resolve(OMNIRUN_HOME, 'benchmarks', 'history.json');

const ALLOWED_UPDATE_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
]);

interface BackupArchiveDocument {
  manifest: Omit<BackupManifest, 'sizeBytes' | 'sha256' | 'verified'>;
  files: {
    omnirunYaml?: string;
    securityStoreJson?: string;
    benchmarkHistoryJson?: string;
  };
}

function getSafeBackupPath(backupId: string): string {
  if (!/^bkp-[a-zA-Z0-9._-]+$/.test(backupId)) {
    throw new Error('Invalid backup identifier.');
  }
  const resolved = path.resolve(BACKUPS_DIR, `${backupId}.json`);
  if (!resolved.startsWith(BACKUPS_DIR + path.sep)) {
    throw new Error('Backup path traversal blocked.');
  }
  return resolved;
}

function computeArchiveContentSha256(doc: BackupArchiveDocument): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(doc.files))
    .digest('hex');
}

function atomicWriteFile(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', ...(mode ? { mode } : {}) });
  fs.renameSync(tmpPath, filePath);
}

export function createBackup(
  label: string,
  createdBy: string,
  backupsDirOverride?: string
): BackupManifest {
  const dir = backupsDirOverride ? path.resolve(backupsDirOverride) : BACKUPS_DIR;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const cleanLabel = (label || 'Manual snapshot').trim().slice(0, 80);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const id = `bkp-${stamp}-${crypto.randomBytes(3).toString('hex')}`;

  const files: BackupArchiveDocument['files'] = {};
  const includedFiles: string[] = [];

  if (fs.existsSync(CONFIG_PATH)) {
    files.omnirunYaml = fs.readFileSync(CONFIG_PATH, 'utf8');
    includedFiles.push('omnirun.yaml');
  }
  if (fs.existsSync(SECURITY_STORE_PATH)) {
    files.securityStoreJson = fs.readFileSync(SECURITY_STORE_PATH, 'utf8');
    includedFiles.push('security/store.json');
  }
  if (fs.existsSync(BENCHMARK_HISTORY_PATH)) {
    files.benchmarkHistoryJson = fs.readFileSync(BENCHMARK_HISTORY_PATH, 'utf8');
    includedFiles.push('benchmarks/history.json');
  }

  const doc: BackupArchiveDocument = {
    manifest: {
      id,
      label: cleanLabel,
      createdAt: new Date().toISOString(),
      createdBy: createdBy || 'system',
      appVersion: APP_VERSION,
      schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
      includedFiles,
    },
    files,
  };

  const sha256 = computeArchiveContentSha256(doc);
  const wrapped = {
    ...doc,
    sha256,
  };
  const payload = JSON.stringify(wrapped, null, 2);

  const target = path.resolve(dir, `${id}.json`);
  if (!target.startsWith(dir + path.sep)) {
    throw new Error('Invalid backup destination path.');
  }
  atomicWriteFile(target, payload, 0o600);
  const stat = fs.statSync(target);

  observability.log('info', 'backup', `Created verified backup ${id} (${includedFiles.join(', ')})`, {
    backupId: id,
    sizeBytes: stat.size,
    createdBy,
  });

  return {
    ...doc.manifest,
    sizeBytes: stat.size,
    sha256,
    verified: true,
  };
}

export function listBackups(backupsDirOverride?: string): BackupManifest[] {
  const dir = backupsDirOverride ? path.resolve(backupsDirOverride) : BACKUPS_DIR;
  if (!fs.existsSync(dir)) return [];

  const entries = fs
    .readdirSync(dir)
    .filter((f) => /^bkp-[a-zA-Z0-9._-]+\.json$/.test(f))
    .sort()
    .reverse();

  const manifests: BackupManifest[] = [];
  for (const filename of entries) {
    const full = path.resolve(dir, filename);
    if (!full.startsWith(dir + path.sep)) continue;
    try {
      const stat = fs.statSync(full);
      const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as BackupArchiveDocument & {
        sha256?: string;
      };
      if (!raw.manifest || !raw.files) continue;
      const computed = computeArchiveContentSha256(raw);
      const verified = typeof raw.sha256 === 'string' && raw.sha256 === computed;
      manifests.push({
        ...raw.manifest,
        sizeBytes: stat.size,
        sha256: raw.sha256 || computed,
        verified,
      });
    } catch {
      // skip unreadable backup file
    }
  }
  return manifests;
}

export function restoreBackup(
  backupId: string,
  actor: string,
  options: {
    backupsDirOverride?: string;
    configPathOverride?: string;
    securityStorePathOverride?: string;
  } = {}
): { restoredFiles: string[]; preRestoreBackupId: string | null } {
  const dir = options.backupsDirOverride ? path.resolve(options.backupsDirOverride) : BACKUPS_DIR;
  if (!/^bkp-[a-zA-Z0-9._-]+$/.test(backupId)) {
    throw new Error('Invalid backup identifier.');
  }
  const target = path.resolve(dir, `${backupId}.json`);
  if (!target.startsWith(dir + path.sep) || !fs.existsSync(target)) {
    throw new Error(`Backup "${backupId}" not found.`);
  }

  const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as BackupArchiveDocument & {
    sha256?: string;
  };
  if (!parsed.manifest || !parsed.files) {
    throw new Error('Backup archive is malformed.');
  }

  const expectedSha = parsed.sha256;
  const actualSha = computeArchiveContentSha256(parsed);
  if (!expectedSha || expectedSha !== actualSha) {
    throw new Error('Backup integrity check failed: SHA-256 mismatch. Restore aborted.');
  }

  if (parsed.files.omnirunYaml) {
    const dryRun = validateConfigDryRun(parsed.files.omnirunYaml);
    if (!dryRun.valid) {
      throw new Error(
        `Backup contains invalid omnirun.yaml (${dryRun.errors.join('; ')}). Restore aborted.`
      );
    }
  }

  // Create a safety pre-restore snapshot first when restoring live paths
  let preRestoreBackupId: string | null = null;
  if (!options.configPathOverride) {
    try {
      const pre = createBackup(`Pre-restore safety before ${backupId}`, actor, dir);
      preRestoreBackupId = pre.id;
    } catch {
      // continue if pre-snapshot could not be taken
    }
  }

  const restoredFiles: string[] = [];
  const cfgPath = options.configPathOverride || CONFIG_PATH;
  const secPath = options.securityStorePathOverride || SECURITY_STORE_PATH;

  if (parsed.files.omnirunYaml) {
    atomicWriteFile(cfgPath, parsed.files.omnirunYaml);
    restoredFiles.push('omnirun.yaml');
    if (!options.configPathOverride) {
      try {
        loadConfig();
      } catch {
        // config already validated above
      }
    }
  }

  if (parsed.files.securityStoreJson) {
    // Validate JSON syntax before restoring security store
    JSON.parse(parsed.files.securityStoreJson);
    atomicWriteFile(secPath, parsed.files.securityStoreJson, 0o600);
    restoredFiles.push('security/store.json');
  }

  if (parsed.files.benchmarkHistoryJson && !options.configPathOverride) {
    JSON.parse(parsed.files.benchmarkHistoryJson);
    atomicWriteFile(BENCHMARK_HISTORY_PATH, parsed.files.benchmarkHistoryJson);
    restoredFiles.push('benchmarks/history.json');
  }

  observability.log('warn', 'backup', `Restored backup ${backupId} by ${actor}`, {
    backupId,
    restoredFiles,
    preRestoreBackupId,
  });

  return { restoredFiles, preRestoreBackupId };
}

export function deleteBackup(backupId: string, backupsDirOverride?: string): boolean {
  const dir = backupsDirOverride ? path.resolve(backupsDirOverride) : BACKUPS_DIR;
  if (!/^bkp-[a-zA-Z0-9._-]+$/.test(backupId)) {
    throw new Error('Invalid backup identifier.');
  }
  const target = backupsDirOverride ? path.resolve(dir, `${backupId}.json`) : getSafeBackupPath(backupId);
  if (!target.startsWith(dir + path.sep)) {
    throw new Error('Backup path traversal blocked.');
  }
  if (!fs.existsSync(target)) return false;
  fs.unlinkSync(target);
  return true;
}

export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

let cachedUpdateCheck: UpdateCheckResult | null = null;

export function getCachedUpdateCheck(): UpdateCheckResult | null {
  return cachedUpdateCheck;
}

export async function checkForUpdates(): Promise<UpdateCheckResult> {
  const manifestUrlRaw = process.env.OMNIRUN_UPDATE_MANIFEST_URL?.trim() || null;
  const releasePubKey = process.env.OMNIRUN_RELEASE_PUBKEY?.trim() || null;
  const checkedAt = new Date().toISOString();

  if (!manifestUrlRaw) {
    const res: UpdateCheckResult = {
      currentVersion: APP_VERSION,
      latestVersion: APP_VERSION,
      updateAvailable: false,
      checkedAt,
      sourceUrl: null,
      signatureStatus: 'unconfigured',
      releaseNotesUrl: null,
      status: 'up-to-date',
      message:
        'Automated update feed is opt-in (offline-first). Set OMNIRUN_UPDATE_MANIFEST_URL to enable signed release checks.',
    };
    cachedUpdateCheck = res;
    return res;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(manifestUrlRaw);
  } catch {
    const res: UpdateCheckResult = {
      currentVersion: APP_VERSION,
      latestVersion: null,
      updateAvailable: false,
      checkedAt,
      sourceUrl: null,
      signatureStatus: 'invalid',
      releaseNotesUrl: null,
      status: 'error',
      message: 'OMNIRUN_UPDATE_MANIFEST_URL is not a valid URL.',
    };
    cachedUpdateCheck = res;
    return res;
  }

  if (parsedUrl.protocol !== 'https:' || !ALLOWED_UPDATE_HOSTS.has(parsedUrl.hostname)) {
    const res: UpdateCheckResult = {
      currentVersion: APP_VERSION,
      latestVersion: null,
      updateAvailable: false,
      checkedAt,
      sourceUrl: parsedUrl.origin,
      signatureStatus: 'invalid',
      releaseNotesUrl: null,
      status: 'error',
      message: `Update manifest host "${parsedUrl.hostname}" is not in the trusted HTTPS release allowlist.`,
    };
    cachedUpdateCheck = res;
    return res;
  }

  try {
    const resp = await fetch(parsedUrl.toString(), {
      headers: { Accept: 'application/json', 'User-Agent': `OmniRun/${APP_VERSION}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} fetching release manifest`);
    }
    const data = (await resp.json()) as {
      version?: string;
      tag_name?: string;
      sha256?: string;
      signature?: string;
      html_url?: string;
      releaseNotesUrl?: string;
    };

    const latestVersion = (data.version || data.tag_name || '').replace(/^v/i, '').trim() || null;
    let signatureStatus: UpdateCheckResult['signatureStatus'] = 'unsigned';

    if (releasePubKey && data.signature && latestVersion) {
      const canonicalPayload = `${latestVersion}:${data.sha256 || ''}`;
      const ok = verifyEd25519Signature(canonicalPayload, data.signature, releasePubKey);
      signatureStatus = ok ? 'verified' : 'invalid';
    } else if (!releasePubKey) {
      signatureStatus = data.signature ? 'unconfigured' : 'unsigned';
    }

    const updateAvailable = Boolean(
      latestVersion &&
        compareSemver(latestVersion, APP_VERSION) > 0 &&
        signatureStatus !== 'invalid'
    );

    const res: UpdateCheckResult = {
      currentVersion: APP_VERSION,
      latestVersion,
      updateAvailable,
      checkedAt,
      sourceUrl: parsedUrl.toString(),
      signatureStatus,
      releaseNotesUrl: data.releaseNotesUrl || data.html_url || null,
      status:
        signatureStatus === 'invalid'
          ? 'error'
          : updateAvailable
          ? 'update-available'
          : 'up-to-date',
      message:
        signatureStatus === 'invalid'
          ? 'Release manifest signature verification failed. Update blocked.'
          : updateAvailable
          ? `OmniRun v${latestVersion} is available (currently v${APP_VERSION}).`
          : `OmniRun v${APP_VERSION} is up to date.`,
    };
    cachedUpdateCheck = res;
    return res;
  } catch (err) {
    const res: UpdateCheckResult = {
      currentVersion: APP_VERSION,
      latestVersion: null,
      updateAvailable: false,
      checkedAt,
      sourceUrl: parsedUrl.toString(),
      signatureStatus: 'unconfigured',
      releaseNotesUrl: null,
      status: 'offline',
      message: err instanceof Error ? err.message : 'Unable to reach release manifest.',
    };
    cachedUpdateCheck = res;
    return res;
  }
}
