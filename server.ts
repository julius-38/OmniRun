import crypto from 'node:crypto';
import fs from 'node:fs';
import express, { type NextFunction, type Request, type Response } from 'express';
import next from 'next';
import type {
  ApiKeyScope,
  OpsOverviewPayload,
  RagChunkingMode,
  RagRetrievalMode,
  SecurityRole,
  UserQuotaLimits,
} from './lib/types';
import { benchmarkManager, BENCHMARK_PROMPTS } from './server/benchmarkManager';
import {
  ensureConfigExists,
  loadConfig,
  migrateConfigSchema,
  saveConfigFromYaml,
  saveConfigObject,
  validateConfigDryRun,
} from './server/config';
import { detectHardwareMatrix } from './server/hardwareMatrix';
import { listHuggingFaceRepoGgufFiles, searchHuggingFaceGgufRepos } from './server/hfSearch';
import { DownloadCancelledError, llamaManager } from './server/llamaManager';
import { mergeManager } from './server/mergeManager';
import { APP_VERSION, observability } from './server/observability';
import { scanOllamaModels } from './server/ollamaScanner';
import {
  checkForUpdates,
  createBackup,
  deleteBackup,
  getCachedUpdateCheck,
  listBackups,
  restoreBackup,
} from './server/opsManager';
import { ragManager } from './server/ragManager';
import { createOpenAIRouter, isCloudAvailable } from './server/router';
import { scratchManager } from './server/scratchManager';
import {
  type AuthenticatedContext,
  getClientIp,
  securityManager,
} from './server/securityManager';
import { buildTelemetryPayload, initStartupHardwareProfile } from './server/telemetry';
import {
  executeOpenTool,
  getToolsRegistryPayload,
  resolveSafeScreenshotPath,
} from './server/tools';
import { trainManager } from './server/trainManager';
import { synthesizeSpeechWithGemini, transcribeAudioWithGemini } from './server/voice';

type AuthedRequest = Request & { omnirunAuth?: AuthenticatedContext };

function extractMultipartFile(
  contentTypeHeader: string | undefined,
  rawBody: Buffer
): { filename: string; content: string } | null {
  if (!contentTypeHeader) return null;
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentTypeHeader);
  const boundary = match?.[1] || match?.[2];
  if (!boundary) return null;

  const boundaryBuf = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');
  let offset = rawBody.indexOf(boundaryBuf);
  while (offset !== -1) {
    const partStart = offset + boundaryBuf.length;
    if (rawBody.subarray(partStart, partStart + 2).equals(Buffer.from('--'))) {
      break;
    }
    const contentStart = rawBody.subarray(partStart, partStart + 2).equals(Buffer.from('\r\n'))
      ? partStart + 2
      : partStart;
    const nextBoundary = rawBody.indexOf(boundaryBuf, contentStart);
    if (nextBoundary === -1) break;

    const partBuf = rawBody.subarray(contentStart, nextBoundary);
    const sepIdx = partBuf.indexOf(headerSep);
    if (sepIdx !== -1) {
      const headersText = partBuf.subarray(0, sepIdx).toString('utf8');
      const dispositionLine = headersText
        .split('\r\n')
        .find((line) => /^content-disposition:/i.test(line));
      if (dispositionLine) {
        const nameMatch = /(?:^|[;\s])name="([^"]+)"/i.exec(dispositionLine);
        const filenameMatch = /(?:^|[;\s])filename="([^"]*)"/i.exec(dispositionLine);
        if (filenameMatch || nameMatch?.[1] === 'file') {
          let bodySlice = partBuf.subarray(sepIdx + 4);
          if (
            bodySlice.length >= 2 &&
            bodySlice.subarray(bodySlice.length - 2).equals(Buffer.from('\r\n'))
          ) {
            bodySlice = bodySlice.subarray(0, bodySlice.length - 2);
          }
          return {
            filename: filenameMatch?.[1] || 'dataset.jsonl',
            content: bodySlice.toString('utf8'),
          };
        }
      }
    }
    offset = nextBoundary;
  }
  return null;
}

function extractMultipartFiles(
  contentTypeHeader: string | undefined,
  rawBody: Buffer
): Array<{ filename: string; content: string }> {
  const results: Array<{ filename: string; content: string }> = [];
  if (!contentTypeHeader) return results;
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentTypeHeader);
  const boundary = match?.[1] || match?.[2];
  if (!boundary) return results;

  const boundaryBuf = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');
  let offset = rawBody.indexOf(boundaryBuf);
  while (offset !== -1) {
    const partStart = offset + boundaryBuf.length;
    if (rawBody.subarray(partStart, partStart + 2).equals(Buffer.from('--'))) {
      break;
    }
    const contentStart = rawBody.subarray(partStart, partStart + 2).equals(Buffer.from('\r\n'))
      ? partStart + 2
      : partStart;
    const nextBoundary = rawBody.indexOf(boundaryBuf, contentStart);
    if (nextBoundary === -1) break;

    const partBuf = rawBody.subarray(contentStart, nextBoundary);
    const sepIdx = partBuf.indexOf(headerSep);
    if (sepIdx !== -1) {
      const headersText = partBuf.subarray(0, sepIdx).toString('utf8');
      const dispositionLine = headersText
        .split('\r\n')
        .find((line) => /^content-disposition:/i.test(line));
      if (dispositionLine) {
        const filenameMatch = /(?:^|[;\s])filename="([^"]*)"/i.exec(dispositionLine);
        if (filenameMatch?.[1]) {
          let bodySlice = partBuf.subarray(sepIdx + 4);
          if (
            bodySlice.length >= 2 &&
            bodySlice.subarray(bodySlice.length - 2).equals(Buffer.from('\r\n'))
          ) {
            bodySlice = bodySlice.subarray(0, bodySlice.length - 2);
          }
          results.push({
            filename: filenameMatch[1],
            content: bodySlice.toString('utf8'),
          });
        }
      }
    }
    offset = nextBoundary;
  }
  return results;
}

const dev = !process.argv.includes('--prod') && process.env.NODE_ENV !== 'production';
const explicitHost = process.env.HOST?.trim();
const isManagedContainer = Boolean(process.env.K_SERVICE || process.env.APP_URL);
const host = explicitHost || (isManagedContainer ? '0.0.0.0' : '127.0.0.1');
const port = Number(process.env.PORT || 3000);

function getAuthCtx(req: Request): AuthenticatedContext | null {
  return (req as AuthedRequest).omnirunAuth ?? null;
}

function requireAuthStrict(req: Request, res: Response): AuthenticatedContext | null {
  const ctx = getAuthCtx(req);
  if (!ctx) {
    res.status(401).json({
      error: 'Authentication required. Sign in with an account or valid API key.',
    });
    return null;
  }
  return ctx;
}

function requireAccess(
  req: Request,
  res: Response,
  opts: {
    minRole?: SecurityRole;
    scope?: ApiKeyScope;
    action: string;
    resource: string;
    alwaysRequireAuth?: boolean;
  }
): boolean {
  const ctx = getAuthCtx(req);
  const ip = getClientIp(req);
  if (!ctx) {
    if (opts.alwaysRequireAuth || securityManager.getNetworkPosture().authEnforced) {
      res.status(401).json({
        error: 'Authentication required for this operation.',
      });
      return false;
    }
    return true;
  }
  if (opts.minRole && !securityManager.hasRole(ctx, opts.minRole)) {
    securityManager.recordAudit({
      actor: ctx,
      action: opts.action,
      resource: opts.resource,
      outcome: 'deny',
      ip,
      detail: `Requires role >= ${opts.minRole} (current: ${ctx.user.role})`,
    });
    res.status(403).json({
      error: `Insufficient role: "${opts.minRole}" or higher is required.`,
    });
    return false;
  }
  if (opts.scope && !securityManager.hasScope(ctx, opts.scope)) {
    securityManager.recordAudit({
      actor: ctx,
      action: opts.action,
      resource: opts.resource,
      outcome: 'deny',
      ip,
      detail: `Missing API key scope "${opts.scope}"`,
    });
    res.status(403).json({
      error: `Missing required API scope: "${opts.scope}".`,
    });
    return false;
  }
  return true;
}

async function bootstrap(): Promise<void> {
  observability.installCrashHooks();
  securityManager.setNetworkBinding(host, port);
  ensureConfigExists();
  loadConfig();
  llamaManager.refreshDetection();
  await initStartupHardwareProfile();
  scanOllamaModels(llamaManager.runtimeMode);

  const nextApp = next({ dev });
  const handle = nextApp.getRequestHandler();
  await nextApp.prepare();

  const app = express();
  app.set('trust proxy', 1);

  // Baseline security headers, request correlation IDs, tracing, metrics & drain guard
  app.use((req: Request, res: Response, nextFn: NextFunction) => {
    const incomingId =
      typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
        ? req.headers['x-request-id'].trim().slice(0, 64)
        : crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    res.setHeader('X-Request-Id', incomingId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=()');
    if (req.path.startsWith('/api/') || req.path.startsWith('/v1/')) {
      res.setHeader('Cache-Control', 'no-store');
    }

    const isProbe = req.path === '/api/healthz' || req.path === '/api/readyz';
    if (observability.isDraining() && !isProbe && (req.path.startsWith('/api/') || req.path.startsWith('/v1/'))) {
      res.setHeader('Connection', 'close');
      res.setHeader('Retry-After', '5');
      res.status(503).json({
        error: 'Server is draining in-flight requests for graceful shutdown.',
      });
      return;
    }

    const startMs = Date.now();
    const trackApi = req.path.startsWith('/api/') || req.path.startsWith('/v1/');
    if (trackApi) {
      observability.trackRequestStart();
      const span =
        req.path !== '/api/telemetry' && req.path !== '/api/healthz' && req.path !== '/api/readyz'
          ? observability.startSpan(`${req.method} ${req.path}`, 'http', incomingId, {
              method: req.method,
              path: req.path,
            })
          : null;
      res.once('finish', () => {
        const durationMs = Math.max(0, Date.now() - startMs);
        observability.trackRequestEnd(res.statusCode, durationMs);
        span?.end(res.statusCode >= 500 ? 'error' : 'ok', { statusCode: res.statusCode });
      });
    }
    nextFn();
  });

  // Strict same-origin + explicit allowlist CORS & CSRF Origin check on API routes
  app.use(['/api', '/v1'], (req: Request, res: Response, nextFn: NextFunction) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (origin) {
      if (!securityManager.isAllowedCorsOrigin(origin, req)) {
        securityManager.recordAudit({
          actor: securityManager.authenticateRequest(req),
          action: 'security.cors.block',
          resource: `${req.method} ${req.originalUrl}`,
          outcome: 'deny',
          ip: getClientIp(req),
          detail: `Blocked origin: ${origin}`,
        });
        res.status(403).json({
          error:
            'Cross-origin request blocked by CORS policy. Add this origin to allowed CORS origins in Security settings.',
        });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-API-Key, X-Requested-With, X-Request-Id'
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    } else if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    nextFn();
  });

  app.use(express.json({ limit: '25mb' }));

  // --- Public Kubernetes Liveness, Readiness & Baseline Health Endpoints ---
  app.get('/api/healthz', (_req: Request, res: Response) => {
    const snap = observability.getMetricsSnapshot();
    res.json({
      status: 'alive',
      version: APP_VERSION,
      uptimeSeconds: snap.uptimeSeconds,
    });
  });

  app.get('/api/readyz', (_req: Request, res: Response) => {
    const draining = observability.isDraining();
    const ready = !draining;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'draining',
      ready,
      draining,
      inFlightRequests: observability.getInFlightRequests(),
    });
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    const posture = securityManager.getNetworkPosture();
    res.json({
      status: observability.isDraining() ? 'draining' : 'ok',
      version: APP_VERSION,
      runtimeMode: llamaManager.runtimeMode,
      cloudAvailable: isCloudAvailable(),
      setupRequired: securityManager.isSetupRequired(),
      authEnforced: posture.authEnforced,
    });
  });

  app.get('/api/auth/status', (req: Request, res: Response) => {
    res.json(securityManager.getAuthStatus(req));
  });

  app.post('/api/auth/setup', (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        username?: unknown;
        password?: unknown;
        displayName?: unknown;
      };
      const result = securityManager.claimFirstAdmin({
        username: typeof body.username === 'string' ? body.username : 'admin',
        password: typeof body.password === 'string' ? body.password : '',
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        ip: getClientIp(req),
      });
      res.json({
        token: result.token,
        user: result.user,
        network: securityManager.getNetworkPosture(),
        policy: securityManager.getPolicy(),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Admin setup failed.',
      });
    }
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { username?: unknown; password?: unknown };
      const result = securityManager.loginWithPassword({
        username: typeof body.username === 'string' ? body.username : '',
        password: typeof body.password === 'string' ? body.password : '',
        ip: getClientIp(req),
      });
      res.json({
        token: result.token,
        user: result.user,
        network: securityManager.getNetworkPosture(),
        policy: securityManager.getPolicy(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Authentication failed.';
      const status = msg.includes('Too many') ? 429 : 401;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const ctx = securityManager.authenticateRequest(req);
    if (ctx) {
      securityManager.recordAudit({
        actor: ctx,
        action: 'auth.logout',
        resource: `user:${ctx.user.username}`,
        outcome: 'allow',
        ip: getClientIp(req),
      });
    }
    res.json({ ok: true });
  });

  // --- Global Auth Gate for all remaining /api/* and /v1/* endpoints ---
  app.use(['/api', '/v1'], (req: Request, res: Response, nextFn: NextFunction) => {
    const ctx = securityManager.authenticateRequest(req);
    if (ctx) {
      (req as AuthedRequest).omnirunAuth = ctx;
    }

    const posture = securityManager.getNetworkPosture();
    if (posture.authEnforced) {
      if (securityManager.isSetupRequired() && !ctx) {
        res.status(403).json({
          error:
            'Initial administrator setup is required before OmniRun APIs can be accessed.',
          setupRequired: true,
        });
        return;
      }
      if (!ctx) {
        res.status(401).json({
          error:
            'Authentication required. Provide Authorization: Bearer <token|sk-omnirun-...> or X-API-Key.',
        });
        return;
      }
    }

    // Defense-in-depth CSRF Origin verification on mutating requests
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (origin && !securityManager.isAllowedCorsOrigin(origin, req)) {
        res.status(403).json({
          error: 'Cross-origin state-changing request rejected by Origin/CSRF policy.',
        });
        return;
      }
    }

    nextFn();
  });

  // --- Security, Tenancy, Vault & Audit Endpoints ---
  app.get('/api/tenant/usage', (req: Request, res: Response) => {
    const ctx = requireAuthStrict(req, res);
    if (!ctx) return;
    res.json({ usage: securityManager.getUsageSnapshot(ctx) });
  });

  app.get('/api/tenant/threads', (req: Request, res: Response) => {
    const ctx = requireAuthStrict(req, res);
    if (!ctx) return;
    res.json({
      userId: ctx.user.id,
      tenantDir: `~/.omnirun/tenants/${ctx.user.id}`,
      threads: securityManager.readTenantThreads(ctx.user.id),
    });
  });

  app.put('/api/tenant/threads', (req: Request, res: Response) => {
    const ctx = requireAuthStrict(req, res);
    if (!ctx) return;
    const body = (req.body ?? {}) as { threads?: unknown };
    if (!Array.isArray(body.threads)) {
      res.status(400).json({ error: 'threads array is required.' });
      return;
    }
    try {
      securityManager.writeTenantThreads(ctx.user.id, body.threads);
      res.json({ ok: true, count: Math.min(50, body.threads.length) });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to save tenant threads.',
      });
    }
  });

  app.get('/api/security/policy', (req: Request, res: Response) => {
    const ctx = requireAuthStrict(req, res);
    if (!ctx) return;
    res.json({
      policy: securityManager.getPolicy(),
      network: securityManager.getNetworkPosture(),
    });
  });

  app.put('/api/security/policy', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'security.policy.update',
        resource: 'security-policy',
        alwaysRequireAuth: true,
      })
    ) {
      return;
    }
    const ctx = getAuthCtx(req)!;
    try {
      const policy = securityManager.updatePolicy(
        (req.body ?? {}) as Record<string, unknown>,
        ctx,
        getClientIp(req)
      );
      res.json({ policy, network: securityManager.getNetworkPosture() });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update security policy.',
      });
    }
  });

  app.get('/api/security/users', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'users.list',
        resource: 'users',
        alwaysRequireAuth: true,
      })
    ) {
      return;
    }
    res.json({ users: securityManager.listUsers() });
  });

  app.post('/api/security/users', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'users.create',
        resource: 'users',
        alwaysRequireAuth: true,
      })
    ) {
      return;
    }
    const ctx = getAuthCtx(req)!;
    const body = (req.body ?? {}) as {
      username?: unknown;
      displayName?: unknown;
      password?: unknown;
      role?: unknown;
      allowedModels?: unknown;
      allowedTools?: unknown;
      limits?: unknown;
    };
    try {
      const user = securityManager.createUser(
        {
          username: typeof body.username === 'string' ? body.username : '',
          displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
          password: typeof body.password === 'string' ? body.password : '',
          role: typeof body.role === 'string' ? (body.role as SecurityRole) : undefined,
          allowedModels: Array.isArray(body.allowedModels)
            ? (body.allowedModels as string[])
            : undefined,
          allowedTools: Array.isArray(body.allowedTools)
            ? (body.allowedTools as string[])
            : undefined,
          limits:
            body.limits && typeof body.limits === 'object'
              ? (body.limits as Partial<UserQuotaLimits>)
              : undefined,
        },
        ctx,
        getClientIp(req)
      );
      res.status(201).json({ user });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to create user.',
      });
    }
  });

  app.put('/api/security/users/:id', (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const userId = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'users.update',
        resource: `user:${userId}`,
        alwaysRequireAuth: true,
      })
    ) {
      return;
    }
    const ctx = getAuthCtx(req)!;
    const body = (req.body ?? {}) as {
      displayName?: unknown;
      role?: unknown;
      disabled?: unknown;
      password?: unknown;
      allowedModels?: unknown;
      allowedTools?: unknown;
      limits?: unknown;
    };
    try {
      const user = securityManager.updateUser(
        userId,
        {
          displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
          role: typeof body.role === 'string' ? (body.role as SecurityRole) : undefined,
          disabled: typeof body.disabled === 'boolean' ? body.disabled : undefined,
          password: typeof body.password === 'string' ? body.password : undefined,
          allowedModels: Array.isArray(body.allowedModels)
            ? (body.allowedModels as string[])
            : undefined,
          allowedTools: Array.isArray(body.allowedTools)
            ? (body.allowedTools as string[])
            : undefined,
          limits:
            body.limits && typeof body.limits === 'object'
              ? (body.limits as Partial<UserQuotaLimits>)
              : undefined,
        },
        ctx,
        getClientIp(req)
      );
      res.json({ user });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update user.',
      });
    }
  });

  app.delete('/api/security/users/:id', (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const userId = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'users.delete',
        resource: `user:${userId}`,
        alwaysRequireAuth: true,
      })
    ) {
      return;
    }
    const ctx = getAuthCtx(req)!;
    try {
      securityManager.deleteUser(userId, ctx, getClientIp(req));
      res.json({ ok: true, id: userId });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to delete user.',
      });
    }
  });

  app.get('/api/security/apikeys', (req: Request, res: Response) => {
    const ctx = requireAuthStrict(req, res);
    if (!ctx) return;
    res.json({ apiKeys: securityManager.listApiKeys(ctx) });
  });

  app.post('/api/security/apikeys', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'member',
        action: 'apikey.create',
        resource: 'apikeys',
        alwaysRequireAuth: true,
      })
    ) {
      return;
    }
    const ctx = getAuthCtx(req)!;
    const body = (req.body ?? {}) as {
      name?: unknown;
      targetUserId?: unknown;
      scopes?: unknown;
      expiresInDays?: unknown;
      rpmOverride?: unknown;
      dailyTokenQuotaOverride?: unknown;
    };
    try {
      const created = securityManager.createApiKey(
        {
          name: typeof body.name === 'string' ? body.name : 'API Key',
          targetUserId: typeof body.targetUserId === 'string' ? body.targetUserId : undefined,
          scopes: Array.isArray(body.scopes) ? (body.scopes as ApiKeyScope[]) : undefined,
          expiresInDays:
            typeof body.expiresInDays === 'number' ? body.expiresInDays : null,
          rpmOverride: typeof body.rpmOverride === 'number' ? body.rpmOverride : null,
          dailyTokenQuotaOverride:
            typeof body.dailyTokenQuotaOverride === 'number'
              ? body.dailyTokenQuotaOverride
              : null,
        },
        ctx,
        getClientIp(req)
      );
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to create API key.',
      });
    }
  });

  app.delete('/api/security/apikeys/:id', (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const keyId = decodeURIComponent(rawId || '');
    const ctx = requireAuthStrict(req, res);
    if (!ctx) return;
    try {
      securityManager.revokeApiKey(keyId, ctx, getClientIp(req));
      res.json({ ok: true, id: keyId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to revoke API key.';
      res.status(msg.includes('permission') ? 403 : 400).json({ error: msg });
    }
  });

  app.get('/api/security/secrets', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'secrets.list',
        resource: 'secrets-vault',
        alwaysRequireAuth: true,
      })
    ) {
      return;
    }
    res.json({
      secrets: securityManager.listSecrets(),
      masterKeySource: securityManager.getNetworkPosture().masterKeySource,
    });
  });

  app.put('/api/security/secrets', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'secrets.set',
        resource: 'secrets-vault',
        alwaysRequireAuth: true,
      })
    ) {
      return;
    }
    const ctx = getAuthCtx(req)!;
    const body = (req.body ?? {}) as {
      name?: unknown;
      value?: unknown;
      description?: unknown;
    };
    try {
      const secret = securityManager.setEncryptedSecret(
        {
          name: typeof body.name === 'string' ? body.name : '',
          value: typeof body.value === 'string' ? body.value : '',
          description: typeof body.description === 'string' ? body.description : undefined,
        },
        ctx,
        getClientIp(req)
      );
      res.json({ secret });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to encrypt and store secret.',
      });
    }
  });

  app.delete('/api/security/secrets/:name', (req: Request, res: Response) => {
    const rawName = Array.isArray(req.params.name) ? req.params.name[0] : req.params.name;
    const name = decodeURIComponent(rawName || '');
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'secrets.delete',
        resource: `secret:${name}`,
        alwaysRequireAuth: true,
      })
    ) {
      return;
    }
    const ctx = getAuthCtx(req)!;
    try {
      securityManager.deleteEncryptedSecret(name, ctx, getClientIp(req));
      res.json({ ok: true, name });
    } catch (err) {
      res.status(404).json({
        error: err instanceof Error ? err.message : 'Failed to delete secret.',
      });
    }
  });

  app.get('/api/security/audit', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'audit.read',
        resource: 'audit-log',
        alwaysRequireAuth: true,
      })
    ) {
      return;
    }
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    const actor = typeof req.query.actor === 'string' ? req.query.actor : undefined;
    const action = typeof req.query.action === 'string' ? req.query.action : undefined;
    const outcome = typeof req.query.outcome === 'string' ? req.query.outcome : undefined;
    res.json({
      entries: securityManager.readAuditLogs({
        limit: Number.isFinite(limit) ? limit : undefined,
        actor,
        action,
        outcome,
      }),
    });
  });

  app.get('/api/config', (_req: Request, res: Response) => {
    try {
      const { config, yamlText } = loadConfig();
      res.json({ config, yaml: yamlText });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load omnirun.yaml',
      });
    }
  });

  app.put('/api/config', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'config.update',
        resource: 'omnirun.yaml',
      })
    ) {
      return;
    }
    try {
      const body = req.body as { yaml?: unknown; config?: unknown };
      const result =
        typeof body?.yaml === 'string'
          ? saveConfigFromYaml(body.yaml)
          : saveConfigObject(body?.config ?? body);
      llamaManager.syncRuntimeConfig();
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'config.update',
        resource: 'omnirun.yaml',
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json({ config: result.config, yaml: result.yamlText });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid omnirun.yaml configuration',
      });
    }
  });

  app.get('/api/telemetry', async (_req: Request, res: Response) => {
    try {
      const payload = await buildTelemetryPayload(isCloudAvailable());
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to collect telemetry',
      });
    }
  });

  app.get('/api/logs', (req: Request, res: Response) => {
    const modelId = typeof req.query.modelId === 'string' ? req.query.modelId : undefined;
    res.json({
      runtimeMode: llamaManager.runtimeMode,
      logs: llamaManager.getLogs(modelId),
    });
  });

  app.delete('/api/logs', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'models',
        action: 'logs.clear',
        resource: 'process-logs',
      })
    ) {
      return;
    }
    llamaManager.clearLogs();
    securityManager.recordAudit({
      actor: getAuthCtx(req),
      action: 'logs.clear',
      resource: 'process-logs',
      outcome: 'allow',
      ip: getClientIp(req),
    });
    res.json({ status: 'cleared' });
  });

  app.get('/api/hf/search', async (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    try {
      const repos = await searchHuggingFaceGgufRepos(q);
      res.json({ repos });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Hugging Face search failed.',
      });
    }
  });

  app.get('/api/hf/files', async (req: Request, res: Response) => {
    const repo = typeof req.query.repo === 'string' ? req.query.repo : '';
    if (!repo) {
      res.status(400).json({ error: 'Query parameter "repo" is required.' });
      return;
    }
    try {
      const files = await listHuggingFaceRepoGgufFiles(repo);
      res.json({ repo, files });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to list repository GGUF files.',
      });
    }
  });

  app.post('/api/models/rescan', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'models',
        action: 'models.rescan',
        resource: 'ollama-models',
      })
    ) {
      return;
    }
    const models = scanOllamaModels(llamaManager.runtimeMode);
    res.json({
      runtimeMode: llamaManager.runtimeMode,
      count: models.length,
      ollamaModels: llamaManager.getOllamaModelsState(),
    });
  });

  app.post('/api/models/:id/download', async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const modelId = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'models',
        action: 'models.download',
        resource: `model:${modelId}`,
      })
    ) {
      return;
    }
    if (!modelId) {
      res.status(400).json({ error: 'Model id is required.' });
      return;
    }
    if (llamaManager.runtimeMode !== 'local') {
      res.status(400).json({
        error: 'Downloads are disabled in Cloud Sandbox mode. Run OmniRun locally with llama-server.',
      });
      return;
    }
    const model = loadConfig().config.models.find((m) => m.id === modelId);
    if (!model) {
      res.status(404).json({ error: `Configured HF model "${modelId}" not found.` });
      return;
    }
    try {
      const localPath = await llamaManager.downloadHuggingFaceModel(model);
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'models.download',
        resource: `model:${modelId}`,
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json({ status: 'downloaded', modelId, localPath });
    } catch (err) {
      if (err instanceof DownloadCancelledError) {
        res.json({ status: 'cancelled', modelId });
        return;
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to download model.',
      });
    }
  });

  app.post('/api/models/:id/download/cancel', (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const modelId = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'models',
        action: 'models.download.cancel',
        resource: `model:${modelId}`,
      })
    ) {
      return;
    }
    if (!modelId) {
      res.status(400).json({ error: 'Model id is required.' });
      return;
    }
    const cancelled = llamaManager.cancelDownload(modelId);
    res.json({ status: cancelled ? 'cancelled' : 'not_downloading', modelId });
  });

  app.delete('/api/models/:id/cache', (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const modelId = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'models',
        action: 'models.cache.delete',
        resource: `model:${modelId}`,
      })
    ) {
      return;
    }
    if (!modelId) {
      res.status(400).json({ error: 'Model id is required.' });
      return;
    }
    try {
      const result = llamaManager.deleteCachedModel(modelId);
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'models.cache.delete',
        resource: `model:${modelId}`,
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json({ status: 'deleted', modelId, ...result });
    } catch (err) {
      res.status(409).json({
        error: err instanceof Error ? err.message : 'Failed to delete cached model files.',
      });
    }
  });

  app.get('/api/models/quantize', (_req: Request, res: Response) => {
    res.json({
      llamaQuantizePath: llamaManager.llamaQuantizePath,
      quantizationStatus: llamaManager.getQuantizationStatus(),
    });
  });

  app.post('/api/models/quantize', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'models',
        action: 'models.quantize',
        resource: 'llama-quantize',
      })
    ) {
      return;
    }
    const body = (req.body ?? {}) as {
      filename?: unknown;
      modelId?: unknown;
      targetFormat?: unknown;
      registerInConfig?: unknown;
    };
    const targetFormat =
      body.targetFormat === 'Q4_K_M' || body.targetFormat === 'Q8_0' ? body.targetFormat : null;
    if (!targetFormat) {
      res.status(400).json({ error: 'targetFormat must be "Q4_K_M" or "Q8_0".' });
      return;
    }
    try {
      const result = await llamaManager.quantizeModel({
        filename: typeof body.filename === 'string' ? body.filename : undefined,
        modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
        targetFormat,
        registerInConfig: body.registerInConfig !== false,
      });
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'models.quantize',
        resource: `format:${targetFormat}`,
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Model quantization failed.';
      const status = msg.includes('already running') ? 409 : 400;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/models/:id/load', async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const modelId = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'models',
        action: 'models.load',
        resource: `model:${modelId}`,
      })
    ) {
      return;
    }
    if (!modelId) {
      res.status(400).json({ error: 'Model id is required.' });
      return;
    }
    try {
      const proc = await llamaManager.loadModel(modelId);
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'models.load',
        resource: `model:${modelId}`,
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json({ status: 'loaded', process: proc });
    } catch (err) {
      if (err instanceof DownloadCancelledError) {
        res.json({ status: 'cancelled', modelId });
        return;
      }
      res.status(llamaManager.runtimeMode === 'local' ? 500 : 400).json({
        error: err instanceof Error ? err.message : 'Failed to load model.',
      });
    }
  });

  app.post('/api/models/:id/unload', async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const modelId = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'models',
        action: 'models.unload',
        resource: `model:${modelId}`,
      })
    ) {
      return;
    }
    if (!modelId) {
      res.status(400).json({ error: 'Model id is required.' });
      return;
    }
    const stopped = await llamaManager.unloadModel(modelId);
    securityManager.recordAudit({
      actor: getAuthCtx(req),
      action: 'models.unload',
      resource: `model:${modelId}`,
      outcome: 'allow',
      ip: getClientIp(req),
    });
    res.json({ status: stopped ? 'unloaded' : 'not_running', modelId });
  });

  app.post('/api/voice/transcribe', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'member',
        scope: 'inference',
        action: 'voice.transcribe',
        resource: 'voice:transcribe',
      })
    ) {
      return;
    }
    const ctx = getAuthCtx(req);
    if (ctx) {
      const gate = securityManager.enforceRateAndQuota(ctx);
      if (!gate.allowed) {
        if (gate.retryAfterSec) res.setHeader('Retry-After', String(gate.retryAfterSec));
        res.status(gate.statusCode ?? 429).json({ error: gate.error });
        return;
      }
    }
    try {
      const body = req.body as { audioBase64?: unknown; mimeType?: unknown };
      if (typeof body?.audioBase64 !== 'string' || typeof body?.mimeType !== 'string') {
        res.status(400).json({ error: 'audioBase64 and mimeType strings are required.' });
        return;
      }
      const result = await transcribeAudioWithGemini({
        audioBase64: body.audioBase64,
        mimeType: body.mimeType,
      });
      res.json(result);
    } catch (err) {
      const status =
        typeof (err as { statusCode?: number }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Audio transcription failed.',
      });
    }
  });

  app.post('/api/voice/tts', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'member',
        scope: 'inference',
        action: 'voice.tts',
        resource: 'voice:tts',
      })
    ) {
      return;
    }
    const ctx = getAuthCtx(req);
    if (ctx) {
      const gate = securityManager.enforceRateAndQuota(ctx);
      if (!gate.allowed) {
        if (gate.retryAfterSec) res.setHeader('Retry-After', String(gate.retryAfterSec));
        res.status(gate.statusCode ?? 429).json({ error: gate.error });
        return;
      }
    }
    try {
      const body = req.body as { text?: unknown; voice?: unknown };
      if (typeof body?.text !== 'string' || !body.text.trim()) {
        res.status(400).json({ error: 'text string is required.' });
        return;
      }
      const result = await synthesizeSpeechWithGemini({
        text: body.text,
        voice: typeof body.voice === 'string' ? body.voice : undefined,
      });
      res.json(result);
    } catch (err) {
      const status =
        typeof (err as { statusCode?: number }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Speech synthesis failed.',
      });
    }
  });

  app.get('/api/tools', (req: Request, res: Response) => {
    try {
      const payload = getToolsRegistryPayload();
      const ctx = getAuthCtx(req);
      if (ctx && ctx.user.role !== 'admin') {
        payload.tools = payload.tools.filter((t) => securityManager.canExecuteTool(ctx, t.id));
      }
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to inspect tools registry.',
      });
    }
  });

  app.post('/api/tools/execute', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        toolId?: unknown;
        args?: unknown;
        approved?: unknown;
      };
      const toolId = typeof body?.toolId === 'string' ? body.toolId.trim() : '';
      if (!toolId) {
        res.status(400).json({ error: 'toolId string is required.' });
        return;
      }
      if (
        !requireAccess(req, res, {
          minRole: 'member',
          scope: 'tools',
          action: 'tools.execute',
          resource: `tool:${toolId}`,
        })
      ) {
        return;
      }
      const ctx = getAuthCtx(req);
      const ip = getClientIp(req);
      if (ctx && !securityManager.canExecuteTool(ctx, toolId)) {
        securityManager.recordAudit({
          actor: ctx,
          action: 'tools.execute',
          resource: `tool:${toolId}`,
          outcome: 'deny',
          ip,
          detail: 'Tool is not in user allowedTools list',
        });
        res.status(403).json({
          error: `Permission denied: your account is not authorized to execute tool "${toolId}".`,
        });
        return;
      }
      if (ctx) {
        const gate = securityManager.enforceRateAndQuota(ctx);
        if (!gate.allowed) {
          if (gate.retryAfterSec) res.setHeader('Retry-After', String(gate.retryAfterSec));
          securityManager.recordAudit({
            actor: ctx,
            action: 'tools.execute',
            resource: `tool:${toolId}`,
            outcome: 'deny',
            ip,
            detail: gate.error,
          });
          res.status(gate.statusCode ?? 429).json({ error: gate.error });
          return;
        }
      }
      if (body?.approved !== true) {
        res.status(403).json({
          error: 'Explicit confirmation (approved: true) is required before executing any tool.',
        });
        return;
      }
      const args =
        body.args && typeof body.args === 'object' && !Array.isArray(body.args)
          ? (body.args as Record<string, unknown>)
          : {};
      const result = await executeOpenTool({ toolId, args, approved: true });
      securityManager.recordAudit({
        actor: ctx,
        action: 'tools.execute',
        resource: `tool:${toolId}`,
        outcome: result.ok ? 'allow' : 'error',
        ip,
      });
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Tool execution error.',
      });
    }
  });

  app.get('/api/tools/screenshots/:filename', (req: Request, res: Response) => {
    const rawName = Array.isArray(req.params.filename)
      ? req.params.filename[0]
      : req.params.filename;
    const resolved = resolveSafeScreenshotPath(rawName || '');
    if (!resolved || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Screenshot not found.' });
      return;
    }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(resolved);
  });

  app.get('/api/train/status', (_req: Request, res: Response) => {
    res.json(trainManager.getStatusPayload());
  });

  app.post(
    '/api/train/upload',
    express.raw({ type: 'multipart/form-data', limit: '25mb' }),
    (req: Request, res: Response) => {
      if (
        !requireAccess(req, res, {
          minRole: 'operator',
          scope: 'train',
          action: 'train.upload',
          resource: 'train-dataset',
        })
      ) {
        return;
      }
      try {
        let filename = 'dataset.jsonl';
        let content = '';

        if (Buffer.isBuffer(req.body)) {
          const parsed = extractMultipartFile(req.headers['content-type'], req.body);
          if (!parsed) {
            res.status(400).json({ error: 'Multipart form upload must include a .jsonl file field.' });
            return;
          }
          filename = parsed.filename;
          content = parsed.content;
        } else if (req.body && typeof req.body === 'object') {
          const body = req.body as { filename?: unknown; content?: unknown };
          filename =
            typeof body.filename === 'string' && body.filename.trim()
              ? body.filename.trim()
              : 'dataset.jsonl';
          content = typeof body.content === 'string' ? body.content : '';
        }

        const dataset = trainManager.uploadDataset({ filename, content });
        securityManager.recordAudit({
          actor: getAuthCtx(req),
          action: 'train.upload',
          resource: `dataset:${filename}`,
          outcome: 'allow',
          ip: getClientIp(req),
        });
        res.json({ dataset });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Failed to parse .jsonl dataset.',
        });
      }
    }
  );

  app.post('/api/train/start', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'train',
        action: 'train.start',
        resource: 'train-job',
      })
    ) {
      return;
    }
    if (trainManager.getStatusPayload().status === 'running') {
      res.status(409).json({
        error: 'A training job is already running. Stop it before starting a new one.',
      });
      return;
    }
    try {
      const payload = await trainManager.startTraining((req.body ?? {}) as Record<string, unknown>);
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'train.start',
        resource: 'train-job',
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json(payload);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to start training job.',
      });
    }
  });

  app.post('/api/train/stop', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'train',
        action: 'train.stop',
        resource: 'train-job',
      })
    ) {
      return;
    }
    try {
      const payload = await trainManager.stopTraining();
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'train.stop',
        resource: 'train-job',
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to stop training job.',
      });
    }
  });

  app.get('/api/train/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    sendEvent('snapshot', trainManager.getStatusPayload());
    const unsubscribe = trainManager.subscribe(sendEvent);
    const keepalive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
      res.end();
    });
  });

  app.get('/api/build/merge/status', (_req: Request, res: Response) => {
    res.json(mergeManager.getStatusPayload());
  });

  app.post('/api/build/merge/start', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'build',
        action: 'build.merge.start',
        resource: 'mergekit-job',
      })
    ) {
      return;
    }
    if (mergeManager.getStatusPayload().status === 'running') {
      res.status(409).json({
        error: 'A MergeKit job is already running. Stop it before starting a new one.',
      });
      return;
    }
    try {
      const payload = await mergeManager.startMerge((req.body ?? {}) as Record<string, unknown>);
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'build.merge.start',
        resource: 'mergekit-job',
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json(payload);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to start MergeKit job.',
      });
    }
  });

  app.post('/api/build/merge/stop', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'build',
        action: 'build.merge.stop',
        resource: 'mergekit-job',
      })
    ) {
      return;
    }
    try {
      const payload = await mergeManager.stopMerge();
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to stop MergeKit job.',
      });
    }
  });

  app.get('/api/build/merge/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    sendEvent('snapshot', mergeManager.getStatusPayload());
    const unsubscribe = mergeManager.subscribe(sendEvent);
    const keepalive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
      res.end();
    });
  });

  app.get('/api/build/scratch/status', (_req: Request, res: Response) => {
    res.json(scratchManager.getStatusPayload());
  });

  app.post(
    '/api/build/scratch/upload',
    express.raw({ type: 'multipart/form-data', limit: '25mb' }),
    (req: Request, res: Response) => {
      if (
        !requireAccess(req, res, {
          minRole: 'operator',
          scope: 'build',
          action: 'build.scratch.upload',
          resource: 'scratch-corpus',
        })
      ) {
        return;
      }
      try {
        let filename = 'corpus.txt';
        let content = '';

        if (Buffer.isBuffer(req.body)) {
          const parsed = extractMultipartFile(req.headers['content-type'], req.body);
          if (!parsed) {
            res.status(400).json({ error: 'Multipart form upload must include a .txt file field.' });
            return;
          }
          filename = parsed.filename;
          content = parsed.content;
        } else if (req.body && typeof req.body === 'object') {
          const body = req.body as { filename?: unknown; content?: unknown };
          filename =
            typeof body.filename === 'string' && body.filename.trim()
              ? body.filename.trim()
              : 'corpus.txt';
          content = typeof body.content === 'string' ? body.content : '';
        }

        const corpus = scratchManager.uploadCorpus({ filename, content });
        res.json({ corpus });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Failed to load .txt corpus.',
        });
      }
    }
  );

  app.post('/api/build/scratch/start', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'build',
        action: 'build.scratch.start',
        resource: 'scratch-job',
      })
    ) {
      return;
    }
    if (scratchManager.getStatusPayload().status === 'running') {
      res.status(409).json({
        error: 'A scratch training job is already running. Stop it first.',
      });
      return;
    }
    try {
      const payload = await scratchManager.startTraining((req.body ?? {}) as Record<string, unknown>);
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'build.scratch.start',
        resource: 'scratch-job',
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json(payload);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to start scratch training.',
      });
    }
  });

  app.post('/api/build/scratch/stop', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'build',
        action: 'build.scratch.stop',
        resource: 'scratch-job',
      })
    ) {
      return;
    }
    try {
      const payload = await scratchManager.stopTraining();
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to stop scratch training.',
      });
    }
  });

  app.get('/api/build/scratch/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    sendEvent('snapshot', scratchManager.getStatusPayload());
    const unsubscribe = scratchManager.subscribe(sendEvent);
    const keepalive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
      res.end();
    });
  });

  app.get('/api/benchmark/status', (_req: Request, res: Response) => {
    res.json({
      ...benchmarkManager.getStatusPayload(),
      presets: BENCHMARK_PROMPTS,
    });
  });

  app.post('/api/benchmark/start', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    if (
      !requireAccess(req, res, {
        minRole: 'member',
        scope: 'benchmark',
        action: 'benchmark.start',
        resource: `model:${modelId || 'unknown'}`,
      })
    ) {
      return;
    }
    const ctx = getAuthCtx(req);
    const ip = getClientIp(req);
    if (ctx && modelId && !securityManager.canAccessModel(ctx, modelId)) {
      securityManager.recordAudit({
        actor: ctx,
        action: 'benchmark.start',
        resource: `model:${modelId}`,
        outcome: 'deny',
        ip,
        detail: 'Model is not permitted for this user',
      });
      res.status(403).json({
        error: `Permission denied: your account is not authorized to benchmark model "${modelId}".`,
      });
      return;
    }
    const currentStatus = benchmarkManager.getStatusPayload().status;
    if (currentStatus === 'loading' || currentStatus === 'warmup' || currentStatus === 'running') {
      res.status(409).json({
        error: 'A benchmark run is already active. Stop it before starting a new one.',
      });
      return;
    }
    try {
      const payload = await benchmarkManager.startBenchmark(body);
      securityManager.recordAudit({
        actor: ctx,
        action: 'benchmark.start',
        resource: `model:${modelId || 'default'}`,
        outcome: 'allow',
        ip,
      });
      res.json(payload);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to start benchmark.',
      });
    }
  });

  app.post('/api/benchmark/stop', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'member',
        scope: 'benchmark',
        action: 'benchmark.stop',
        resource: 'benchmark',
      })
    ) {
      return;
    }
    try {
      const payload = await benchmarkManager.stopBenchmark();
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to stop benchmark.',
      });
    }
  });

  app.delete('/api/benchmark/history', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'benchmark',
        action: 'benchmark.history.delete',
        resource: 'benchmark-history',
      })
    ) {
      return;
    }
    const id =
      typeof req.query.id === 'string' && req.query.id.trim() ? req.query.id.trim() : undefined;
    securityManager.recordAudit({
      actor: getAuthCtx(req),
      action: 'benchmark.history.delete',
      resource: id ? `benchmark:${id}` : 'benchmark:all',
      outcome: 'allow',
      ip: getClientIp(req),
    });
    res.json(benchmarkManager.clearHistory(id));
  });

  app.get('/api/benchmark/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    sendEvent('snapshot', benchmarkManager.getStatusPayload());
    const unsubscribe = benchmarkManager.subscribe(sendEvent);
    const keepalive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
      res.end();
    });
  });

  // --- Production Operations, Observability, Lifecycle & Disaster Recovery Endpoints ---
  app.get('/api/metrics', (req: Request, res: Response) => {
    const publicMetrics = process.env.OMNIRUN_METRICS_PUBLIC === 'true';
    if (
      !publicMetrics &&
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'ops.metrics.read',
        resource: 'metrics',
      })
    ) {
      return;
    }
    if (req.query.format === 'json' || req.headers.accept?.includes('application/json')) {
      res.json(observability.getMetricsSnapshot());
      return;
    }
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(observability.renderPrometheusMetrics());
  });

  app.get('/api/ops/overview', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'ops.overview.read',
        resource: 'ops-overview',
      })
    ) {
      return;
    }
    try {
      const hardwareMatrix = await detectHardwareMatrix();
      const payload: OpsOverviewPayload = {
        appVersion: APP_VERSION,
        nodeVersion: process.version,
        draining: observability.isDraining(),
        metrics: observability.getMetricsSnapshot(),
        scheduler: llamaManager.getSchedulerState(),
        hardwareMatrix,
        llamaVersion: llamaManager.getLlamaVersion(),
        alerts: observability.getAlerts(),
        traces: observability.getTraces(80),
        logs: observability.getLogs(120),
        backups: listBackups(),
        crashes: observability.listCrashReports(30),
        updateCheck: getCachedUpdateCheck(),
      };
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to build operations overview.',
      });
    }
  });

  app.get('/api/ops/compatibility', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'ops.compatibility.read',
        resource: 'model-compatibility',
      })
    ) {
      return;
    }
    try {
      const report = await llamaManager.getCompatibilityReport();
      res.json(report);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to inspect model compatibility.',
      });
    }
  });

  app.post('/api/ops/models/migrate', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'ops.models.migrate',
        resource: 'model-cache',
      })
    ) {
      return;
    }
    try {
      const report = await llamaManager.migrateModelCache();
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'ops.models.migrate',
        resource: 'model-cache',
        outcome: 'allow',
        ip: getClientIp(req),
        detail: `Scanned ${report.scannedFiles} models, migrated ${report.migratedLegacyFiles.length} item(s)`,
      });
      res.json(report);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Model cache migration failed.',
      });
    }
  });

  app.post('/api/ops/config/validate', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'ops.config.validate',
        resource: 'omnirun.yaml',
      })
    ) {
      return;
    }
    const body = (req.body ?? {}) as { yaml?: unknown; config?: unknown };
    const report =
      typeof body.yaml === 'string'
        ? validateConfigDryRun(body.yaml)
        : validateConfigDryRun(body.config ?? loadConfig().yamlText);
    res.json(report);
  });

  app.post('/api/ops/config/migrate', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'ops.config.migrate',
        resource: 'omnirun.yaml',
      })
    ) {
      return;
    }
    try {
      const { config } = loadConfig();
      const migration = migrateConfigSchema(config);
      const saved = saveConfigObject(migration.config);
      llamaManager.syncRuntimeConfig();
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'ops.config.migrate',
        resource: 'omnirun.yaml',
        outcome: 'allow',
        ip: getClientIp(req),
        detail: `v${migration.fromVersion} -> v${migration.toVersion}`,
      });
      res.json({
        migrated: migration.migrated,
        fromVersion: migration.fromVersion,
        toVersion: migration.toVersion,
        changes: migration.changes,
        yaml: saved.yamlText,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Config schema migration failed.',
      });
    }
  });

  app.get('/api/ops/backups', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'ops.backups.list',
        resource: 'backups',
      })
    ) {
      return;
    }
    res.json({ backups: listBackups() });
  });

  app.post('/api/ops/backups', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'ops.backups.create',
        resource: 'backups',
      })
    ) {
      return;
    }
    try {
      const body = (req.body ?? {}) as { label?: unknown };
      const label = typeof body.label === 'string' ? body.label : 'Manual snapshot';
      const actor = getAuthCtx(req)?.user.username ?? 'admin';
      const backup = createBackup(label, actor);
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'ops.backups.create',
        resource: `backup:${backup.id}`,
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.status(201).json({ backup, backups: listBackups() });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to create backup.',
      });
    }
  });

  app.post('/api/ops/backups/:id/restore', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'ops.backups.restore',
        resource: `backup:${req.params.id}`,
      })
    ) {
      return;
    }
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const actor = getAuthCtx(req)?.user.username ?? 'admin';
      const result = restoreBackup(id || '', actor);
      llamaManager.syncRuntimeConfig();
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'ops.backups.restore',
        resource: `backup:${id}`,
        outcome: 'allow',
        ip: getClientIp(req),
        detail: `Restored ${result.restoredFiles.join(', ')}`,
      });
      res.json({ ...result, backups: listBackups() });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to restore backup.',
      });
    }
  });

  app.delete('/api/ops/backups/:id', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'ops.backups.delete',
        resource: `backup:${req.params.id}`,
      })
    ) {
      return;
    }
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const deleted = deleteBackup(id || '');
      if (!deleted) {
        res.status(404).json({ error: 'Backup not found.' });
        return;
      }
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'ops.backups.delete',
        resource: `backup:${id}`,
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json({ ok: true, backups: listBackups() });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to delete backup.',
      });
    }
  });

  app.post('/api/ops/alerts/:id/ack', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'ops.alerts.ack',
        resource: `alert:${req.params.id}`,
      })
    ) {
      return;
    }
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const actor = getAuthCtx(req)?.user.username ?? 'operator';
    const updated = observability.acknowledgeAlert(id || '', actor);
    if (!updated) {
      res.status(404).json({ error: 'Alert not found.' });
      return;
    }
    res.json({ alert: updated, alerts: observability.getAlerts() });
  });

  app.get('/api/ops/updates', async (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'ops.updates.check',
        resource: 'updates',
      })
    ) {
      return;
    }
    const result = await checkForUpdates();
    res.json(result);
  });

  app.get('/api/ops/crashes', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'ops.crashes.list',
        resource: 'crashes',
      })
    ) {
      return;
    }
    res.json({ crashes: observability.listCrashReports(30) });
  });

  app.post('/api/ops/crashes/diagnostic', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'admin',
        scope: 'admin',
        action: 'ops.crashes.diagnostic',
        resource: 'crashes',
      })
    ) {
      return;
    }
    const report = observability.recordCrashReport(
      'manualDiagnostic',
      new Error('Manual diagnostic snapshot requested by operator')
    );
    res.status(201).json({ report, crashes: observability.listCrashReports(30) });
  });

  // --- Local Knowledge Base & Hybrid RAG Endpoints ---
  app.get('/api/rag/collections', (req: Request, res: Response) => {
    try {
      const collections = ragManager.listCollections(getAuthCtx(req));
      res.json({ collections });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to list knowledge collections.',
      });
    }
  });

  app.post('/api/rag/collections', (req: Request, res: Response) => {
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'rag.collections.create',
        resource: 'rag-collections',
      })
    ) {
      return;
    }
    const body = (req.body ?? {}) as {
      id?: unknown;
      name?: unknown;
      description?: unknown;
      shared?: unknown;
      chunkingMode?: unknown;
    };
    const chunkingMode: RagChunkingMode =
      body.chunkingMode === 'code' ||
      body.chunkingMode === 'markdown' ||
      body.chunkingMode === 'fixed'
        ? body.chunkingMode
        : 'auto';
    try {
      const collection = ragManager.createCollection(
        {
          id: typeof body.id === 'string' ? body.id : undefined,
          name: typeof body.name === 'string' ? body.name : '',
          description: typeof body.description === 'string' ? body.description : undefined,
          shared: typeof body.shared === 'boolean' ? body.shared : true,
          chunkingMode,
        },
        getAuthCtx(req)
      );
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'rag.collections.create',
        resource: `rag:${collection.id}`,
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.status(201).json({ collection });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to create collection.',
      });
    }
  });

  app.get('/api/rag/collections/:id', (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = decodeURIComponent(rawId || '');
    try {
      const detail = ragManager.getCollectionDetail(id, getAuthCtx(req));
      res.json(detail);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load collection.';
      const status = msg.includes('Access denied') ? 403 : msg.includes('not found') ? 404 : 400;
      res.status(status).json({ error: msg });
    }
  });

  app.delete('/api/rag/collections/:id', (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'rag.collections.delete',
        resource: `rag:${id}`,
      })
    ) {
      return;
    }
    try {
      ragManager.deleteCollection(id, getAuthCtx(req));
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'rag.collections.delete',
        resource: `rag:${id}`,
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json({ ok: true, id });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete collection.';
      const status = msg.includes('permission') ? 403 : msg.includes('not found') ? 404 : 400;
      res.status(status).json({ error: msg });
    }
  });

  app.post(
    '/api/rag/collections/:id/documents',
    express.raw({ type: 'multipart/form-data', limit: '25mb' }),
    async (req: Request, res: Response) => {
      const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const id = decodeURIComponent(rawId || '');
      if (
        !requireAccess(req, res, {
          minRole: 'operator',
          action: 'rag.documents.upsert',
          resource: `rag:${id}`,
        })
      ) {
        return;
      }
      try {
        const docs: Array<{
          relativePath: string;
          content: string;
          language?: string;
          sourceType?: 'upload' | 'note';
        }> = [];
        let chunkingModeOverride: RagChunkingMode | undefined;

        if (Buffer.isBuffer(req.body)) {
          const uploaded = extractMultipartFiles(req.headers['content-type'], req.body);
          for (const f of uploaded) {
            docs.push({
              relativePath: f.filename,
              content: f.content,
              sourceType: 'upload',
            });
          }
        } else if (req.body && typeof req.body === 'object') {
          const body = req.body as {
            documents?: unknown;
            relativePath?: unknown;
            filename?: unknown;
            content?: unknown;
            language?: unknown;
            sourceType?: unknown;
            chunkingMode?: unknown;
          };
          if (
            body.chunkingMode === 'auto' ||
            body.chunkingMode === 'code' ||
            body.chunkingMode === 'markdown' ||
            body.chunkingMode === 'fixed'
          ) {
            chunkingModeOverride = body.chunkingMode;
          }
          if (Array.isArray(body.documents)) {
            for (const item of body.documents) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as Record<string, unknown>;
              const rel =
                typeof rec.relativePath === 'string'
                  ? rec.relativePath
                  : typeof rec.filename === 'string'
                    ? rec.filename
                    : '';
              const content = typeof rec.content === 'string' ? rec.content : '';
              if (rel && content.trim()) {
                docs.push({
                  relativePath: rel,
                  content,
                  language: typeof rec.language === 'string' ? rec.language : undefined,
                  sourceType: rec.sourceType === 'note' ? 'note' : 'upload',
                });
              }
            }
          } else if (typeof body.content === 'string' && body.content.trim()) {
            const rel =
              typeof body.relativePath === 'string'
                ? body.relativePath
                : typeof body.filename === 'string'
                  ? body.filename
                  : 'note.md';
            docs.push({
              relativePath: rel,
              content: body.content,
              language: typeof body.language === 'string' ? body.language : undefined,
              sourceType: body.sourceType === 'note' ? 'note' : 'upload',
            });
          }
        }

        if (docs.length === 0) {
          res.status(400).json({ error: 'Provide at least one non-empty document to ingest.' });
          return;
        }

        const result = await ragManager.upsertDocuments(
          id,
          docs,
          getAuthCtx(req),
          chunkingModeOverride
        );
        securityManager.recordAudit({
          actor: getAuthCtx(req),
          action: 'rag.documents.upsert',
          resource: `rag:${id}`,
          outcome: 'allow',
          ip: getClientIp(req),
          detail: `added=${result.added}, updated=${result.updated}, unchanged=${result.unchanged}`,
        });
        res.status(201).json(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to ingest documents.';
        const status = msg.includes('permission') ? 403 : msg.includes('not found') ? 404 : 400;
        res.status(status).json({ error: msg });
      }
    }
  );

  app.delete('/api/rag/collections/:id/documents/:docId', (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const rawDocId = Array.isArray(req.params.docId) ? req.params.docId[0] : req.params.docId;
    const id = decodeURIComponent(rawId || '');
    const docId = decodeURIComponent(rawDocId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        action: 'rag.documents.delete',
        resource: `rag:${id}/${docId}`,
      })
    ) {
      return;
    }
    try {
      const collection = ragManager.deleteDocument(id, docId, getAuthCtx(req));
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'rag.documents.delete',
        resource: `rag:${id}/${docId}`,
        outcome: 'allow',
        ip: getClientIp(req),
      });
      res.json({ ok: true, collection });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete document.';
      const status = msg.includes('permission') ? 403 : msg.includes('not found') ? 404 : 400;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/rag/collections/:id/index-folder', async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'models',
        action: 'rag.folder.index',
        resource: `rag:${id}`,
      })
    ) {
      return;
    }
    const body = (req.body ?? {}) as { folderPath?: unknown; chunkingMode?: unknown };
    const folderPath = typeof body.folderPath === 'string' ? body.folderPath : '';
    const chunkingModeOverride: RagChunkingMode | undefined =
      body.chunkingMode === 'auto' ||
      body.chunkingMode === 'code' ||
      body.chunkingMode === 'markdown' ||
      body.chunkingMode === 'fixed'
        ? body.chunkingMode
        : undefined;
    try {
      const result = await ragManager.indexFolder(
        id,
        folderPath,
        getAuthCtx(req),
        chunkingModeOverride
      );
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'rag.folder.index',
        resource: `rag:${id}`,
        outcome: 'allow',
        ip: getClientIp(req),
        detail: `folder=${result.folderPath}, added=${result.added}, updated=${result.updated}, removed=${result.removed}`,
      });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to index local folder.';
      const status = msg.includes('permission') ? 403 : msg.includes('not found') ? 404 : 400;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/rag/collections/:id/sync', async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'operator',
        scope: 'models',
        action: 'rag.folder.sync',
        resource: `rag:${id}`,
      })
    ) {
      return;
    }
    try {
      const result = await ragManager.syncLinkedFolder(id, getAuthCtx(req));
      securityManager.recordAudit({
        actor: getAuthCtx(req),
        action: 'rag.folder.sync',
        resource: `rag:${id}`,
        outcome: 'allow',
        ip: getClientIp(req),
        detail: `added=${result.added}, updated=${result.updated}, unchanged=${result.unchanged}, removed=${result.removed}`,
      });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to sync folder.';
      const status = msg.includes('permission') ? 403 : msg.includes('not found') ? 404 : 400;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/rag/collections/:id/query', async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = decodeURIComponent(rawId || '');
    if (
      !requireAccess(req, res, {
        minRole: 'member',
        action: 'rag.query',
        resource: `rag:${id}`,
      })
    ) {
      return;
    }
    const body = (req.body ?? {}) as {
      query?: unknown;
      topK?: unknown;
      mode?: unknown;
      minScore?: unknown;
    };
    const query = typeof body.query === 'string' ? body.query : '';
    const mode: RagRetrievalMode =
      body.mode === 'bm25' || body.mode === 'dense' || body.mode === 'hybrid'
        ? body.mode
        : 'hybrid';
    try {
      const result = await ragManager.queryCollection({
        collectionId: id,
        query,
        topK: typeof body.topK === 'number' ? body.topK : 6,
        mode,
        minScore: typeof body.minScore === 'number' ? body.minScore : 0,
        actor: getAuthCtx(req),
      });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to query collection.';
      const status = msg.includes('Access denied') ? 403 : msg.includes('not found') ? 404 : 400;
      res.status(status).json({ error: msg });
    }
  });

  app.use('/v1', createOpenAIRouter());

  app.all(/.*/, (req: Request, res: Response) => {
    return handle(req, res);
  });

  const server = app.listen(port, host, () => {
    observability.log(
      'info',
      'server',
      `OmniRun v${APP_VERSION} listening on http://${host}:${port}`,
      { mode: llamaManager.runtimeMode, cloud: isCloudAvailable() }
    );
    console.log(
      `[OmniRun] Listening on http://${host}:${port} (mode=${llamaManager.runtimeMode}, cloud=${isCloudAvailable()})`
    );

    if (dev) {
      setImmediate(async () => {
        try {
          const base = `http://127.0.0.1:${port}`;
          const res = await fetch(`${base}/`);
          if (!res.ok) return;
          const html = await res.text();
          const assetPaths = new Set(
            [...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)].map((m) => m[1])
          );
          for (const assetPath of assetPaths) {
            await fetch(`${base}${assetPath}`).catch(() => undefined);
          }
          console.log(`[OmniRun] Dev bundle warmed (${assetPaths.size} static chunks ready)`);
        } catch {
          // ignore warmup errors
        }
      });
    }
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    observability.setDraining(true);
    console.log(
      `[OmniRun] Received ${signal}, draining ${observability.getInFlightRequests()} in-flight request(s) before stopping child processes...`
    );

    // Stop accepting new TCP connections immediately
    server.close();

    // Drain in-flight HTTP requests up to 8 seconds
    const drainDeadline = Date.now() + 8000;
    while (observability.getInFlightRequests() > 0 && Date.now() < drainDeadline) {
      await new Promise((r) => setTimeout(r, 150));
    }

    await Promise.all([
      llamaManager.shutdownAll(),
      trainManager.shutdown(),
      mergeManager.shutdown(),
      scratchManager.shutdown(),
      benchmarkManager.shutdown(),
    ]);
    observability.log('info', 'lifecycle', `Graceful shutdown completed (${signal}).`);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('[OmniRun] Fatal startup error:', err);
  process.exit(1);
});
