'use client';

import React, { useState } from 'react';
import {
  AlertCircle,
  Cpu,
  Globe,
  KeyRound,
  Lock,
  ShieldCheck,
  UserPlus,
} from 'lucide-react';
import { setSessionToken } from '@/lib/authClient';
import type {
  NetworkPostureInfo,
  SecurityPolicyConfig,
  SecurityUserView,
} from '@/lib/types';

interface AuthGateProps {
  setupRequired: boolean;
  network: NetworkPostureInfo;
  onAuthenticated: (payload: {
    token: string;
    user: SecurityUserView;
    network: NetworkPostureInfo;
    policy: SecurityPolicyConfig;
  }) => void;
}

export function AuthGate({ setupRequired, network, onAuthenticated }: AuthGateProps) {
  const [usernameInput, setUsernameInput] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState('Administrator');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const username = usernameInput ?? (setupRequired ? 'admin' : '');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!username.trim()) {
      setError('Username is required.');
      return;
    }
    if (setupRequired) {
      if (password.length < 8) {
        setError('Admin password must be at least 8 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    } else if (!password) {
      setError('Password is required.');
      return;
    }

    setSubmitting(true);
    try {
      const endpoint = setupRequired ? '/api/auth/setup' : '/api/auth/login';
      const body = setupRequired
        ? { username: username.trim(), displayName: displayName.trim() || username.trim(), password }
        : { username: username.trim(), password };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'OmniRun',
        },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as {
        token?: string;
        user?: SecurityUserView;
        network?: NetworkPostureInfo;
        policy?: SecurityPolicyConfig;
        error?: string;
      };

      if (!res.ok || !data.token || !data.user) {
        setError(data.error || 'Authentication failed.');
        return;
      }

      setSessionToken(data.token);
      onAuthenticated({
        token: data.token,
        user: data.user,
        network: data.network ?? network,
        policy: data.policy ?? {
          corsAllowedOrigins: [],
          requireAuthOnLoopback: true,
          defaultLimits: { rpm: 60, maxTokensPerRequest: 4096, dailyTokenQuota: 250000 },
        },
      });
    } catch {
      setError('Unable to reach OmniRun authentication service.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="min-h-screen flex items-center justify-center p-4"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      <div
        className="w-full max-w-md rounded-xl border p-6 space-y-5 shadow-2xl"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className="w-10 h-10 rounded-lg border flex items-center justify-center"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--accent)',
              }}
            >
              <Cpu className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base font-semibold tracking-tight">OmniRun Control Plane</h1>
              <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                {setupRequired ? 'First-Run Administrator Setup' : 'Sign In to Continue'}
              </p>
            </div>
          </div>

          <div
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-mono tabular-nums"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              borderColor: 'var(--border-subtle)',
              color: network.isLoopbackOnly ? 'var(--status-local-text)' : 'var(--status-warn-text)',
            }}
            title="Current network bind address"
          >
            {network.isLoopbackOnly ? (
              <Lock className="w-3 h-3" />
            ) : (
              <Globe className="w-3 h-3" />
            )}
            <span>
              {network.host}:{network.port}
            </span>
          </div>
        </div>

        <div
          className="rounded-lg border p-3 text-xs leading-relaxed flex items-start gap-2.5"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          <ShieldCheck
            className="w-4 h-4 shrink-0 mt-0.5"
            style={{ color: 'var(--status-local-text)' }}
          />
          <div>
            {setupRequired ? (
              <>
                <strong style={{ color: 'var(--text-primary)' }}>Claim this instance:</strong>{' '}
                Create the initial administrator account before accessing models, tools, or the{' '}
                <code className="font-mono">/v1</code> API. You can also preconfigure credentials
                via <code className="font-mono">OMNIRUN_ADMIN_PASSWORD</code>.
              </>
            ) : (
              <>
                Authentication is enforced on all control-plane and{' '}
                <code className="font-mono">/v1</code> inference endpoints. Session tokens remain
                in memory only and are cleared on refresh or sign-out.
              </>
            )}
          </div>
        </div>

        {error && (
          <div
            className="rounded-lg border p-3 text-xs flex items-start gap-2"
            style={{
              backgroundColor: 'rgba(239, 68, 68, 0.08)',
              borderColor: 'rgba(239, 68, 68, 0.35)',
              color: '#f87171',
            }}
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div>
            <label
              className="block text-[11px] font-medium uppercase tracking-wider mb-1.5"
              style={{ color: 'var(--text-secondary)' }}
            >
              Username
            </label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsernameInput(e.target.value)}
              autoComplete="username"
              placeholder="admin"
              required
              className="w-full px-3 py-2 rounded-lg border text-sm font-mono outline-none"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          {setupRequired && (
            <div>
              <label
                className="block text-[11px] font-medium uppercase tracking-wider mb-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                Display Name
              </label>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Administrator"
                className="w-full px-3 py-2 rounded-lg border text-sm outline-none"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>
          )}

          <div>
            <label
              className="block text-[11px] font-medium uppercase tracking-wider mb-1.5"
              style={{ color: 'var(--text-secondary)' }}
            >
              Password
            </label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={setupRequired ? 'new-password' : 'current-password'}
              placeholder={setupRequired ? 'Minimum 8 characters' : 'Enter password'}
              required
              className="w-full px-3 py-2 rounded-lg border text-sm outline-none"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          {setupRequired && (
            <div>
              <label
                className="block text-[11px] font-medium uppercase tracking-wider mb-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                Confirm Password
              </label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                autoComplete="new-password"
                placeholder="Repeat administrator password"
                required
                className="w-full px-3 py-2 rounded-lg border text-sm outline-none"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg text-sm font-medium transition-opacity disabled:opacity-50"
            style={{
              backgroundColor: 'var(--accent)',
              color: '#ffffff',
            }}
          >
            {setupRequired ? <UserPlus className="w-4 h-4" /> : <KeyRound className="w-4 h-4" />}
            <span>
              {submitting
                ? setupRequired
                  ? 'Initializing Administrator...'
                  : 'Signing In...'
                : setupRequired
                  ? 'Create Administrator & Unlock'
                  : 'Sign In'}
            </span>
          </button>
        </form>
      </div>
    </div>
  );
}
