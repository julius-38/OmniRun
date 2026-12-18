import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Request } from 'express';
import type {
  ApiKeyScope,
  ApiKeyView,
  AuditLogEntry,
  AuthStatusPayload,
  EncryptedSecretView,
  NetworkPostureInfo,
  SecurityPolicyConfig,
  SecurityRole,
  SecurityUserView,
  TenantUsageSnapshot,
  UserQuotaLimits,
} from '../lib/types';

const OMNIRUN_ROOT_DIR = path.resolve(os.homedir(), '.omnirun');
const SECURITY_DIR = path.resolve(OMNIRUN_ROOT_DIR, 'security');
const TENANTS_DIR = path.resolve(OMNIRUN_ROOT_DIR, 'tenants');
const STORE_FILE = path.resolve(SECURITY_DIR, 'store.json');
const SECRETS_FILE = path.resolve(SECURITY_DIR, 'secrets.enc.json');
const AUDIT_FILE = path.resolve(SECURITY_DIR, 'audit.jsonl');
const MASTER_KEY_FILE = path.resolve(SECURITY_DIR, '.master.key');

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const MAX_AUDIT_RETURN = 250;
const MAX_AUDIT_FILE_LINES = 2000;

export const ALL_API_KEY_SCOPES: ApiKeyScope[] = [
  'inference',
  'tools',
  'models',
  'benchmark',
  'train',
  'build',
  'admin',
];

export const ROLE_HIERARCHY: Record<SecurityRole, number> = {
  viewer: 1,
  member: 2,
  operator: 3,
  admin: 4,
};

export const ROLE_DEFAULT_SCOPES: Record<SecurityRole, ApiKeyScope[]> = {
  viewer: [],
  member: ['inference', 'tools', 'benchmark'],
  operator: ['inference', 'tools', 'models', 'benchmark', 'train', 'build'],
  admin: ['inference', 'tools', 'models', 'benchmark', 'train', 'build', 'admin'],
};

interface StoredUserRecord {
  id: string;
  username: string;
  displayName: string;
  role: SecurityRole;
  passwordHash: string; // scrypt$<saltHex>$<hashHex>
  disabled: boolean;
  allowedModels: string[];
  allowedTools: string[];
  limits: UserQuotaLimits;
  createdAt: string;
  lastLoginAt: string | null;
}

interface StoredApiKeyRecord {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  keyHash: string; // sha256 hex
  scopes: ApiKeyScope[];
  rpmOverride: number | null;
  dailyTokenQuotaOverride: number | null;
  revoked: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

interface SecurityStoreData {
  version: 1;
  users: StoredUserRecord[];
  apiKeys: StoredApiKeyRecord[];
  policy: SecurityPolicyConfig;
}

interface EncryptedSecretRecord {
  name: string;
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
  maskedPreview: string;
  description: string;
  updatedAt: string;
  updatedBy: string;
}

interface SecretsVaultData {
  version: 1;
  secrets: Record<string, EncryptedSecretRecord>;
}

export interface AuthenticatedContext {
  user: StoredUserRecord;
  authMethod: 'session' | 'api_key';
  scopes: ApiKeyScope[];
  apiKey?: StoredApiKeyRecord;
}

function assertInsideDir(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(resolvedBase + path.sep)
  ) {
    throw new Error(`Path escapes allowed directory: ${resolvedBase}`);
  }
  return resolvedTarget;
}

function ensureSecureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeSecureFile(filePath: string, content: string): void {
  ensureSecureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

export function isLoopbackHost(host: string): boolean {
  const clean = host.trim().toLowerCase();
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function sanitizeUsername(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
}

function sanitizeSecretName(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
}

function maskSecretValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 6) return '••••••';
  return `${trimmed.slice(0, 3)}••••••${trimmed.slice(-3)}`;
}

function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = crypto.scryptSync(password, salt, expectedBuf.length);
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function verifyPlaintextTimingSafe(candidate: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function base64UrlEncode(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

function base64UrlDecode(str: string): string {
  return Buffer.from(str, 'base64url').toString('utf8');
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeStringList(raw: unknown, fallback: string[]): string[] {
  if (!Array.isArray(raw)) return fallback;
  const items = raw
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter((v) => v.length > 0 && v.length <= 160);
  return items.length > 0 ? Array.from(new Set(items)) : fallback;
}

function matchesWildcardPattern(value: string, patterns: string[]): boolean {
  if (patterns.includes('*')) return true;
  const lowerVal = value.toLowerCase();
  for (const pat of patterns) {
    const clean = pat.trim().toLowerCase();
    if (!clean) continue;
    if (clean === lowerVal) return true;
    if (clean.endsWith('*')) {
      const prefix = clean.slice(0, -1);
      if (lowerVal.startsWith(prefix)) return true;
    }
  }
  return false;
}

function defaultPolicy(): SecurityPolicyConfig {
  const envOrigins = (process.env.OMNIRUN_CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    corsAllowedOrigins: envOrigins,
    requireAuthOnLoopback: process.env.OMNIRUN_REQUIRE_AUTH !== 'false',
    defaultLimits: {
      rpm: 60,
      maxTokensPerRequest: 4096,
      dailyTokenQuota: 250_000,
    },
  };
}

class SecurityManager {
  private store: SecurityStoreData;
  private vault: SecretsVaultData;
  private sessionSigningKey: Buffer;
  private masterKey: Buffer;
  private masterKeySource: 'env' | 'local-keyfile';
  private bindHost = '127.0.0.1';
  private bindPort = 3000;

  // Per-user sliding window request timestamps (60s window) and daily token buckets
  private rpmBuckets = new Map<string, number[]>();
  private dailyTokenBuckets = new Map<string, { dateUtc: string; tokens: number }>();
  // Login brute-force throttle by IP
  private loginAttempts = new Map<string, number[]>();

  constructor() {
    ensureSecureDir(SECURITY_DIR);
    ensureSecureDir(TENANTS_DIR);

    const envSessionSecret = process.env.OMNIRUN_SESSION_SECRET?.trim();
    this.sessionSigningKey = envSessionSecret
      ? crypto.createHash('sha256').update(envSessionSecret).digest()
      : crypto.randomBytes(32);

    const { key, source } = this.loadOrInitMasterKey();
    this.masterKey = key;
    this.masterKeySource = source;

    this.store = this.loadStore();
    this.vault = this.loadVault();
    this.syncAdminEnvOverride();
  }

  public setNetworkBinding(host: string, port: number): void {
    this.bindHost = host;
    this.bindPort = port;
  }

  private loadOrInitMasterKey(): { key: Buffer; source: 'env' | 'local-keyfile' } {
    const envMaster = process.env.OMNIRUN_MASTER_KEY?.trim();
    if (envMaster) {
      const derived = crypto.scryptSync(envMaster, 'omnirun-vault-salt-v1', 32);
      return { key: derived, source: 'env' };
    }
    const safePath = assertInsideDir(SECURITY_DIR, MASTER_KEY_FILE);
    try {
      if (fs.existsSync(safePath)) {
        const hex = fs.readFileSync(safePath, 'utf8').trim();
        if (/^[a-f0-9]{64}$/i.test(hex)) {
          return { key: Buffer.from(hex, 'hex'), source: 'local-keyfile' };
        }
      }
    } catch {
      // regenerate below
    }
    const generated = crypto.randomBytes(32);
    writeSecureFile(safePath, generated.toString('hex'));
    return { key: generated, source: 'local-keyfile' };
  }

  private loadStore(): SecurityStoreData {
    const safePath = assertInsideDir(SECURITY_DIR, STORE_FILE);
    try {
      if (fs.existsSync(safePath)) {
        const parsed = JSON.parse(fs.readFileSync(safePath, 'utf8')) as Partial<SecurityStoreData>;
        return {
          version: 1,
          users: Array.isArray(parsed.users) ? parsed.users : [],
          apiKeys: Array.isArray(parsed.apiKeys) ? parsed.apiKeys : [],
          policy: {
            ...defaultPolicy(),
            ...(parsed.policy ?? {}),
            defaultLimits: {
              ...defaultPolicy().defaultLimits,
              ...(parsed.policy?.defaultLimits ?? {}),
            },
          },
        };
      }
    } catch {
      // fall back to fresh store
    }
    return {
      version: 1,
      users: [],
      apiKeys: [],
      policy: defaultPolicy(),
    };
  }

  private saveStore(): void {
    const safePath = assertInsideDir(SECURITY_DIR, STORE_FILE);
    writeSecureFile(safePath, JSON.stringify(this.store, null, 2));
  }

  private loadVault(): SecretsVaultData {
    const safePath = assertInsideDir(SECURITY_DIR, SECRETS_FILE);
    try {
      if (fs.existsSync(safePath)) {
        const parsed = JSON.parse(fs.readFileSync(safePath, 'utf8')) as Partial<SecretsVaultData>;
        if (parsed.secrets && typeof parsed.secrets === 'object') {
          return { version: 1, secrets: parsed.secrets };
        }
      }
    } catch {
      // fall back to empty vault
    }
    return { version: 1, secrets: {} };
  }

  private saveVault(): void {
    const safePath = assertInsideDir(SECURITY_DIR, SECRETS_FILE);
    writeSecureFile(safePath, JSON.stringify(this.vault, null, 2));
  }

  private syncAdminEnvOverride(): void {
    const envPass = process.env.OMNIRUN_ADMIN_PASSWORD?.trim();
    if (!envPass) return;
    const envUsername = sanitizeUsername(process.env.OMNIRUN_ADMIN_USERNAME || 'admin') || 'admin';
    const existingAdmin = this.store.users.find((u) => u.role === 'admin');
    if (!existingAdmin) {
      const id = `usr-admin-${crypto.randomBytes(4).toString('hex')}`;
      const record: StoredUserRecord = {
        id,
        username: envUsername,
        displayName: 'Administrator',
        role: 'admin',
        passwordHash: hashPasswordScrypt(envPass),
        disabled: false,
        allowedModels: ['*'],
        allowedTools: ['*'],
        limits: {
          rpm: 120,
          maxTokensPerRequest: 16384,
          dailyTokenQuota: 2_000_000,
        },
        createdAt: new Date().toISOString(),
        lastLoginAt: null,
      };
      this.store.users.push(record);
      this.ensureTenantDir(record.id);
      this.saveStore();
    }
  }

  public isSetupRequired(): boolean {
    const envPass = process.env.OMNIRUN_ADMIN_PASSWORD?.trim();
    if (envPass) return false;
    return !this.store.users.some((u) => u.role === 'admin' && !u.disabled);
  }

  public getNetworkPosture(): NetworkPostureInfo {
    const isLoopback = isLoopbackHost(this.bindHost);
    const authEnforced = !isLoopback || this.store.policy.requireAuthOnLoopback;
    return {
      host: this.bindHost,
      port: this.bindPort,
      isLoopbackOnly: isLoopback,
      authEnforced,
      adminPasswordEnvOverride: Boolean(process.env.OMNIRUN_ADMIN_PASSWORD?.trim()),
      masterKeySource: this.masterKeySource,
    };
  }

  public getPolicy(): SecurityPolicyConfig {
    return {
      corsAllowedOrigins: [...this.store.policy.corsAllowedOrigins],
      requireAuthOnLoopback: this.store.policy.requireAuthOnLoopback,
      defaultLimits: { ...this.store.policy.defaultLimits },
    };
  }

  public updatePolicy(
    patch: Partial<SecurityPolicyConfig>,
    actor: AuthenticatedContext,
    ip: string
  ): SecurityPolicyConfig {
    if (Array.isArray(patch.corsAllowedOrigins)) {
      const cleaned: string[] = [];
      for (const rawOrigin of patch.corsAllowedOrigins) {
        if (typeof rawOrigin !== 'string') continue;
        const trimmed = rawOrigin.trim();
        if (!trimmed || trimmed === '*') {
          throw new Error('Wildcard "*" origins are prohibited. Specify exact http:// or https:// origins.');
        }
        let parsed: URL;
        try {
          parsed = new URL(trimmed);
        } catch {
          throw new Error(`Invalid CORS origin: "${trimmed}"`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`CORS origin must use http:// or https://: "${trimmed}"`);
        }
        cleaned.push(parsed.origin);
      }
      this.store.policy.corsAllowedOrigins = Array.from(new Set(cleaned));
    }
    if (typeof patch.requireAuthOnLoopback === 'boolean') {
      this.store.policy.requireAuthOnLoopback = patch.requireAuthOnLoopback;
    }
    if (patch.defaultLimits && typeof patch.defaultLimits === 'object') {
      this.store.policy.defaultLimits = {
        rpm: clampInt(patch.defaultLimits.rpm, 1, 1000, this.store.policy.defaultLimits.rpm),
        maxTokensPerRequest: clampInt(
          patch.defaultLimits.maxTokensPerRequest,
          64,
          65536,
          this.store.policy.defaultLimits.maxTokensPerRequest
        ),
        dailyTokenQuota: clampInt(
          patch.defaultLimits.dailyTokenQuota,
          1000,
          50_000_000,
          this.store.policy.defaultLimits.dailyTokenQuota
        ),
      };
    }
    this.saveStore();
    this.recordAudit({
      actor,
      action: 'security.policy.update',
      resource: 'security-policy',
      outcome: 'allow',
      ip,
      detail: `corsOrigins=${this.store.policy.corsAllowedOrigins.length}, loopbackAuth=${this.store.policy.requireAuthOnLoopback}`,
    });
    return this.getPolicy();
  }

  public isAllowedCorsOrigin(origin: string | undefined, req: Request): boolean {
    if (!origin) return true; // Non-browser / same-origin requests without Origin header
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return false;
    }
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
      return false;
    }

    // Same-origin check against Host / X-Forwarded-Host
    const forwardedHost = (req.headers['x-forwarded-host'] as string | undefined)
      ?.split(',')[0]
      ?.trim()
      .toLowerCase();
    const directHost = req.headers.host?.trim().toLowerCase();
    const originHost = parsedOrigin.host.toLowerCase();
    if (
      (forwardedHost && originHost === forwardedHost) ||
      (directHost && originHost === directHost)
    ) {
      return true;
    }

    // Explicit env + policy allowlist
    const envOrigins = (process.env.OMNIRUN_CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const allowed = new Set([...envOrigins, ...this.store.policy.corsAllowedOrigins]);
    return allowed.has(parsedOrigin.origin);
  }

  public getTenantDir(userId: string): string {
    const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) throw new Error('Invalid tenant user ID.');
    return assertInsideDir(TENANTS_DIR, path.resolve(TENANTS_DIR, safeId));
  }

  public ensureTenantDir(userId: string): string {
    const dir = this.getTenantDir(userId);
    ensureSecureDir(dir);
    return dir;
  }

  public getTenantThreadsPath(userId: string): string {
    const dir = this.ensureTenantDir(userId);
    return assertInsideDir(dir, path.resolve(dir, 'threads.json'));
  }

  public readTenantThreads(userId: string): unknown[] {
    try {
      const p = this.getTenantThreadsPath(userId);
      if (!fs.existsSync(p)) return [];
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  public writeTenantThreads(userId: string, threads: unknown[]): void {
    const p = this.getTenantThreadsPath(userId);
    writeSecureFile(p, JSON.stringify(threads.slice(0, 50), null, 2));
  }

  public toUserView(user: StoredUserRecord): SecurityUserView {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      disabled: user.disabled,
      allowedModels: [...user.allowedModels],
      allowedTools: [...user.allowedTools],
      limits: { ...user.limits },
      tenantDir: `~/.omnirun/tenants/${user.id}`,
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt,
    };
  }

  private signSessionToken(user: StoredUserRecord): string {
    const payload = {
      sub: user.id,
      usr: user.username,
      role: user.role,
      iat: Date.now(),
      exp: Date.now() + SESSION_TTL_MS,
      jti: crypto.randomBytes(8).toString('hex'),
    };
    const encoded = base64UrlEncode(JSON.stringify(payload));
    const sig = crypto
      .createHmac('sha256', this.sessionSigningKey)
      .update(encoded)
      .digest('base64url');
    return `omr_sess.${encoded}.${sig}`;
  }

  private verifySessionToken(token: string): StoredUserRecord | null {
    if (!token.startsWith('omr_sess.')) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [, encoded, sig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.sessionSigningKey)
      .update(encoded)
      .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }
    try {
      const payload = JSON.parse(base64UrlDecode(encoded)) as {
        sub?: string;
        exp?: number;
      };
      if (!payload.sub || typeof payload.exp !== 'number' || payload.exp < Date.now()) {
        return null;
      }
      const user = this.store.users.find((u) => u.id === payload.sub && !u.disabled);
      return user ?? null;
    } catch {
      return null;
    }
  }

  private checkLoginThrottle(ip: string): void {
    const now = Date.now();
    const windowMs = 60_000;
    const recent = (this.loginAttempts.get(ip) ?? []).filter((ts) => now - ts < windowMs);
    if (recent.length >= 12) {
      throw new Error('Too many authentication attempts. Please wait 60 seconds and try again.');
    }
    recent.push(now);
    this.loginAttempts.set(ip, recent);
  }

  public claimFirstAdmin(params: {
    username: string;
    password: string;
    displayName?: string;
    ip: string;
  }): { token: string; user: SecurityUserView } {
    this.checkLoginThrottle(params.ip);
    if (!this.isSetupRequired()) {
      throw new Error('Admin account is already initialized. Sign in with existing credentials.');
    }
    const username = sanitizeUsername(params.username || 'admin');
    if (username.length < 3 || username.length > 32) {
      throw new Error('Username must be 3–32 characters (letters, numbers, ., _, -).');
    }
    const password = params.password || '';
    if (password.length < 8) {
      throw new Error('Admin password must be at least 8 characters long.');
    }

    const record: StoredUserRecord = {
      id: `usr-admin-${crypto.randomBytes(4).toString('hex')}`,
      username,
      displayName: (params.displayName || username).trim().slice(0, 64),
      role: 'admin',
      passwordHash: hashPasswordScrypt(password),
      disabled: false,
      allowedModels: ['*'],
      allowedTools: ['*'],
      limits: {
        rpm: 120,
        maxTokensPerRequest: 16384,
        dailyTokenQuota: 2_000_000,
      },
      createdAt: new Date().toISOString(),
      lastLoginAt: new Date().toISOString(),
    };
    this.store.users.push(record);
    this.ensureTenantDir(record.id);
    this.saveStore();

    const token = this.signSessionToken(record);
    this.recordAudit({
      actor: { user: record, authMethod: 'session', scopes: ROLE_DEFAULT_SCOPES.admin },
      action: 'auth.admin.setup',
      resource: `user:${record.username}`,
      outcome: 'allow',
      ip: params.ip,
      detail: 'First-run admin account claimed',
    });
    return { token, user: this.toUserView(record) };
  }

  public loginWithPassword(params: {
    username: string;
    password: string;
    ip: string;
  }): { token: string; user: SecurityUserView } {
    this.checkLoginThrottle(params.ip);
    this.syncAdminEnvOverride();

    const username = sanitizeUsername(params.username || '');
    const password = params.password || '';
    const user = this.store.users.find((u) => u.username === username);

    if (!user || user.disabled) {
      this.recordAudit({
        actor: null,
        action: 'auth.login',
        resource: `user:${username || 'unknown'}`,
        outcome: 'deny',
        ip: params.ip,
        detail: 'Invalid credentials or disabled account',
      });
      throw new Error('Invalid username or password.');
    }

    const envAdminPass = process.env.OMNIRUN_ADMIN_PASSWORD?.trim();
    const envAdminUser = sanitizeUsername(process.env.OMNIRUN_ADMIN_USERNAME || 'admin') || 'admin';
    let valid = false;
    if (envAdminPass && user.role === 'admin' && user.username === envAdminUser) {
      // Configured env password always overrides any claimed fallback hash
      valid = verifyPlaintextTimingSafe(password, envAdminPass);
    } else {
      valid = verifyPasswordScrypt(password, user.passwordHash);
    }

    if (!valid) {
      this.recordAudit({
        actor: null,
        action: 'auth.login',
        resource: `user:${user.username}`,
        outcome: 'deny',
        ip: params.ip,
        detail: 'Password verification failed',
      });
      throw new Error('Invalid username or password.');
    }

    user.lastLoginAt = new Date().toISOString();
    this.ensureTenantDir(user.id);
    this.saveStore();

    const token = this.signSessionToken(user);
    this.recordAudit({
      actor: { user, authMethod: 'session', scopes: ROLE_DEFAULT_SCOPES[user.role] },
      action: 'auth.login',
      resource: `user:${user.username}`,
      outcome: 'allow',
      ip: params.ip,
    });

    return { token, user: this.toUserView(user) };
  }

  public authenticateRequest(req: Request): AuthenticatedContext | null {
    const authHeader = req.headers.authorization;
    const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';

    let bearer = '';
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
      bearer = authHeader.slice(7).trim();
    } else if (xApiKey) {
      bearer = xApiKey;
    }

    if (!bearer) return null;

    if (bearer.startsWith('omr_sess.')) {
      const user = this.verifySessionToken(bearer);
      if (!user) return null;
      return {
        user,
        authMethod: 'session',
        scopes: [...ROLE_DEFAULT_SCOPES[user.role]],
      };
    }

    if (bearer.startsWith('sk-omnirun-')) {
      const keyHash = sha256Hex(bearer);
      const record = this.store.apiKeys.find((k) => {
        if (k.revoked) return false;
        const a = Buffer.from(k.keyHash, 'hex');
        const b = Buffer.from(keyHash, 'hex');
        return a.length === b.length && crypto.timingSafeEqual(a, b);
      });
      if (!record) return null;
      if (record.expiresAt && new Date(record.expiresAt).getTime() < Date.now()) {
        return null;
      }
      const user = this.store.users.find((u) => u.id === record.userId && !u.disabled);
      if (!user) return null;
      record.lastUsedAt = new Date().toISOString();
      // Intersect key scopes with role's maximum allowed scopes
      const roleMax = new Set(ROLE_DEFAULT_SCOPES[user.role]);
      const effectiveScopes = record.scopes.filter((s) => roleMax.has(s));
      return {
        user,
        authMethod: 'api_key',
        scopes: effectiveScopes,
        apiKey: record,
      };
    }

    return null;
  }

  public getAuthStatus(req: Request): AuthStatusPayload {
    const ctx = this.authenticateRequest(req);
    return {
      setupRequired: this.isSetupRequired(),
      authenticated: Boolean(ctx),
      user: ctx ? this.toUserView(ctx.user) : null,
      authMethod: ctx ? ctx.authMethod : null,
      usage: ctx ? this.getUsageSnapshot(ctx) : null,
      network: this.getNetworkPosture(),
      policy: this.getPolicy(),
    };
  }

  public hasRole(ctx: AuthenticatedContext, minRole: SecurityRole): boolean {
    return ROLE_HIERARCHY[ctx.user.role] >= ROLE_HIERARCHY[minRole];
  }

  public hasScope(ctx: AuthenticatedContext, scope: ApiKeyScope): boolean {
    if (ctx.user.role === 'admin' && ctx.authMethod === 'session') return true;
    return ctx.scopes.includes(scope);
  }

  public canAccessModel(ctx: AuthenticatedContext, modelId: string): boolean {
    if (ctx.user.role === 'viewer') return false;
    if (!this.hasScope(ctx, 'inference')) return false;
    if (modelId === 'auto') return ctx.user.allowedModels.length > 0;
    return matchesWildcardPattern(modelId, ctx.user.allowedModels);
  }

  public canExecuteTool(ctx: AuthenticatedContext, toolId: string): boolean {
    if (ctx.user.role === 'viewer') return false;
    if (!this.hasScope(ctx, 'tools')) return false;
    return matchesWildcardPattern(toolId, ctx.user.allowedTools);
  }

  public getUsageSnapshot(ctx: AuthenticatedContext): TenantUsageSnapshot {
    const now = Date.now();
    const today = todayUtc();
    const rpmLimit = ctx.apiKey?.rpmOverride ?? ctx.user.limits.rpm;
    const dailyTokenQuota =
      ctx.apiKey?.dailyTokenQuotaOverride ?? ctx.user.limits.dailyTokenQuota;

    const recent = (this.rpmBuckets.get(ctx.user.id) ?? []).filter((ts) => now - ts < 60_000);
    this.rpmBuckets.set(ctx.user.id, recent);

    const daily = this.dailyTokenBuckets.get(ctx.user.id);
    const tokensUsedToday = daily && daily.dateUtc === today ? daily.tokens : 0;

    return {
      userId: ctx.user.id,
      dateUtc: today,
      tokensUsedToday,
      dailyTokenQuota,
      requestsLastMinute: recent.length,
      rpmLimit,
      maxTokensPerRequest: ctx.user.limits.maxTokensPerRequest,
    };
  }

  public enforceRateAndQuota(
    ctx: AuthenticatedContext,
    requestedMaxTokens?: number
  ): {
    allowed: boolean;
    statusCode?: number;
    retryAfterSec?: number;
    error?: string;
    effectiveMaxTokens: number;
  } {
    const snap = this.getUsageSnapshot(ctx);

    if (snap.requestsLastMinute >= snap.rpmLimit) {
      const timestamps = this.rpmBuckets.get(ctx.user.id) ?? [];
      const oldest = timestamps[0] ?? Date.now();
      const retryAfterSec = Math.max(1, Math.ceil((60_000 - (Date.now() - oldest)) / 1000));
      return {
        allowed: false,
        statusCode: 429,
        retryAfterSec,
        error: `Rate limit exceeded (${snap.rpmLimit} requests/min for user "${ctx.user.username}"). Retry in ${retryAfterSec}s.`,
        effectiveMaxTokens: snap.maxTokensPerRequest,
      };
    }

    if (snap.tokensUsedToday >= snap.dailyTokenQuota) {
      return {
        allowed: false,
        statusCode: 429,
        retryAfterSec: 3600,
        error: `Daily token quota exhausted (${snap.tokensUsedToday.toLocaleString()} / ${snap.dailyTokenQuota.toLocaleString()} tokens).`,
        effectiveMaxTokens: snap.maxTokensPerRequest,
      };
    }

    const remainingQuota = Math.max(16, snap.dailyTokenQuota - snap.tokensUsedToday);
    const cap = Math.min(snap.maxTokensPerRequest, remainingQuota);
    const effectiveMaxTokens =
      typeof requestedMaxTokens === 'number' && Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0
        ? Math.min(Math.round(requestedMaxTokens), cap)
        : cap;

    const timestamps = this.rpmBuckets.get(ctx.user.id) ?? [];
    timestamps.push(Date.now());
    this.rpmBuckets.set(ctx.user.id, timestamps);

    return {
      allowed: true,
      effectiveMaxTokens,
    };
  }

  public recordTokenUsage(userId: string, tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    const today = todayUtc();
    const existing = this.dailyTokenBuckets.get(userId);
    const nextTokens =
      existing && existing.dateUtc === today ? existing.tokens + Math.round(tokens) : Math.round(tokens);
    this.dailyTokenBuckets.set(userId, { dateUtc: today, tokens: nextTokens });
  }

  // --- User Management (Admin) ---
  public listUsers(): SecurityUserView[] {
    return this.store.users.map((u) => this.toUserView(u));
  }

  public createUser(
    input: {
      username: string;
      displayName?: string;
      password: string;
      role?: SecurityRole;
      allowedModels?: string[];
      allowedTools?: string[];
      limits?: Partial<UserQuotaLimits>;
    },
    actor: AuthenticatedContext,
    ip: string
  ): SecurityUserView {
    const username = sanitizeUsername(input.username || '');
    if (username.length < 3 || username.length > 32) {
      throw new Error('Username must be 3–32 characters (letters, numbers, ., _, -).');
    }
    if (this.store.users.some((u) => u.username === username)) {
      throw new Error(`User "${username}" already exists.`);
    }
    if (!input.password || input.password.length < 8) {
      throw new Error('Password must be at least 8 characters long.');
    }
    const role: SecurityRole =
      input.role && ['admin', 'operator', 'member', 'viewer'].includes(input.role)
        ? input.role
        : 'member';

    const defaults = this.store.policy.defaultLimits;
    const record: StoredUserRecord = {
      id: `usr-${crypto.randomBytes(5).toString('hex')}`,
      username,
      displayName: (input.displayName || username).trim().slice(0, 64),
      role,
      passwordHash: hashPasswordScrypt(input.password),
      disabled: false,
      allowedModels: normalizeStringList(input.allowedModels, ['*']),
      allowedTools: normalizeStringList(input.allowedTools, role === 'viewer' ? [] : ['*']),
      limits: {
        rpm: clampInt(input.limits?.rpm, 1, 1000, defaults.rpm),
        maxTokensPerRequest: clampInt(
          input.limits?.maxTokensPerRequest,
          64,
          65536,
          defaults.maxTokensPerRequest
        ),
        dailyTokenQuota: clampInt(
          input.limits?.dailyTokenQuota,
          1000,
          50_000_000,
          defaults.dailyTokenQuota
        ),
      },
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
    };

    this.store.users.push(record);
    this.ensureTenantDir(record.id);
    this.saveStore();

    this.recordAudit({
      actor,
      action: 'users.create',
      resource: `user:${record.username}`,
      outcome: 'allow',
      ip,
      detail: `role=${record.role}`,
    });

    return this.toUserView(record);
  }

  public updateUser(
    userId: string,
    patch: {
      displayName?: string;
      role?: SecurityRole;
      disabled?: boolean;
      password?: string;
      allowedModels?: string[];
      allowedTools?: string[];
      limits?: Partial<UserQuotaLimits>;
    },
    actor: AuthenticatedContext,
    ip: string
  ): SecurityUserView {
    const user = this.store.users.find((u) => u.id === userId);
    if (!user) throw new Error('User not found.');

    // Protect against locking out the last active admin
    const activeAdmins = this.store.users.filter((u) => u.role === 'admin' && !u.disabled);
    const demotingLastAdmin =
      user.role === 'admin' &&
      activeAdmins.length <= 1 &&
      ((patch.role && patch.role !== 'admin') || patch.disabled === true);
    if (demotingLastAdmin) {
      throw new Error('Cannot disable or demote the last active administrator.');
    }

    if (typeof patch.displayName === 'string' && patch.displayName.trim()) {
      user.displayName = patch.displayName.trim().slice(0, 64);
    }
    if (patch.role && ['admin', 'operator', 'member', 'viewer'].includes(patch.role)) {
      user.role = patch.role;
    }
    if (typeof patch.disabled === 'boolean') {
      user.disabled = patch.disabled;
    }
    if (typeof patch.password === 'string' && patch.password.length > 0) {
      if (patch.password.length < 8) {
        throw new Error('New password must be at least 8 characters long.');
      }
      user.passwordHash = hashPasswordScrypt(patch.password);
    }
    if (Array.isArray(patch.allowedModels)) {
      user.allowedModels = normalizeStringList(patch.allowedModels, []);
    }
    if (Array.isArray(patch.allowedTools)) {
      user.allowedTools = normalizeStringList(patch.allowedTools, []);
    }
    if (patch.limits && typeof patch.limits === 'object') {
      user.limits = {
        rpm: clampInt(patch.limits.rpm, 1, 1000, user.limits.rpm),
        maxTokensPerRequest: clampInt(
          patch.limits.maxTokensPerRequest,
          64,
          65536,
          user.limits.maxTokensPerRequest
        ),
        dailyTokenQuota: clampInt(
          patch.limits.dailyTokenQuota,
          1000,
          50_000_000,
          user.limits.dailyTokenQuota
        ),
      };
    }

    this.saveStore();
    this.recordAudit({
      actor,
      action: 'users.update',
      resource: `user:${user.username}`,
      outcome: 'allow',
      ip,
      detail: `role=${user.role}, disabled=${user.disabled}`,
    });

    return this.toUserView(user);
  }

  public deleteUser(userId: string, actor: AuthenticatedContext, ip: string): void {
    const idx = this.store.users.findIndex((u) => u.id === userId);
    if (idx === -1) throw new Error('User not found.');
    const target = this.store.users[idx];
    if (target.id === actor.user.id) {
      throw new Error('You cannot delete your own active account.');
    }
    const activeAdmins = this.store.users.filter((u) => u.role === 'admin' && !u.disabled);
    if (target.role === 'admin' && activeAdmins.length <= 1) {
      throw new Error('Cannot delete the last active administrator.');
    }

    this.store.users.splice(idx, 1);
    this.store.apiKeys = this.store.apiKeys.filter((k) => k.userId !== userId);
    this.saveStore();

    this.recordAudit({
      actor,
      action: 'users.delete',
      resource: `user:${target.username}`,
      outcome: 'allow',
      ip,
    });
  }

  // --- API Keys ---
  public listApiKeys(actor: AuthenticatedContext): ApiKeyView[] {
    const isAdmin = actor.user.role === 'admin';
    const userMap = new Map(this.store.users.map((u) => [u.id, u.username]));
    return this.store.apiKeys
      .filter((k) => isAdmin || k.userId === actor.user.id)
      .map((k) => ({
        id: k.id,
        userId: k.userId,
        username: userMap.get(k.userId) ?? 'unknown',
        name: k.name,
        prefix: k.prefix,
        scopes: [...k.scopes],
        rpmOverride: k.rpmOverride,
        dailyTokenQuotaOverride: k.dailyTokenQuotaOverride,
        revoked: k.revoked,
        createdAt: k.createdAt,
        lastUsedAt: k.lastUsedAt,
        expiresAt: k.expiresAt,
      }));
  }

  public createApiKey(
    input: {
      name: string;
      targetUserId?: string;
      scopes?: ApiKeyScope[];
      expiresInDays?: number | null;
      rpmOverride?: number | null;
      dailyTokenQuotaOverride?: number | null;
    },
    actor: AuthenticatedContext,
    ip: string
  ): { apiKey: ApiKeyView; plaintextKey: string } {
    if (actor.user.role === 'viewer') {
      throw new Error('Viewers cannot create API keys.');
    }
    const targetUser =
      input.targetUserId && actor.user.role === 'admin'
        ? this.store.users.find((u) => u.id === input.targetUserId)
        : actor.user;
    if (!targetUser || targetUser.disabled) {
      throw new Error('Target user not found or disabled.');
    }

    const name = (input.name || 'API Key').trim().slice(0, 64);
    const maxAllowed = new Set(ROLE_DEFAULT_SCOPES[targetUser.role]);
    const requestedScopes =
      Array.isArray(input.scopes) && input.scopes.length > 0
        ? input.scopes.filter((s): s is ApiKeyScope => ALL_API_KEY_SCOPES.includes(s) && maxAllowed.has(s))
        : [...ROLE_DEFAULT_SCOPES[targetUser.role]];

    if (requestedScopes.length === 0) {
      throw new Error('Select at least one scope permitted for this role.');
    }

    const rawSecret = `sk-omnirun-${crypto.randomBytes(24).toString('base64url')}`;
    const prefix = `${rawSecret.slice(0, 16)}...${rawSecret.slice(-4)}`;
    const expiresAt =
      typeof input.expiresInDays === 'number' && input.expiresInDays > 0
        ? new Date(Date.now() + Math.min(365, input.expiresInDays) * 86_400_000).toISOString()
        : null;

    const record: StoredApiKeyRecord = {
      id: `key-${crypto.randomBytes(5).toString('hex')}`,
      userId: targetUser.id,
      name,
      prefix,
      keyHash: sha256Hex(rawSecret),
      scopes: requestedScopes,
      rpmOverride:
        input.rpmOverride !== undefined && input.rpmOverride !== null
          ? clampInt(input.rpmOverride, 1, 1000, targetUser.limits.rpm)
          : null,
      dailyTokenQuotaOverride:
        input.dailyTokenQuotaOverride !== undefined && input.dailyTokenQuotaOverride !== null
          ? clampInt(input.dailyTokenQuotaOverride, 1000, 50_000_000, targetUser.limits.dailyTokenQuota)
          : null,
      revoked: false,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      expiresAt,
    };

    this.store.apiKeys.unshift(record);
    this.saveStore();

    this.recordAudit({
      actor,
      action: 'apikey.create',
      resource: `key:${record.id}`,
      outcome: 'allow',
      ip,
      detail: `owner=${targetUser.username}, scopes=${requestedScopes.join(',')}`,
    });

    return {
      plaintextKey: rawSecret,
      apiKey: {
        id: record.id,
        userId: record.userId,
        username: targetUser.username,
        name: record.name,
        prefix: record.prefix,
        scopes: [...record.scopes],
        rpmOverride: record.rpmOverride,
        dailyTokenQuotaOverride: record.dailyTokenQuotaOverride,
        revoked: false,
        createdAt: record.createdAt,
        lastUsedAt: null,
        expiresAt: record.expiresAt,
      },
    };
  }

  public revokeApiKey(keyId: string, actor: AuthenticatedContext, ip: string): void {
    const key = this.store.apiKeys.find((k) => k.id === keyId);
    if (!key) throw new Error('API key not found.');
    if (actor.user.role !== 'admin' && key.userId !== actor.user.id) {
      throw new Error('You do not have permission to revoke this API key.');
    }
    key.revoked = true;
    this.saveStore();
    this.recordAudit({
      actor,
      action: 'apikey.revoke',
      resource: `key:${key.id}`,
      outcome: 'allow',
      ip,
    });
  }

  // --- AES-256-GCM Encrypted Secrets Vault ---
  public listSecrets(): EncryptedSecretView[] {
    return Object.values(this.vault.secrets)
      .map((s) => ({
        name: s.name,
        maskedPreview: s.maskedPreview,
        description: s.description,
        updatedAt: s.updatedAt,
        updatedBy: s.updatedBy,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  public setEncryptedSecret(
    input: { name: string; value: string; description?: string },
    actor: AuthenticatedContext,
    ip: string
  ): EncryptedSecretView {
    const name = sanitizeSecretName(input.name || '');
    if (name.length < 2 || name.length > 64) {
      throw new Error('Secret name must be 2–64 characters (A–Z, 0–9, _).');
    }
    const value = typeof input.value === 'string' ? input.value.trim() : '';
    if (!value) {
      throw new Error('Secret value cannot be empty.');
    }

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, iv);
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    const record: EncryptedSecretRecord = {
      name,
      ivHex: iv.toString('hex'),
      tagHex: tag.toString('hex'),
      ciphertextHex: ciphertext.toString('hex'),
      maskedPreview: maskSecretValue(value),
      description: (input.description || '').trim().slice(0, 140),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.user.username,
    };

    this.vault.secrets[name] = record;
    this.saveVault();

    this.recordAudit({
      actor,
      action: 'secrets.set',
      resource: `secret:${name}`,
      outcome: 'allow',
      ip,
    });

    return {
      name: record.name,
      maskedPreview: record.maskedPreview,
      description: record.description,
      updatedAt: record.updatedAt,
      updatedBy: record.updatedBy,
    };
  }

  public deleteEncryptedSecret(nameRaw: string, actor: AuthenticatedContext, ip: string): void {
    const name = sanitizeSecretName(nameRaw || '');
    if (!this.vault.secrets[name]) {
      throw new Error(`Secret "${name}" not found.`);
    }
    delete this.vault.secrets[name];
    this.saveVault();
    this.recordAudit({
      actor,
      action: 'secrets.delete',
      resource: `secret:${name}`,
      outcome: 'allow',
      ip,
    });
  }

  public getDecryptedSecret(nameRaw: string): string | null {
    const name = sanitizeSecretName(nameRaw || '');
    const record = this.vault.secrets[name];
    if (!record) return null;
    try {
      const iv = Buffer.from(record.ivHex, 'hex');
      const tag = Buffer.from(record.tagHex, 'hex');
      const ciphertext = Buffer.from(record.ciphertextHex, 'hex');
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.masterKey, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      return plain || null;
    } catch {
      return null;
    }
  }

  /**
   * Resolves a server secret by checking process.env first, then falling back
   * to the AES-256-GCM encrypted secrets vault. Never exposed to the browser.
   */
  public resolveServerSecret(envVarName: string): string | null {
    const fromEnv = process.env[envVarName]?.trim();
    if (fromEnv) return fromEnv;
    return this.getDecryptedSecret(envVarName);
  }

  // --- Audit Log ---
  public recordAudit(entry: {
    actor: AuthenticatedContext | null;
    action: string;
    resource: string;
    outcome: 'allow' | 'deny' | 'error';
    ip: string;
    detail?: string;
  }): void {
    const record: AuditLogEntry = {
      id: `aud-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      actorId: entry.actor?.user.id ?? null,
      actorUsername: entry.actor?.user.username ?? 'anonymous',
      actorRole: entry.actor?.user.role ?? 'anonymous',
      authMethod: entry.actor?.authMethod ?? 'anonymous',
      action: entry.action,
      resource: entry.resource,
      outcome: entry.outcome,
      ip: entry.ip || 'unknown',
      ...(entry.detail ? { detail: entry.detail.slice(0, 240) } : {}),
    };

    try {
      ensureSecureDir(SECURITY_DIR);
      const safePath = assertInsideDir(SECURITY_DIR, AUDIT_FILE);
      fs.appendFileSync(safePath, JSON.stringify(record) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // ignore disk audit write failure
    }
  }

  public readAuditLogs(options?: {
    limit?: number;
    actor?: string;
    action?: string;
    outcome?: string;
  }): AuditLogEntry[] {
    const safePath = assertInsideDir(SECURITY_DIR, AUDIT_FILE);
    if (!fs.existsSync(safePath)) return [];
    try {
      const lines = fs
        .readFileSync(safePath, 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0);
      if (lines.length > MAX_AUDIT_FILE_LINES) {
        const trimmed = lines.slice(-MAX_AUDIT_FILE_LINES);
        writeSecureFile(safePath, trimmed.join('\n') + '\n');
      }
      const parsed: AuditLogEntry[] = [];
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const item = JSON.parse(lines[i]) as AuditLogEntry;
          if (options?.actor) {
            const q = options.actor.toLowerCase();
            if (!item.actorUsername.toLowerCase().includes(q)) continue;
          }
          if (options?.action) {
            const q = options.action.toLowerCase();
            if (!item.action.toLowerCase().includes(q) && !item.resource.toLowerCase().includes(q)) {
              continue;
            }
          }
          if (options?.outcome && options.outcome !== 'all' && item.outcome !== options.outcome) {
            continue;
          }
          parsed.push(item);
          if (parsed.length >= Math.min(MAX_AUDIT_RETURN, options?.limit ?? 120)) {
            break;
          }
        } catch {
          // skip malformed line
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }
}

export const securityManager = new SecurityManager();

export function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}
