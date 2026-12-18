import { OmniRunDashboard } from '@/components/OmniRunDashboard';
import type { AuthStatusPayload } from '@/lib/types';

export const dynamic = 'force-dynamic';

async function loadInitialAuthStatus(): Promise<AuthStatusPayload | null> {
  const port = Number(process.env.PORT || 3000);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/status`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return (await res.json()) as AuthStatusPayload;
  } catch {
    return null;
  }
}

export default async function HomePage() {
  const initialAuthStatus = await loadInitialAuthStatus();
  return <OmniRunDashboard initialAuthStatus={initialAuthStatus} />;
}
