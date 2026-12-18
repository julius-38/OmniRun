'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  FileText,
  FolderLock,
  Globe,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { authFetch } from '@/lib/authClient';
import type {
  ApiKeyScope,
  ApiKeyView,
  AuditLogEntry,
  EncryptedSecretView,
  NetworkPostureInfo,
  SecurityPolicyConfig,
  SecurityRole,
  SecurityUserView,
  TenantUsageSnapshot,
} from '@/lib/types';

type SecuritySubTab = 'policy' | 'users' | 'apikeys' | 'vault' | 'audit';

const ALL_SCOPES: ApiKeyScope[] = [
  'inference',
  'tools',
  'models',
  'benchmark',
  'train',
  'build',
  'admin',
];

const ROLES: SecurityRole[] = ['admin', 'operator', 'member', 'viewer'];

const SECRET_PRESETS = [
  { name: 'GEMINI_API_KEY', description: 'Cloud inference, multimodal, and voice TTS/STT fallback' },
  { name: 'HOME_ASSISTANT_TOKEN', description: 'Long-lived bearer token for Home Assistant tool' },
  { name: 'HF_TOKEN', description: 'Hugging Face access token for gated GGUF models' },
];

interface SecurityStudioProps {
  currentUser: SecurityUserView;
  network: NetworkPostureInfo;
  policy: SecurityPolicyConfig;
  onPolicyUpdated: (policy: SecurityPolicyConfig, network: NetworkPostureInfo) => void;
}

export function SecurityStudio({
  currentUser,
  network,
  policy,
  onPolicyUpdated,
}: SecurityStudioProps) {
  const isAdmin = currentUser.role === 'admin';
  const [subTab, setSubTab] = useState<SecuritySubTab>('policy');
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Usage & Policy state
  const [usage, setUsage] = useState<TenantUsageSnapshot | null>(null);
  const [corsInput, setCorsInput] = useState(policy.corsAllowedOrigins.join('\n'));
  const [requireAuthOnLoopback, setRequireAuthOnLoopback] = useState(
    policy.requireAuthOnLoopback
  );
  const [defaultRpm, setDefaultRpm] = useState(policy.defaultLimits.rpm);
  const [defaultMaxTokens, setDefaultMaxTokens] = useState(
    policy.defaultLimits.maxTokensPerRequest
  );
  const [defaultDailyQuota, setDefaultDailyQuota] = useState(
    policy.defaultLimits.dailyTokenQuota
  );
  const [savingPolicy, setSavingPolicy] = useState(false);

  // Users state
  const [users, setUsers] = useState<SecurityUserView[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [newUser, setNewUser] = useState({
    username: '',
    displayName: '',
    password: '',
    role: 'member' as SecurityRole,
    allowedModels: '*',
    allowedTools: '*',
    rpm: policy.defaultLimits.rpm,
    maxTokensPerRequest: policy.defaultLimits.maxTokensPerRequest,
    dailyTokenQuota: policy.defaultLimits.dailyTokenQuota,
  });
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{
    displayName: string;
    role: SecurityRole;
    disabled: boolean;
    password: string;
    allowedModels: string;
    allowedTools: string;
    rpm: number;
    maxTokensPerRequest: number;
    dailyTokenQuota: number;
  } | null>(null);

  // API Keys state
  const [apiKeys, setApiKeys] = useState<ApiKeyView[]>([]);
  const [loadingKeys, setLoadingKeys] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [keyTargetUserId, setKeyTargetUserId] = useState(currentUser.id);
  const [keyScopes, setKeyScopes] = useState<ApiKeyScope[]>(['inference', 'tools']);
  const [keyExpiresDays, setKeyExpiresDays] = useState<string>('90');
  const [keyRpmOverride, setKeyRpmOverride] = useState<string>('');
  const [keyQuotaOverride, setKeyQuotaOverride] = useState<string>('');
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  // Vault state
  const [secrets, setSecrets] = useState<EncryptedSecretView[]>([]);
  const [masterKeySource, setMasterKeySource] = useState<'env' | 'local-keyfile'>(
    network.masterKeySource
  );
  const [secretName, setSecretName] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [secretDesc, setSecretDesc] = useState('');

  // Audit log state
  const [auditEntries, setAuditEntries] = useState<AuditLogEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [auditActorFilter, setAuditActorFilter] = useState('');
  const [auditActionFilter, setAuditActionFilter] = useState('');
  const [auditOutcomeFilter, setAuditOutcomeFilter] = useState<'all' | 'allow' | 'deny' | 'error'>(
    'all'
  );

  const flash = useCallback((type: 'ok' | 'err', text: string) => {
    setStatusMsg({ type, text });
  }, []);

  const loadUsage = useCallback(async () => {
    try {
      const res = await authFetch('/api/tenant/usage', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as { usage?: TenantUsageSnapshot };
        if (data.usage) setUsage(data.usage);
      }
    } catch {
      // ignore transient errors
    }
  }, []);

  const loadUsers = useCallback(async () => {
    if (!isAdmin) return;
    setLoadingUsers(true);
    try {
      const res = await authFetch('/api/security/users', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as { users: SecurityUserView[] };
        setUsers(data.users ?? []);
      }
    } finally {
      setLoadingUsers(false);
    }
  }, [isAdmin]);

  const loadApiKeys = useCallback(async () => {
    setLoadingKeys(true);
    try {
      const res = await authFetch('/api/security/apikeys', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as { apiKeys: ApiKeyView[] };
        setApiKeys(data.apiKeys ?? []);
      }
    } finally {
      setLoadingKeys(false);
    }
  }, []);

  const loadSecrets = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const res = await authFetch('/api/security/secrets', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as {
          secrets: EncryptedSecretView[];
          masterKeySource?: 'env' | 'local-keyfile';
        };
        setSecrets(data.secrets ?? []);
        if (data.masterKeySource) setMasterKeySource(data.masterKeySource);
      }
    } catch {
      // ignore
    }
  }, [isAdmin]);

  const loadAudit = useCallback(async () => {
    if (!isAdmin) return;
    setLoadingAudit(true);
    try {
      const qs = new URLSearchParams();
      if (auditActorFilter.trim()) qs.set('actor', auditActorFilter.trim());
      if (auditActionFilter.trim()) qs.set('action', auditActionFilter.trim());
      if (auditOutcomeFilter !== 'all') qs.set('outcome', auditOutcomeFilter);
      qs.set('limit', '150');
      const res = await authFetch(`/api/security/audit?${qs.toString()}`, {
        cache: 'no-store',
      });
      if (res.ok) {
        const data = (await res.json()) as { entries: AuditLogEntry[] };
        setAuditEntries(data.entries ?? []);
      }
    } finally {
      setLoadingAudit(false);
    }
  }, [isAdmin, auditActorFilter, auditActionFilter, auditOutcomeFilter]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadUsage();
      void loadApiKeys();
      if (isAdmin) {
        void loadUsers();
        void loadSecrets();
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [isAdmin, loadUsage, loadApiKeys, loadUsers, loadSecrets]);

  useEffect(() => {
    if (subTab !== 'audit' || !isAdmin) return;
    const timer = setTimeout(() => {
      void loadAudit();
    }, 0);
    return () => clearTimeout(timer);
  }, [subTab, isAdmin, loadAudit]);

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    setSavingPolicy(true);
    setStatusMsg(null);
    try {
      const corsAllowedOrigins = corsInput
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await authFetch('/api/security/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          corsAllowedOrigins,
          requireAuthOnLoopback,
          defaultLimits: {
            rpm: Number(defaultRpm),
            maxTokensPerRequest: Number(defaultMaxTokens),
            dailyTokenQuota: Number(defaultDailyQuota),
          },
        }),
      });
      const data = (await res.json()) as {
        policy?: SecurityPolicyConfig;
        network?: NetworkPostureInfo;
        error?: string;
      };
      if (!res.ok || !data.policy || !data.network) {
        flash('err', data.error || 'Failed to save security policy.');
        return;
      }
      onPolicyUpdated(data.policy, data.network);
      flash('ok', 'Security policy updated and persisted.');
    } catch {
      flash('err', 'Network error while saving security policy.');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    const allowedModels = newUser.allowedModels
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const allowedTools = newUser.allowedTools
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await authFetch('/api/security/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: newUser.username,
        displayName: newUser.displayName || newUser.username,
        password: newUser.password,
        role: newUser.role,
        allowedModels: allowedModels.length ? allowedModels : ['*'],
        allowedTools: allowedTools.length ? allowedTools : [],
        limits: {
          rpm: Number(newUser.rpm),
          maxTokensPerRequest: Number(newUser.maxTokensPerRequest),
          dailyTokenQuota: Number(newUser.dailyTokenQuota),
        },
      }),
    });
    const data = (await res.json()) as { user?: SecurityUserView; error?: string };
    if (!res.ok) {
      flash('err', data.error || 'Failed to create user.');
      return;
    }
    setNewUser({
      username: '',
      displayName: '',
      password: '',
      role: 'member',
      allowedModels: '*',
      allowedTools: '*',
      rpm: policy.defaultLimits.rpm,
      maxTokensPerRequest: policy.defaultLimits.maxTokensPerRequest,
      dailyTokenQuota: policy.defaultLimits.dailyTokenQuota,
    });
    await loadUsers();
    flash('ok', `Created user "${data.user?.username}" with isolated tenant storage.`);
  };

  const startEditUser = (u: SecurityUserView) => {
    setEditingUserId(u.id);
    setEditDraft({
      displayName: u.displayName,
      role: u.role,
      disabled: u.disabled,
      password: '',
      allowedModels: u.allowedModels.join(', '),
      allowedTools: u.allowedTools.join(', '),
      rpm: u.limits.rpm,
      maxTokensPerRequest: u.limits.maxTokensPerRequest,
      dailyTokenQuota: u.limits.dailyTokenQuota,
    });
  };

  const handleSaveUserEdit = async () => {
    if (!editingUserId || !editDraft) return;
    setStatusMsg(null);
    const res = await authFetch(`/api/security/users/${encodeURIComponent(editingUserId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        displayName: editDraft.displayName,
        role: editDraft.role,
        disabled: editDraft.disabled,
        ...(editDraft.password.trim() ? { password: editDraft.password.trim() } : {}),
        allowedModels: editDraft.allowedModels
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        allowedTools: editDraft.allowedTools
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        limits: {
          rpm: Number(editDraft.rpm),
          maxTokensPerRequest: Number(editDraft.maxTokensPerRequest),
          dailyTokenQuota: Number(editDraft.dailyTokenQuota),
        },
      }),
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      flash('err', data.error || 'Failed to update user.');
      return;
    }
    setEditingUserId(null);
    setEditDraft(null);
    await loadUsers();
    flash('ok', 'User permissions and quota limits updated.');
  };

  const handleDeleteUser = async (userId: string, username: string) => {
    setStatusMsg(null);
    const res = await authFetch(`/api/security/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      flash('err', data.error || 'Failed to delete user.');
      return;
    }
    await loadUsers();
    flash('ok', `Deleted user "${username}" and revoked associated API keys.`);
  };

  const toggleScope = (scope: ApiKeyScope) => {
    setKeyScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  };

  const handleCreateApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    setRevealedKey(null);
    const res = await authFetch('/api/security/apikeys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: keyName.trim() || 'Client Key',
        targetUserId: isAdmin ? keyTargetUserId : undefined,
        scopes: keyScopes,
        expiresInDays: keyExpiresDays.trim() ? Number(keyExpiresDays) : null,
        rpmOverride: keyRpmOverride.trim() ? Number(keyRpmOverride) : null,
        dailyTokenQuotaOverride: keyQuotaOverride.trim() ? Number(keyQuotaOverride) : null,
      }),
    });
    const data = (await res.json()) as { plaintextKey?: string; error?: string };
    if (!res.ok || !data.plaintextKey) {
      flash('err', data.error || 'Failed to create API key.');
      return;
    }
    setRevealedKey(data.plaintextKey);
    setKeyName('');
    setKeyRpmOverride('');
    setKeyQuotaOverride('');
    await loadApiKeys();
    flash('ok', 'API key created. Copy it now — it will not be displayed again.');
  };

  const handleRevokeApiKey = async (keyId: string) => {
    setStatusMsg(null);
    const res = await authFetch(`/api/security/apikeys/${encodeURIComponent(keyId)}`, {
      method: 'DELETE',
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      flash('err', data.error || 'Failed to revoke API key.');
      return;
    }
    await loadApiKeys();
    flash('ok', 'API key revoked.');
  };

  const handleSaveSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    const res = await authFetch('/api/security/secrets', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: secretName,
        value: secretValue,
        description: secretDesc,
      }),
    });
    const data = (await res.json()) as { secret?: EncryptedSecretView; error?: string };
    if (!res.ok) {
      flash('err', data.error || 'Failed to encrypt and save secret.');
      return;
    }
    setSecretName('');
    setSecretValue('');
    setSecretDesc('');
    await loadSecrets();
    flash('ok', `Secret "${data.secret?.name}" encrypted with AES-256-GCM and stored.`);
  };

  const handleDeleteSecret = async (name: string) => {
    setStatusMsg(null);
    const res = await authFetch(`/api/security/secrets/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      flash('err', data.error || 'Failed to delete secret.');
      return;
    }
    await loadSecrets();
    flash('ok', `Removed encrypted secret "${name}".`);
  };

  const exportAudit = (format: 'json' | 'csv') => {
    let content = '';
    let mime = 'application/json';
    if (format === 'json') {
      content = JSON.stringify(auditEntries, null, 2);
    } else {
      mime = 'text/csv';
      const header = 'timestamp,actorUsername,actorRole,authMethod,action,resource,outcome,ip,detail';
      const rows = auditEntries.map((e) =>
        [
          e.timestamp,
          e.actorUsername,
          e.actorRole,
          e.authMethod,
          e.action,
          e.resource,
          e.outcome,
          e.ip,
          e.detail ?? '',
        ]
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
          .join(',')
      );
      content = [header, ...rows].join('\n');
    }
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `omnirun-audit-${new Date().toISOString().slice(0, 10)}.${format}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const copyPlaintextKey = async () => {
    if (!revealedKey) return;
    await navigator.clipboard.writeText(revealedKey);
    setCopiedKey(true);
    setTimeout(() => setCopiedKey(false), 1800);
  };

  const rpmPct = usage ? Math.min(100, Math.round((usage.requestsLastMinute / Math.max(1, usage.rpmLimit)) * 100)) : 0;
  const quotaPct = usage ? Math.min(100, Math.round((usage.tokensUsedToday / Math.max(1, usage.dailyTokenQuota)) * 100)) : 0;

  return (
    <div className="space-y-4">
      {/* Sub-navigation & status header */}
      <div
        className="rounded-xl border p-4 flex flex-wrap items-center justify-between gap-3"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
        }}
      >
        <div className="flex items-center gap-3">
          <div
            className="w-9 h-9 rounded-lg border flex items-center justify-center"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--accent)',
            }}
          >
            <Shield className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold">Security, Tenancy & Access Control</h2>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Signed in as <span className="font-mono">{currentUser.username}</span> (
              <span className="uppercase text-[10px] font-semibold">{currentUser.role}</span>)
              {' · '}Workspace <code className="font-mono text-[11px]">{currentUser.tenantDir}</code>
            </p>
          </div>
        </div>

        <div
          className="flex flex-wrap items-center gap-1 p-1 rounded-lg border"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          {(
            [
              { id: 'policy', label: 'Posture & Policy', icon: ShieldCheck, adminOnly: false },
              { id: 'users', label: 'Users & RBAC', icon: Users, adminOnly: true },
              { id: 'apikeys', label: 'API Keys', icon: KeyRound, adminOnly: false },
              { id: 'vault', label: 'Secrets Vault', icon: Lock, adminOnly: true },
              { id: 'audit', label: 'Audit Log', icon: FileText, adminOnly: true },
            ] as const
          )
            .filter((item) => !item.adminOnly || isAdmin)
            .map((item) => {
              const Icon = item.icon;
              const active = subTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setSubTab(item.id);
                    setStatusMsg(null);
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--bg-surface)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    border: active ? '1px solid var(--border-subtle)' : '1px solid transparent',
                  }}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{item.label}</span>
                </button>
              );
            })}
        </div>
      </div>

      {statusMsg && (
        <div
          className="rounded-lg border px-3.5 py-2.5 text-xs flex items-center justify-between gap-3"
          style={{
            backgroundColor:
              statusMsg.type === 'ok' ? 'rgba(34, 197, 94, 0.08)' : 'rgba(239, 68, 68, 0.08)',
            borderColor:
              statusMsg.type === 'ok' ? 'rgba(34, 197, 94, 0.35)' : 'rgba(239, 68, 68, 0.35)',
            color: statusMsg.type === 'ok' ? 'var(--status-local-text)' : '#f87171',
          }}
        >
          <div className="flex items-center gap-2">
            {statusMsg.type === 'ok' ? (
              <ShieldCheck className="w-4 h-4 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" />
            )}
            <span>{statusMsg.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusMsg(null)}
            className="opacity-70 hover:opacity-100"
            aria-label="Dismiss notification"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* SUB-TAB 1: POSTURE & POLICY */}
      {subTab === 'policy' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Network Posture + Tenant Usage */}
          <div className="space-y-4">
            <div
              className="rounded-xl border p-4 space-y-3"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider">
                  Network & Transport Posture
                </h3>
                <span
                  className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded border"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                    color: network.isLoopbackOnly ? 'var(--status-local-text)' : 'var(--status-warn-text)',
                  }}
                >
                  {network.host}:{network.port}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <div
                  className="rounded-lg border p-3"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    Bind Scope
                  </div>
                  <div className="mt-1 font-medium flex items-center gap-1.5">
                    {network.isLoopbackOnly ? (
                      <Lock className="w-3.5 h-3.5" style={{ color: 'var(--status-local-text)' }} />
                    ) : (
                      <Globe className="w-3.5 h-3.5" style={{ color: 'var(--status-warn-text)' }} />
                    )}
                    <span>{network.isLoopbackOnly ? 'Loopback Only' : 'Network Interface'}</span>
                  </div>
                </div>

                <div
                  className="rounded-lg border p-3"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    API Authentication
                  </div>
                  <div className="mt-1 font-medium flex items-center gap-1.5">
                    {network.authEnforced ? (
                      <ShieldCheck
                        className="w-3.5 h-3.5"
                        style={{ color: 'var(--status-local-text)' }}
                      />
                    ) : (
                      <ShieldAlert
                        className="w-3.5 h-3.5"
                        style={{ color: 'var(--status-warn-text)' }}
                      />
                    )}
                    <span>{network.authEnforced ? 'Enforced' : 'Loopback Bypass'}</span>
                  </div>
                </div>

                <div
                  className="rounded-lg border p-3"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    Vault Master Key
                  </div>
                  <div className="mt-1 font-mono text-[11px]">
                    {network.masterKeySource === 'env'
                      ? 'OMNIRUN_MASTER_KEY'
                      : 'Local 0600 Keyfile'}
                  </div>
                </div>

                <div
                  className="rounded-lg border p-3"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    Isolated Tenant Dir
                  </div>
                  <div className="mt-1 font-mono text-[11px] truncate" title={currentUser.tenantDir}>
                    {currentUser.tenantDir}
                  </div>
                </div>
              </div>
            </div>

            {/* Current User Quotas & Permissions */}
            <div
              className="rounded-xl border p-4 space-y-3"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider">
                  Your Tenant Quota & Permissions
                </h3>
                <button
                  type="button"
                  onClick={() => void loadUsage()}
                  className="text-xs flex items-center gap-1 opacity-75 hover:opacity-100"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Refresh</span>
                </button>
              </div>

              {usage && (
                <div className="space-y-3">
                  <div>
                    <div className="flex justify-between text-xs mb-1">
                      <span style={{ color: 'var(--text-secondary)' }}>
                        Requests / Minute (60s window)
                      </span>
                      <span className="font-mono tabular-nums">
                        {usage.requestsLastMinute} / {usage.rpmLimit} RPM
                      </span>
                    </div>
                    <div
                      className="h-2 rounded-full overflow-hidden"
                      style={{ backgroundColor: 'var(--bg-subtle)' }}
                    >
                      <div
                        className="h-full transition-all"
                        style={{
                          width: `${rpmPct}%`,
                          backgroundColor: rpmPct > 85 ? '#f87171' : 'var(--accent)',
                        }}
                      />
                    </div>
                  </div>

                  <div>
                    <div className="flex justify-between text-xs mb-1">
                      <span style={{ color: 'var(--text-secondary)' }}>
                        Daily Token Quota ({usage.dateUtc} UTC)
                      </span>
                      <span className="font-mono tabular-nums">
                        {usage.tokensUsedToday.toLocaleString()} /{' '}
                        {usage.dailyTokenQuota.toLocaleString()}
                      </span>
                    </div>
                    <div
                      className="h-2 rounded-full overflow-hidden"
                      style={{ backgroundColor: 'var(--bg-subtle)' }}
                    >
                      <div
                        className="h-full transition-all"
                        style={{
                          width: `${quotaPct}%`,
                          backgroundColor: quotaPct > 85 ? '#f87171' : 'var(--status-local-text)',
                        }}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2 pt-1 text-xs">
                    <div
                      className="rounded-lg border p-2.5"
                      style={{
                        backgroundColor: 'var(--bg-subtle)',
                        borderColor: 'var(--border-subtle)',
                      }}
                    >
                      <div className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                        Max Tokens / Req
                      </div>
                      <div className="font-mono tabular-nums font-medium mt-0.5">
                        {usage.maxTokensPerRequest.toLocaleString()}
                      </div>
                    </div>
                    <div
                      className="rounded-lg border p-2.5"
                      style={{
                        backgroundColor: 'var(--bg-subtle)',
                        borderColor: 'var(--border-subtle)',
                      }}
                    >
                      <div className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                        Allowed Models
                      </div>
                      <div className="font-mono text-[11px] truncate mt-0.5">
                        {currentUser.allowedModels.join(', ') || 'None'}
                      </div>
                    </div>
                    <div
                      className="rounded-lg border p-2.5"
                      style={{
                        backgroundColor: 'var(--bg-subtle)',
                        borderColor: 'var(--border-subtle)',
                      }}
                    >
                      <div className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                        Allowed Tools
                      </div>
                      <div className="font-mono text-[11px] truncate mt-0.5">
                        {currentUser.allowedTools.join(', ') || 'None'}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* CORS, CSRF & Rate Limit Policy Form */}
          <form
            onSubmit={handleSavePolicy}
            className="rounded-xl border p-4 space-y-4"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider">
                CORS, Loopback Auth & Default Limits
              </h3>
              {!isAdmin && (
                <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  Admin required to edit
                </span>
              )}
            </div>

            <div>
              <label
                className="block text-[11px] font-medium mb-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                Allowed CORS Origins (one per line, exact http:// or https:// origins — no *)
              </label>
              <textarea
                rows={4}
                value={corsInput}
                onChange={(e) => setCorsInput(e.target.value)}
                disabled={!isAdmin}
                placeholder={'https://dashboard.internal.lan\nhttp://localhost:5173'}
                className="w-full px-3 py-2 rounded-lg border text-xs font-mono outline-none disabled:opacity-60"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
              <p className="text-[11px] mt-1" style={{ color: 'var(--text-secondary)' }}>
                Same-origin requests are always allowed. Disallowed browser origins receive HTTP 403
                and are logged in the audit trail.
              </p>
            </div>

            <label
              className="flex items-start gap-2.5 rounded-lg border p-3 cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <input
                type="checkbox"
                checked={network.isLoopbackOnly ? requireAuthOnLoopback : true}
                disabled={!isAdmin || !network.isLoopbackOnly}
                onChange={(e) => setRequireAuthOnLoopback(e.target.checked)}
                className="mt-0.5"
              />
              <div className="text-xs">
                <div className="font-medium">Require authentication on localhost (127.0.0.1)</div>
                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  {network.isLoopbackOnly
                    ? 'Recommended. Keep enabled so local browser tabs and scripts must present credentials.'
                    : 'Locked ON because OmniRun is bound to a non-loopback network interface.'}
                </div>
              </div>
            </label>

            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label
                  className="block text-[11px] mb-1"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Default RPM
                </label>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  value={defaultRpm}
                  disabled={!isAdmin}
                  onChange={(e) => setDefaultRpm(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
              <div>
                <label
                  className="block text-[11px] mb-1"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Max Tokens / Req
                </label>
                <input
                  type="number"
                  min={64}
                  max={65536}
                  value={defaultMaxTokens}
                  disabled={!isAdmin}
                  onChange={(e) => setDefaultMaxTokens(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
              <div>
                <label
                  className="block text-[11px] mb-1"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Daily Token Quota
                </label>
                <input
                  type="number"
                  min={1000}
                  max={50000000}
                  value={defaultDailyQuota}
                  disabled={!isAdmin}
                  onChange={(e) => setDefaultDailyQuota(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
            </div>

            {isAdmin && (
              <button
                type="submit"
                disabled={savingPolicy}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium disabled:opacity-50"
                style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
              >
                <Save className="w-3.5 h-3.5" />
                <span>{savingPolicy ? 'Saving Policy...' : 'Save Security Policy'}</span>
              </button>
            )}
          </form>
        </div>
      )}

      {/* SUB-TAB 2: USERS & RBAC */}
      {subTab === 'users' && isAdmin && (
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
          {/* Create User Form */}
          <form
            onSubmit={handleCreateUser}
            className="rounded-xl border p-4 space-y-3"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <h3 className="text-xs font-semibold uppercase tracking-wider flex items-center gap-1.5">
              <UserPlus className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
              <span>Provision Tenant Account</span>
            </h3>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Username
                </label>
                <input
                  type="text"
                  required
                  value={newUser.username}
                  onChange={(e) => setNewUser({ ...newUser, username: e.target.value })}
                  placeholder="alice"
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
              <div>
                <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Role
                </label>
                <select
                  value={newUser.role}
                  onChange={(e) =>
                    setNewUser({ ...newUser, role: e.target.value as SecurityRole })
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Display Name
                </label>
                <input
                  type="text"
                  value={newUser.displayName}
                  onChange={(e) => setNewUser({ ...newUser, displayName: e.target.value })}
                  placeholder="Alice Chen"
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
              <div>
                <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Password (8+ chars)
                </label>
                <input
                  type="password"
                  required
                  value={newUser.password}
                  onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
                  placeholder="••••••••"
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                Allowed Models (comma-separated, supports * wildcard)
              </label>
              <input
                type="text"
                value={newUser.allowedModels}
                onChange={(e) => setNewUser({ ...newUser, allowedModels: e.target.value })}
                placeholder="*, local-fast, local-*"
                className="w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                }}
              />
            </div>

            <div>
              <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                Allowed Tools (comma-separated, supports * wildcard)
              </label>
              <input
                type="text"
                value={newUser.allowedTools}
                onChange={(e) => setNewUser({ ...newUser, allowedTools: e.target.value })}
                placeholder="*, weather_time, rss_read"
                className="w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                }}
              />
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block text-[10px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  RPM Limit
                </label>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  value={newUser.rpm}
                  onChange={(e) => setNewUser({ ...newUser, rpm: Number(e.target.value) })}
                  className="w-full px-2 py-1.5 rounded-lg border text-xs font-mono tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
              <div>
                <label className="block text-[10px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Max Tokens
                </label>
                <input
                  type="number"
                  min={64}
                  max={65536}
                  value={newUser.maxTokensPerRequest}
                  onChange={(e) =>
                    setNewUser({ ...newUser, maxTokensPerRequest: Number(e.target.value) })
                  }
                  className="w-full px-2 py-1.5 rounded-lg border text-xs font-mono tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
              <div>
                <label className="block text-[10px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Daily Quota
                </label>
                <input
                  type="number"
                  min={1000}
                  max={50000000}
                  value={newUser.dailyTokenQuota}
                  onChange={(e) =>
                    setNewUser({ ...newUser, dailyTokenQuota: Number(e.target.value) })
                  }
                  className="w-full px-2 py-1.5 rounded-lg border text-xs font-mono tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
            </div>

            <button
              type="submit"
              className="w-full flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg text-xs font-medium"
              style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Create Account</span>
            </button>
          </form>

          {/* Accounts Table */}
          <div
            className="xl:col-span-2 rounded-xl border p-4 space-y-3"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider">
                Tenant Accounts ({users.length})
              </h3>
              <button
                type="button"
                onClick={() => void loadUsers()}
                disabled={loadingUsers}
                className="text-xs flex items-center gap-1 opacity-75 hover:opacity-100"
                style={{ color: 'var(--text-secondary)' }}
              >
                <RefreshCw className={`w-3 h-3 ${loadingUsers ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            <div className="space-y-2.5">
              {users.map((u) => {
                const isEditing = editingUserId === u.id && editDraft !== null;
                return (
                  <div
                    key={u.id}
                    className="rounded-lg border p-3 space-y-2"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-semibold">{u.username}</span>
                        <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                          ({u.displayName})
                        </span>
                        <span
                          className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded border"
                          style={{
                            borderColor: 'var(--border-subtle)',
                            color: u.role === 'admin' ? 'var(--accent)' : 'var(--text-primary)',
                          }}
                        >
                          {u.role}
                        </span>
                        {u.disabled && (
                          <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-red-500/15 text-red-400">
                            disabled
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        {!isEditing ? (
                          <>
                            <button
                              type="button"
                              onClick={() => startEditUser(u)}
                              className="px-2 py-1 rounded border text-[11px] hover:opacity-90"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              Edit
                            </button>
                            {u.id !== currentUser.id && (
                              <button
                                type="button"
                                onClick={() => void handleDeleteUser(u.id, u.username)}
                                className="p-1 rounded border text-red-400 hover:bg-red-500/10"
                                style={{ borderColor: 'var(--border-subtle)' }}
                                title="Delete user"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleSaveUserEdit()}
                              className="px-2.5 py-1 rounded text-[11px] font-medium"
                              style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingUserId(null);
                                setEditDraft(null);
                              }}
                              className="px-2 py-1 rounded border text-[11px]"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              Cancel
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {!isEditing ? (
                      <div
                        className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] font-mono"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <div className="truncate">
                          Models: <span style={{ color: 'var(--text-primary)' }}>{u.allowedModels.join(', ') || 'none'}</span>
                        </div>
                        <div className="truncate">
                          Tools: <span style={{ color: 'var(--text-primary)' }}>{u.allowedTools.join(', ') || 'none'}</span>
                        </div>
                        <div className="tabular-nums">
                          {u.limits.rpm} RPM · {u.limits.maxTokensPerRequest} max ·{' '}
                          {(u.limits.dailyTokenQuota / 1000).toFixed(0)}k/day
                        </div>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-xs">
                        <div>
                          <label className="block text-[10px] mb-0.5" style={{ color: 'var(--text-secondary)' }}>
                            Role
                          </label>
                          <select
                            value={editDraft.role}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, role: e.target.value as SecurityRole })
                            }
                            className="w-full px-2 py-1 rounded border text-xs"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              borderColor: 'var(--border-subtle)',
                            }}
                          >
                            {ROLES.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-[10px] mb-0.5" style={{ color: 'var(--text-secondary)' }}>
                            Reset Password (optional)
                          </label>
                          <input
                            type="password"
                            value={editDraft.password}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, password: e.target.value })
                            }
                            placeholder="Leave blank to keep current"
                            className="w-full px-2 py-1 rounded border text-xs"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              borderColor: 'var(--border-subtle)',
                            }}
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] mb-0.5" style={{ color: 'var(--text-secondary)' }}>
                            Allowed Models
                          </label>
                          <input
                            type="text"
                            value={editDraft.allowedModels}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, allowedModels: e.target.value })
                            }
                            className="w-full px-2 py-1 rounded border text-xs font-mono"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              borderColor: 'var(--border-subtle)',
                            }}
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] mb-0.5" style={{ color: 'var(--text-secondary)' }}>
                            Allowed Tools
                          </label>
                          <input
                            type="text"
                            value={editDraft.allowedTools}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, allowedTools: e.target.value })
                            }
                            className="w-full px-2 py-1 rounded border text-xs font-mono"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              borderColor: 'var(--border-subtle)',
                            }}
                          />
                        </div>
                        <div className="sm:col-span-2 grid grid-cols-4 gap-2 items-end">
                          <div>
                            <label className="block text-[10px] mb-0.5" style={{ color: 'var(--text-secondary)' }}>
                              RPM
                            </label>
                            <input
                              type="number"
                              value={editDraft.rpm}
                              onChange={(e) =>
                                setEditDraft({ ...editDraft, rpm: Number(e.target.value) })
                              }
                              className="w-full px-2 py-1 rounded border text-xs font-mono"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                borderColor: 'var(--border-subtle)',
                              }}
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] mb-0.5" style={{ color: 'var(--text-secondary)' }}>
                              Max Tokens
                            </label>
                            <input
                              type="number"
                              value={editDraft.maxTokensPerRequest}
                              onChange={(e) =>
                                setEditDraft({
                                  ...editDraft,
                                  maxTokensPerRequest: Number(e.target.value),
                                })
                              }
                              className="w-full px-2 py-1 rounded border text-xs font-mono"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                borderColor: 'var(--border-subtle)',
                              }}
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] mb-0.5" style={{ color: 'var(--text-secondary)' }}>
                              Daily Quota
                            </label>
                            <input
                              type="number"
                              value={editDraft.dailyTokenQuota}
                              onChange={(e) =>
                                setEditDraft({
                                  ...editDraft,
                                  dailyTokenQuota: Number(e.target.value),
                                })
                              }
                              className="w-full px-2 py-1 rounded border text-xs font-mono"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                borderColor: 'var(--border-subtle)',
                              }}
                            />
                          </div>
                          <label className="flex items-center gap-1.5 text-xs pb-1 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={editDraft.disabled}
                              onChange={(e) =>
                                setEditDraft({ ...editDraft, disabled: e.target.checked })
                              }
                            />
                            <span>Disabled</span>
                          </label>
                        </div>
                      </div>
                    )}

                    <div
                      className="flex items-center gap-1.5 text-[10px] font-mono"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <FolderLock className="w-3 h-3" />
                      <span>Tenant storage: {u.tenantDir}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* SUB-TAB 3: API KEYS */}
      {subTab === 'apikeys' && (
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
          <form
            onSubmit={handleCreateApiKey}
            className="rounded-xl border p-4 space-y-3"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <h3 className="text-xs font-semibold uppercase tracking-wider flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
              <span>Mint Scoped API Key</span>
            </h3>

            <div>
              <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                Key Label
              </label>
              <input
                type="text"
                required
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                placeholder="Cursor IDE / OpenWebUI"
                className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                }}
              />
            </div>

            {isAdmin && users.length > 0 && (
              <div>
                <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Owner Account
                </label>
                <select
                  value={keyTargetUserId}
                  onChange={(e) => setKeyTargetUserId(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.username} ({u.role})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="block text-[11px] mb-1.5" style={{ color: 'var(--text-secondary)' }}>
                Allowed Scopes
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {ALL_SCOPES.map((scope) => (
                  <label
                    key={scope}
                    className="flex items-center gap-1.5 px-2 py-1.5 rounded border text-xs font-mono cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      borderColor: keyScopes.includes(scope)
                        ? 'var(--accent)'
                        : 'var(--border-subtle)',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={keyScopes.includes(scope)}
                      onChange={() => toggleScope(scope)}
                    />
                    <span>{scope}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block text-[10px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Expires (days)
                </label>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={keyExpiresDays}
                  onChange={(e) => setKeyExpiresDays(e.target.value)}
                  placeholder="90"
                  className="w-full px-2 py-1.5 rounded-lg border text-xs font-mono"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
              <div>
                <label className="block text-[10px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  RPM Cap
                </label>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  value={keyRpmOverride}
                  onChange={(e) => setKeyRpmOverride(e.target.value)}
                  placeholder="inherit"
                  className="w-full px-2 py-1.5 rounded-lg border text-xs font-mono"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
              <div>
                <label className="block text-[10px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Daily Tokens
                </label>
                <input
                  type="number"
                  min={1000}
                  value={keyQuotaOverride}
                  onChange={(e) => setKeyQuotaOverride(e.target.value)}
                  placeholder="inherit"
                  className="w-full px-2 py-1.5 rounded-lg border text-xs font-mono"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={currentUser.role === 'viewer'}
              className="w-full flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg text-xs font-medium disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Generate API Key</span>
            </button>
          </form>

          <div
            className="xl:col-span-2 rounded-xl border p-4 space-y-3"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider">
                Issued Keys ({apiKeys.length})
              </h3>
              <button
                type="button"
                onClick={() => void loadApiKeys()}
                disabled={loadingKeys}
                className="text-xs flex items-center gap-1 opacity-75 hover:opacity-100"
                style={{ color: 'var(--text-secondary)' }}
              >
                <RefreshCw className={`w-3 h-3 ${loadingKeys ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            {revealedKey && (
              <div
                className="rounded-lg border p-3 space-y-2"
                style={{
                  backgroundColor: 'rgba(34, 197, 94, 0.08)',
                  borderColor: 'rgba(34, 197, 94, 0.35)',
                }}
              >
                <div className="text-xs font-medium" style={{ color: 'var(--status-local-text)' }}>
                  Copy your new API key now — only its SHA-256 hash is stored on disk:
                </div>
                <div className="flex items-center gap-2">
                  <code
                    className="flex-1 px-2.5 py-1.5 rounded border text-xs font-mono break-all"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    {revealedKey}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copyPlaintextKey()}
                    className="px-2.5 py-1.5 rounded border text-xs flex items-center gap-1"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    {copiedKey ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copiedKey ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>
            )}

            {apiKeys.length === 0 ? (
              <div
                className="rounded-lg border p-6 text-center text-xs"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                No API keys issued yet. Generate a scoped key for OpenAI-compatible SDK clients
                (<code className="font-mono">Authorization: Bearer sk-omnirun-...</code>).
              </div>
            ) : (
              <div className="space-y-2">
                {apiKeys.map((k) => (
                  <div
                    key={k.id}
                    className="rounded-lg border p-3 flex flex-wrap items-center justify-between gap-2"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      borderColor: 'var(--border-subtle)',
                      opacity: k.revoked ? 0.55 : 1,
                    }}
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-xs">
                        <span className="font-medium">{k.name}</span>
                        <code
                          className="text-[11px] font-mono px-1.5 py-0.5 rounded border"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          {k.prefix}
                        </code>
                        <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                          owner: <span className="font-mono">{k.username}</span>
                        </span>
                        {k.revoked && (
                          <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-red-500/15 text-red-400">
                            revoked
                          </span>
                        )}
                      </div>
                      <div
                        className="text-[11px] font-mono"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        scopes: {k.scopes.join(', ')}
                        {k.rpmOverride ? ` · ${k.rpmOverride} RPM` : ''}
                        {k.expiresAt ? ` · expires ${k.expiresAt.slice(0, 10)}` : ''}
                      </div>
                    </div>

                    {!k.revoked && (
                      <button
                        type="button"
                        onClick={() => void handleRevokeApiKey(k.id)}
                        className="px-2.5 py-1 rounded border text-xs text-red-400 hover:bg-red-500/10"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 4: ENCRYPTED SECRETS VAULT */}
      {subTab === 'vault' && isAdmin && (
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
          <form
            onSubmit={handleSaveSecret}
            className="rounded-xl border p-4 space-y-3"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <h3 className="text-xs font-semibold uppercase tracking-wider flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
              <span>Encrypt & Store Secret</span>
            </h3>

            <div className="flex flex-wrap gap-1.5">
              {SECRET_PRESETS.map((preset) => (
                <button
                  key={preset.name}
                  type="button"
                  onClick={() => {
                    setSecretName(preset.name);
                    setSecretDesc(preset.description);
                  }}
                  className="px-2 py-1 rounded border text-[10px] font-mono hover:opacity-90"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {preset.name}
                </button>
              ))}
            </div>

            <div>
              <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                Secret Name (UPPER_SNAKE_CASE)
              </label>
              <input
                type="text"
                required
                value={secretName}
                onChange={(e) => setSecretName(e.target.value.toUpperCase())}
                placeholder="GEMINI_API_KEY"
                className="w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                }}
              />
            </div>

            <div>
              <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                Secret Value (encrypted with AES-256-GCM at rest)
              </label>
              <input
                type="password"
                required
                value={secretValue}
                onChange={(e) => setSecretValue(e.target.value)}
                placeholder="Paste credential..."
                className="w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                }}
              />
            </div>

            <div>
              <label className="block text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
                Description
              </label>
              <input
                type="text"
                value={secretDesc}
                onChange={(e) => setSecretDesc(e.target.value)}
                placeholder="Used server-side only"
                className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                }}
              />
            </div>

            <button
              type="submit"
              className="w-full flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg text-xs font-medium"
              style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
            >
              <Lock className="w-3.5 h-3.5" />
              <span>Encrypt & Save Secret</span>
            </button>
          </form>

          <div
            className="xl:col-span-2 rounded-xl border p-4 space-y-3"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider">
                  Encrypted Secrets Vault ({secrets.length})
                </h3>
                <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  Stored in <code className="font-mono">~/.omnirun/security/secrets.enc.json</code>{' '}
                  (mode 0600, key source: <code className="font-mono">{masterKeySource}</code>).
                  Plaintext values are decrypted strictly on the server.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void loadSecrets()}
                className="text-xs flex items-center gap-1 opacity-75 hover:opacity-100"
                style={{ color: 'var(--text-secondary)' }}
              >
                <RefreshCw className="w-3 h-3" />
                <span>Refresh</span>
              </button>
            </div>

            {secrets.length === 0 ? (
              <div
                className="rounded-lg border p-6 text-center text-xs"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                No encrypted secrets stored yet. Process environment variables take precedence when
                present; vault entries act as an encrypted server-side fallback.
              </div>
            ) : (
              <div className="space-y-2">
                {secrets.map((s) => (
                  <div
                    key={s.name}
                    className="rounded-lg border p-3 flex items-center justify-between gap-3"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-2 text-xs">
                        <span className="font-mono font-semibold">{s.name}</span>
                        <code
                          className="text-[11px] font-mono px-1.5 py-0.5 rounded border"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          {s.maskedPreview}
                        </code>
                      </div>
                      <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        {s.description || 'Encrypted server-side secret'} · updated by{' '}
                        <span className="font-mono">{s.updatedBy}</span> on{' '}
                        {new Date(s.updatedAt).toLocaleString()}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleDeleteSecret(s.name)}
                      className="p-1.5 rounded border text-red-400 hover:bg-red-500/10 shrink-0"
                      style={{ borderColor: 'var(--border-subtle)' }}
                      title="Delete secret"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 5: AUDIT LOG */}
      {subTab === 'audit' && isAdmin && (
        <div
          className="rounded-xl border p-4 space-y-3"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider">
                Immutable Security Audit Trail
              </h3>
              <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                Append-only JSONL log stored at{' '}
                <code className="font-mono">~/.omnirun/security/audit.jsonl</code>
              </p>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => exportAudit('csv')}
                className="px-2.5 py-1.5 rounded-lg border text-xs flex items-center gap-1"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <Download className="w-3.5 h-3.5" />
                <span>CSV</span>
              </button>
              <button
                type="button"
                onClick={() => exportAudit('json')}
                className="px-2.5 py-1.5 rounded-lg border text-xs flex items-center gap-1"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <Download className="w-3.5 h-3.5" />
                <span>JSON</span>
              </button>
              <button
                type="button"
                onClick={() => void loadAudit()}
                disabled={loadingAudit}
                className="px-2.5 py-1.5 rounded-lg border text-xs flex items-center gap-1"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingAudit ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input
              type="text"
              value={auditActorFilter}
              onChange={(e) => setAuditActorFilter(e.target.value)}
              placeholder="Filter actor (e.g. admin)"
              className="px-2.5 py-1.5 rounded-lg border text-xs font-mono"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                borderColor: 'var(--border-subtle)',
              }}
            />
            <input
              type="text"
              value={auditActionFilter}
              onChange={(e) => setAuditActionFilter(e.target.value)}
              placeholder="Filter action or resource"
              className="px-2.5 py-1.5 rounded-lg border text-xs font-mono"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                borderColor: 'var(--border-subtle)',
              }}
            />
            <select
              value={auditOutcomeFilter}
              onChange={(e) =>
                setAuditOutcomeFilter(
                  e.target.value as 'all' | 'allow' | 'deny' | 'error'
                )
              }
              className="px-2.5 py-1.5 rounded-lg border text-xs"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <option value="all">All outcomes</option>
              <option value="allow">Allow</option>
              <option value="deny">Deny / Blocked</option>
              <option value="error">Error</option>
            </select>
          </div>

          <div
            className="rounded-lg border overflow-x-auto max-h-[460px] overflow-y-auto"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr
                  className="border-b text-[11px] uppercase tracking-wider"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <th className="py-2 px-3">Time</th>
                  <th className="py-2 px-3">Actor</th>
                  <th className="py-2 px-3">Action</th>
                  <th className="py-2 px-3">Resource</th>
                  <th className="py-2 px-3">Outcome</th>
                  <th className="py-2 px-3">Detail</th>
                </tr>
              </thead>
              <tbody className="font-mono text-[11px]">
                {auditEntries.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="py-6 text-center"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      No audit entries match the current filters.
                    </td>
                  </tr>
                ) : (
                  auditEntries.map((entry) => (
                    <tr
                      key={entry.id}
                      className="border-b last:border-b-0"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <td className="py-2 px-3 whitespace-nowrap tabular-nums">
                        {new Date(entry.timestamp).toLocaleTimeString()}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        {entry.actorUsername}{' '}
                        <span style={{ color: 'var(--text-secondary)' }}>({entry.actorRole})</span>
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">{entry.action}</td>
                      <td className="py-2 px-3 whitespace-nowrap">{entry.resource}</td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <span
                          className="px-1.5 py-0.5 rounded uppercase text-[10px]"
                          style={{
                            backgroundColor:
                              entry.outcome === 'allow'
                                ? 'rgba(34, 197, 94, 0.12)'
                                : entry.outcome === 'deny'
                                  ? 'rgba(239, 68, 68, 0.14)'
                                  : 'rgba(245, 158, 11, 0.14)',
                            color:
                              entry.outcome === 'allow'
                                ? 'var(--status-local-text)'
                                : entry.outcome === 'deny'
                                  ? '#f87171'
                                  : 'var(--status-warn-text)',
                          }}
                        >
                          {entry.outcome}
                        </span>
                      </td>
                      <td
                        className="py-2 px-3 max-w-xs truncate"
                        style={{ color: 'var(--text-secondary)' }}
                        title={entry.detail}
                      >
                        {entry.detail || entry.ip}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
