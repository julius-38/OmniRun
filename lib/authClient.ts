'use client';

// Session tokens are intentionally kept strictly in memory (never written to
// localStorage or sessionStorage) so browser storage cannot leak active credentials.
let memorySessionToken: string | null = null;
const unauthorizedListeners = new Set<() => void>();

export function setSessionToken(token: string | null): void {
  memorySessionToken = token && token.trim() ? token.trim() : null;
}

export function getSessionToken(): string | null {
  return memorySessionToken;
}

export function clearSessionToken(): void {
  memorySessionToken = null;
}

export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function notifyUnauthorized(): void {
  for (const fn of unauthorizedListeners) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

export async function authFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const headers = new Headers(init?.headers ?? undefined);
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'OmniRun');
  }
  if (memorySessionToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${memorySessionToken}`);
  }

  const res = await fetch(input, {
    ...init,
    headers,
  });

  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const isAuthEndpoint =
    urlStr.includes('/api/auth/login') ||
    urlStr.includes('/api/auth/setup') ||
    urlStr.includes('/api/auth/status');

  if (res.status === 401 && !isAuthEndpoint) {
    clearSessionToken();
    notifyUnauthorized();
  }

  return res;
}

export interface AuthSseHandlers {
  onEvent: (eventName: string, rawData: string) => void;
  onOpen?: () => void;
  onError?: (err: Error) => void;
}

/**
 * Authenticated Server-Sent Events client built on fetch + ReadableStream so
 * Bearer session tokens are transmitted in Authorization headers (not query strings).
 */
export function subscribeAuthSse(url: string, handlers: AuthSseHandlers): () => void {
  let closed = false;
  let controller: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = 1000;

  const connect = async () => {
    if (closed) return;
    controller = new AbortController();
    const headers = new Headers({
      Accept: 'text/event-stream',
      'X-Requested-With': 'OmniRun',
    });
    if (memorySessionToken) {
      headers.set('Authorization', `Bearer ${memorySessionToken}`);
    }

    try {
      const res = await fetch(url, {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal: controller.signal,
      });

      if (res.status === 401) {
        clearSessionToken();
        notifyUnauthorized();
        return;
      }

      if (!res.ok || !res.body) {
        throw new Error(`SSE stream failed with HTTP ${res.status}`);
      }

      backoffMs = 1000;
      handlers.onOpen?.();

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

        let sepIndex = buffer.indexOf('\n\n');
        while (sepIndex !== -1) {
          const rawBlock = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);

          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of rawBlock.split('\n')) {
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim() || 'message';
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }

          if (dataLines.length > 0) {
            handlers.onEvent(eventName, dataLines.join('\n'));
          }

          sepIndex = buffer.indexOf('\n\n');
        }
      }
    } catch (err) {
      if (closed || (err instanceof Error && err.name === 'AbortError')) {
        return;
      }
      handlers.onError?.(err instanceof Error ? err : new Error('Stream disconnected'));
    }

    if (!closed) {
      const delay = backoffMs;
      backoffMs = Math.min(10_000, backoffMs * 2);
      reconnectTimer = setTimeout(() => {
        void connect();
      }, delay);
    }
  };

  void connect();

  return () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (controller) {
      controller.abort();
      controller = null;
    }
  };
}
