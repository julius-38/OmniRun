import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  BuiltinToolId,
  CustomWebhookTool,
  ExtractedTable,
  OpenToolDescriptor,
  PlaywrightBrowseOutput,
  PlaywrightStatus,
  RssFeedItem,
  RssFeedOutput,
  ToolExecutionResult,
  ToolsRegistryPayload,
} from '../lib/types';
import { getConfig, getDefaultToolsConfig } from './config';
import { securityManager } from './securityManager';

const MAX_RESPONSE_BYTES = 1_500_000;
const DEFAULT_FETCH_TIMEOUT_MS = 12_000;
const SCREENSHOTS_DIR = path.resolve(process.cwd(), 'data', 'screenshots');
const SAFE_SCREENSHOT_NAME_RE = /^[a-zA-Z0-9._-]+\.png$/;

export function resolveSafeScreenshotPath(filename: string): string | null {
  const clean = filename.trim();
  if (!SAFE_SCREENSHOT_NAME_RE.test(clean)) return null;
  const resolved = path.resolve(SCREENSHOTS_DIR, clean);
  if (!resolved.startsWith(SCREENSHOTS_DIR + path.sep)) {
    return null;
  }
  return resolved;
}

function pruneOldScreenshots(maxFiles = 40): void {
  try {
    if (!fs.existsSync(SCREENSHOTS_DIR)) return;
    const files = fs
      .readdirSync(SCREENSHOTS_DIR)
      .filter((f) => SAFE_SCREENSHOT_NAME_RE.test(f))
      .map((f) => {
        const full = path.join(SCREENSHOTS_DIR, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(maxFiles)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // ignore unlink errors
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

function allocateScreenshotTarget(): {
  filename: string;
  absPath: string;
  relPath: string;
  publicUrl: string;
} {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  pruneOldScreenshots(39);
  const filename = `pw-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`;
  const absPath = resolveSafeScreenshotPath(filename);
  if (!absPath) {
    throw new Error('Failed to allocate safe local screenshot path.');
  }
  return {
    filename,
    absPath,
    relPath: `data/screenshots/${filename}`,
    publicUrl: `/api/tools/screenshots/${encodeURIComponent(filename)}`,
  };
}

function isPrivateOrBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '');
  const version = net.isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (version === 6) {
    const lower = clean.toLowerCase();
    if (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fe80:') ||
      lower.startsWith('fc') ||
      lower.startsWith('fd')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error(`Blocked restricted host "${host}" for public web tool.`);
  }
  if (net.isIP(host) && isPrivateOrBlockedIp(host)) {
    throw new Error(`Blocked private or loopback IP "${host}".`);
  }
  try {
    const records = await dns.lookup(host, { all: true });
    for (const rec of records) {
      if (isPrivateOrBlockedIp(rec.address)) {
        throw new Error(`Blocked DNS resolution to private address for "${host}".`);
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Blocked ')) {
      throw err;
    }
    throw new Error(`Unable to resolve host "${host}".`);
  }
  return parsed;
}

function assertConfiguredEndpointUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid configured endpoint URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Configured endpoints must use http:// or https://.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host.startsWith('169.254.')
  ) {
    throw new Error('Cloud metadata addresses are blocked.');
  }
  return parsed;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripHtmlToText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : '';

  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, text };
}

async function fetchTextBounded(
  url: string,
  options: { timeoutMs?: number; headers?: Record<string, string> } = {}
): Promise<{ status: number; ok: boolean; finalUrl: string; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  );
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'OmniRun/1.0 (Local AI Control Plane)',
        ...(options.headers ?? {}),
      },
    });
    const buffer = await res.arrayBuffer();
    const slice =
      buffer.byteLength > MAX_RESPONSE_BYTES
        ? buffer.slice(0, MAX_RESPONSE_BYTES)
        : buffer;
    const text = new TextDecoder('utf-8', { fatal: false }).decode(slice);
    return {
      status: res.status,
      ok: res.ok,
      finalUrl: res.url || url,
      text,
    };
  } finally {
    clearTimeout(timer);
  }
}

function findPlaywrightCachedChromium(): string | null {
  const candidates = [
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
  ];
  for (const root of candidates) {
    if (!fs.existsSync(root)) continue;
    try {
      const entries = fs.readdirSync(root);
      const chromiumDir = entries
        .filter((e) => e.startsWith('chromium-'))
        .sort()
        .reverse()[0];
      if (!chromiumDir) continue;
      const base = path.join(root, chromiumDir);
      const subPaths = [
        path.join(base, 'chrome-linux', 'chrome'),
        path.join(base, 'chrome-win', 'chrome.exe'),
        path.join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(
          base,
          'chrome-mac-arm64',
          'Google Chrome for Testing.app',
          'Contents',
          'MacOS',
          'Google Chrome for Testing'
        ),
      ];
      for (const p of subPaths) {
        if (fs.existsSync(p)) return p;
      }
    } catch {
      // ignore permission errors
    }
  }
  return null;
}

export function detectPlaywrightStatus(): PlaywrightStatus {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    return {
      available: true,
      executablePath: envPath,
      source: 'env',
      message: `Playwright ready via PLAYWRIGHT_CHROMIUM_PATH (${envPath})`,
    };
  }

  const toolsCfg = getConfig().tools ?? getDefaultToolsConfig();
  const cfgPath = toolsCfg.playwright.executable_path?.trim();
  if (cfgPath && fs.existsSync(cfgPath)) {
    return {
      available: true,
      executablePath: cfgPath,
      source: 'config',
      message: `Playwright ready via omnirun.yaml (${cfgPath})`,
    };
  }

  const cached = findPlaywrightCachedChromium();
  if (cached) {
    return {
      available: true,
      executablePath: cached,
      source: 'playwright-cache',
      message: `Playwright Chromium cache ready (${cached})`,
    };
  }

  const systemCandidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];

  for (const candidate of systemCandidates) {
    if (fs.existsSync(candidate)) {
      return {
        available: true,
        executablePath: candidate,
        source: 'system',
        message: `Local browser ready (${candidate})`,
      };
    }
  }

  return {
    available: false,
    executablePath: null,
    source: 'none',
    message:
      'No local Chromium/Chrome binary detected. Run "npx playwright install chromium" or set PLAYWRIGHT_CHROMIUM_PATH; read actions fall back to safe HTTP extraction.',
  };
}

function getHomeAssistantSettings(): {
  configured: boolean;
  baseUrl: string | null;
  tokenEnv: string;
  tokenPresent: boolean;
  token: string | null;
} {
  const toolsCfg = getConfig().tools ?? getDefaultToolsConfig();
  const baseUrl =
    toolsCfg.home_assistant.base_url?.trim() ||
    process.env.HOME_ASSISTANT_URL?.trim() ||
    null;
  const tokenEnv = toolsCfg.home_assistant.token_env || 'HOME_ASSISTANT_TOKEN';
  const token = securityManager.resolveServerSecret(tokenEnv);
  return {
    configured: Boolean(baseUrl && token),
    baseUrl,
    tokenEnv,
    tokenPresent: Boolean(token),
    token,
  };
}

const BUILTIN_CATALOG: Array<{
  id: BuiltinToolId;
  displayName: string;
  description: string;
  category: OpenToolDescriptor['category'];
  parameters: OpenToolDescriptor['parameters'];
}> = [
  {
    id: 'weather_time',
    displayName: 'Weather & World Time',
    description:
      'Look up real-time current weather, daily high/low forecast, and exact local time for any city or location (via Open-Meteo, no API key required).',
    category: 'data',
    parameters: [
      {
        name: 'location',
        type: 'string',
        required: true,
        description: 'City or place name, e.g. "Tokyo", "London", "San Francisco, CA"',
      },
    ],
  },
  {
    id: 'web_search',
    displayName: 'Live Web Search',
    description:
      'Search the live web (DuckDuckGo) for current news, documentation, stock tickers, or factual answers.',
    category: 'data',
    parameters: [
      {
        name: 'query',
        type: 'string',
        required: true,
        description: 'Search query string',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Max number of search results (1-8, default 5)',
      },
    ],
  },
  {
    id: 'fetch_url',
    displayName: 'Web Page Reader',
    description:
      'Fetch a public http/https webpage and extract clean readable text and title.',
    category: 'data',
    parameters: [
      {
        name: 'url',
        type: 'string',
        required: true,
        description: 'Public http:// or https:// URL to fetch',
      },
    ],
  },
  {
    id: 'rss_read',
    displayName: 'RSS / Atom Feed Reader',
    description:
      'Parse live RSS 2.0 and Atom 1.0 feeds to query recent articles, filter by topic keyword or time window, and return headlines, authors, categories, dates, links, and summaries for summarization.',
    category: 'data',
    parameters: [
      {
        name: 'url',
        type: 'string',
        required: false,
        description: 'RSS or Atom feed URL (or omit if passing preset label)',
      },
      {
        name: 'preset',
        type: 'string',
        required: false,
        description: 'Optional configured RSS preset label (e.g. "Hacker News")',
      },
      {
        name: 'query',
        type: 'string',
        required: false,
        description: 'Optional keyword or phrase to filter matching feed articles',
      },
      {
        name: 'since_hours',
        type: 'number',
        required: false,
        description: 'Optional recency filter (e.g. 24 for articles from the last 24 hours)',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Number of feed items to return (1-25, default 8)',
      },
    ],
  },
  {
    id: 'playwright_browse',
    displayName: 'Playwright Browser',
    description:
      'Automate a local headless Chromium browser (Playwright) to open pages, extract structured HTML tables as JSON, capture local PNG page screenshots, read rendered text/links, or click/fill elements.',
    category: 'browser',
    parameters: [
      {
        name: 'url',
        type: 'string',
        required: true,
        description: 'Public http:// or https:// URL to open',
      },
      {
        name: 'action',
        type: 'string',
        required: false,
        description:
          '"read" (default), "extract_tables", "screenshot", "click", or "fill"',
      },
      {
        name: 'selector',
        type: 'string',
        required: false,
        description:
          'Optional CSS selector (target element/table for click, fill, extract_tables, or screenshot)',
      },
      {
        name: 'text',
        type: 'string',
        required: false,
        description: 'Text to type when action is "fill"',
      },
      {
        name: 'full_page',
        type: 'boolean',
        required: false,
        description: 'Capture full scrollable page when taking a screenshot (default false)',
      },
      {
        name: 'screenshot',
        type: 'boolean',
        required: false,
        description: 'Also save a local PNG screenshot during read/extract_tables/click/fill',
      },
    ],
  },
  {
    id: 'home_assistant',
    displayName: 'Home Assistant Control',
    description:
      'Inspect smart-home entity states or trigger physical device services (lights, switches, climate, scenes) on your Home Assistant instance.',
    category: 'physical',
    parameters: [
      {
        name: 'action',
        type: 'string',
        required: true,
        description: '"get_states", "get_state", or "call_service"',
      },
      {
        name: 'entity_id',
        type: 'string',
        required: false,
        description: 'Target entity ID, e.g. "light.office_lamp"',
      },
      {
        name: 'domain',
        type: 'string',
        required: false,
        description: 'Service domain when action is "call_service", e.g. "light" or "switch"',
      },
      {
        name: 'service',
        type: 'string',
        required: false,
        description: 'Service name when action is "call_service", e.g. "turn_on" or "toggle"',
      },
      {
        name: 'service_data',
        type: 'object',
        required: false,
        description: 'Optional JSON payload for call_service (e.g. {"brightness_pct": 80})',
      },
    ],
  },
  {
    id: 'skill_read',
    displayName: 'Read Expert Skill',
    description:
      'Read a full how-to skill guide from the local skill library (1,000+ skills: diagram design, websites, games, code, security and more). Call this BEFORE building or designing anything to follow expert rules.',
    category: 'data',
    parameters: [
      {
        name: 'name',
        type: 'string',
        required: true,
        description: 'Skill name (exact or partial), e.g. "diagram-design"',
      },
    ],
  },
];

export function getToolsRegistryPayload(): ToolsRegistryPayload {
  const toolsCfg = getConfig().tools ?? getDefaultToolsConfig();
  const pwStatus = detectPlaywrightStatus();
  const ha = getHomeAssistantSettings();

  const builtins: OpenToolDescriptor[] = BUILTIN_CATALOG.map((item) => {
    const enabled = toolsCfg.enabled_builtins.includes(item.id);
    let configured = true;
    let statusHint: string | undefined;

    if (item.id === 'playwright_browse') {
      configured = true;
      statusHint = pwStatus.available ? 'Chromium Ready' : 'HTTP Fallback';
    } else if (item.id === 'skill_read') {
      configured = true;
      statusHint = 'Skill Library';
    } else if (item.id === 'home_assistant') {
      configured = ha.configured;
      statusHint = ha.configured
        ? 'Connected'
        : 'Needs URL + HOME_ASSISTANT_TOKEN';
    }

    return {
      id: item.id,
      name: item.id,
      displayName: item.displayName,
      description: item.description,
      category: item.category,
      kind: 'builtin',
      enabled,
      configured,
      statusHint,
      parameters: item.parameters,
    };
  });

  const webhookDescriptors: OpenToolDescriptor[] = toolsCfg.webhooks.map((wh) => ({
    id: wh.id,
    name: wh.id,
    displayName: wh.name,
    description: wh.description,
    category: wh.category,
    kind: 'webhook',
    enabled: true,
    configured: true,
    statusHint: `${wh.method} Webhook`,
    parameters: wh.parameters ?? [
      {
        name: 'payload',
        type: 'object',
        required: false,
        description: 'Optional parameters or JSON payload passed to the webhook',
      },
    ],
  }));

  return {
    tools: [...builtins, ...webhookDescriptors],
    playwright: pwStatus,
    homeAssistant: {
      configured: ha.configured,
      baseUrl: ha.baseUrl,
      tokenEnv: ha.tokenEnv,
      tokenPresent: ha.tokenPresent,
    },
    rssPresets: toolsCfg.rss_presets,
    webhooks: toolsCfg.webhooks.map((w) => ({
      ...w,
      headers: w.headers
        ? Object.fromEntries(
            Object.entries(w.headers).map(([k, v]) => [
              k,
              v.includes('${') ? v : '[configured]',
            ])
          )
        : undefined,
    })),
  };
}

function wmoWeatherDescription(code: number | undefined): string {
  if (code === undefined) return 'Unknown';
  const map: Record<number, string> = {
    0: 'Clear sky',
    1: 'Mainly clear',
    2: 'Partly cloudy',
    3: 'Overcast',
    45: 'Fog',
    48: 'Depositing rime fog',
    51: 'Light drizzle',
    53: 'Moderate drizzle',
    55: 'Dense drizzle',
    61: 'Slight rain',
    63: 'Moderate rain',
    65: 'Heavy rain',
    71: 'Slight snow',
    73: 'Moderate snow',
    75: 'Heavy snow',
    80: 'Slight rain showers',
    81: 'Moderate rain showers',
    82: 'Violent rain showers',
    95: 'Thunderstorm',
  };
  return map[code] ?? `Weather code ${code}`;
}

async function runWeatherTimeTool(args: Record<string, unknown>): Promise<{
  summary: string;
  output: unknown;
}> {
  const location = String(args.location ?? args.input ?? args.city ?? '').trim();
  if (!location) {
    throw new Error('weather_time requires a "location" string (e.g. "Tokyo").');
  }

  const geoRes = await fetchTextBounded(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=1&language=en&format=json`
  );
  if (!geoRes.ok) {
    throw new Error(`Geocoding service failed (${geoRes.status}).`);
  }
  const geoData = JSON.parse(geoRes.text) as {
    results?: Array<{
      name: string;
      country?: string;
      admin1?: string;
      latitude: number;
      longitude: number;
      timezone?: string;
    }>;
  };
  const place = geoData.results?.[0];
  if (!place) {
    throw new Error(`Could not find location "${location}".`);
  }

  const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=2`;
  const wRes = await fetchTextBounded(weatherUrl);
  if (!wRes.ok) {
    throw new Error(`Weather API failed (${wRes.status}).`);
  }
  const weather = JSON.parse(wRes.text) as {
    timezone?: string;
    current?: {
      time?: string;
      temperature_2m?: number;
      apparent_temperature?: number;
      relative_humidity_2m?: number;
      wind_speed_10m?: number;
      weather_code?: number;
    };
    daily?: {
      temperature_2m_max?: number[];
      temperature_2m_min?: number[];
      precipitation_probability_max?: number[];
    };
  };

  const tz = weather.timezone || place.timezone || 'UTC';
  let localTime = new Date().toISOString();
  try {
    localTime = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      dateStyle: 'full',
      timeStyle: 'long',
    }).format(new Date());
  } catch {
    // keep ISO fallback
  }

  const cond = wmoWeatherDescription(weather.current?.weather_code);
  const tempC = weather.current?.temperature_2m;
  const tempF =
    typeof tempC === 'number' ? Math.round(((tempC * 9) / 5 + 32) * 10) / 10 : null;
  const placeLabel = [place.name, place.admin1, place.country].filter(Boolean).join(', ');

  return {
    summary: `${placeLabel}: ${cond}, ${tempC ?? '?'}°C (${tempF ?? '?'}°F) · ${localTime}`,
    output: {
      location: placeLabel,
      timezone: tz,
      localTime,
      conditions: cond,
      temperatureC: tempC ?? null,
      temperatureF: tempF,
      feelsLikeC: weather.current?.apparent_temperature ?? null,
      humidityPct: weather.current?.relative_humidity_2m ?? null,
      windKmh: weather.current?.wind_speed_10m ?? null,
      todayHighC: weather.daily?.temperature_2m_max?.[0] ?? null,
      todayLowC: weather.daily?.temperature_2m_min?.[0] ?? null,
      precipitationChancePct: weather.daily?.precipitation_probability_max?.[0] ?? null,
    },
  };
}

function resolveDuckDuckGoHref(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref);
  if (decoded.startsWith('//')) {
    return resolveDuckDuckGoHref(`https:${decoded}`);
  }
  try {
    const u = new URL(decoded, 'https://duckduckgo.com');
    const target = u.searchParams.get('uddg');
    if (target) return target;
    return u.toString();
  } catch {
    return decoded;
  }
}

async function runWebSearchTool(args: Record<string, unknown>): Promise<{
  summary: string;
  output: unknown;
}> {
  const query = String(args.query ?? args.input ?? args.q ?? '').trim();
  if (!query) {
    throw new Error('web_search requires a "query" string.');
  }
  const limit = Math.min(8, Math.max(1, Number(args.limit ?? 5) || 5));

  const htmlRes = await fetchTextBounded(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
    }
  );

  const results: Array<{ title: string; url: string; snippet: string }> = [];
  const blockRegex =
    /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>)([\s\S]*?)(?:<\/a>|<\/div>)/gi;

  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(htmlRes.text)) !== null && results.length < limit) {
    const url = resolveDuckDuckGoHref(match[1]);
    const title = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, '')).trim();
    const snippet = decodeHtmlEntities(match[3].replace(/<[^>]+>/g, '')).trim();
    if (title && url.startsWith('http')) {
      results.push({ title, url, snippet });
    }
  }

  if (results.length === 0) {
    const instantRes = await fetchTextBounded(
      `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1`
    );
    if (instantRes.ok) {
      const ia = JSON.parse(instantRes.text) as {
        Heading?: string;
        AbstractText?: string;
        AbstractURL?: string;
        RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
      };
      if (ia.AbstractText && ia.AbstractURL) {
        results.push({
          title: ia.Heading || query,
          url: ia.AbstractURL,
          snippet: ia.AbstractText,
        });
      }
      for (const topic of ia.RelatedTopics ?? []) {
        if (results.length >= limit) break;
        if (topic.Text && topic.FirstURL) {
          results.push({
            title: topic.Text.split(' - ')[0] || query,
            url: topic.FirstURL,
            snippet: topic.Text,
          });
        }
      }
    }
  }

  return {
    summary: `Found ${results.length} search results for "${query}"`,
    output: { query, results },
  };
}

async function runFetchUrlTool(args: Record<string, unknown>): Promise<{
  summary: string;
  output: unknown;
}> {
  const rawUrl = String(args.url ?? args.input ?? '').trim();
  if (!rawUrl) {
    throw new Error('fetch_url requires a "url" string.');
  }
  const safeUrl = await assertSafePublicUrl(rawUrl);
  const res = await fetchTextBounded(safeUrl.toString());
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} returned from ${safeUrl.hostname}`);
  }
  const { title, text } = stripHtmlToText(res.text);
  const excerpt = text.slice(0, 6000);

  return {
    summary: `Fetched ${title || safeUrl.hostname} (${excerpt.length} chars)`,
    output: {
      url: res.finalUrl,
      title: title || safeUrl.hostname,
      excerpt,
      truncated: text.length > excerpt.length,
    },
  };
}

function unwrapCdata(raw: string): string {
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function cleanXmlText(raw: string, decodeHtmlTwice = false): string {
  let s = unwrapCdata(raw)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ');
  s = decodeHtmlEntities(s);
  if (decodeHtmlTwice) {
    s = s.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');
    s = decodeHtmlEntities(s);
  }
  return s.replace(/\s+/g, ' ').trim();
}

function extractXmlTag(
  block: string,
  tagNames: string[],
  options: { decodeHtmlTwice?: boolean } = {}
): string {
  for (const tag of tagNames) {
    const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(
      `<${escapedTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escapedTag}>`,
      'i'
    );
    const m = regex.exec(block);
    if (m) {
      const cleaned = cleanXmlText(m[1], options.decodeHtmlTwice);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function extractXmlCategories(block: string): string[] {
  const seen = new Set<string>();
  const categories: string[] = [];

  for (const m of block.matchAll(/<category\b([^>]*)>([\s\S]*?)<\/category>/gi)) {
    const attrs = m[1] || '';
    const termMatch = /\bterm=["']([^"']+)["']/i.exec(attrs);
    const labelMatch = /\blabel=["']([^"']+)["']/i.exec(attrs);
    const val = cleanXmlText(labelMatch?.[1] || termMatch?.[1] || m[2]);
    if (val && !seen.has(val.toLowerCase())) {
      seen.add(val.toLowerCase());
      categories.push(val);
    }
  }

  for (const m of block.matchAll(/<category\b([^>]*)\/>/gi)) {
    const attrs = m[1] || '';
    const labelMatch = /\blabel=["']([^"']+)["']/i.exec(attrs);
    const termMatch = /\bterm=["']([^"']+)["']/i.exec(attrs);
    const val = cleanXmlText(labelMatch?.[1] || termMatch?.[1] || '');
    if (val && !seen.has(val.toLowerCase())) {
      seen.add(val.toLowerCase());
      categories.push(val);
    }
  }

  return categories.slice(0, 6);
}

function resolveSafeFeedLink(rawHref: string, baseUrl: string): string {
  const trimmed = decodeHtmlEntities(rawHref.trim());
  if (!trimmed) return '';
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
      return resolved.toString();
    }
  } catch {
    // ignore invalid links
  }
  return '';
}

function extractFeedLink(block: string, baseUrl: string): string {
  const linkTags = Array.from(block.matchAll(/<link\b([^>]*)(?:\/>|>([\s\S]*?)<\/link>)/gi));
  let fallbackHref = '';

  for (const tag of linkTags) {
    const attrs = tag[1] || '';
    const inner = tag[2] || '';
    const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(attrs);
    const relMatch = /\brel=["']([^"']+)["']/i.exec(attrs);
    const rel = (relMatch?.[1] || '').toLowerCase();

    const candidate = hrefMatch?.[1] || cleanXmlText(inner);
    if (!candidate) continue;

    const resolved = resolveSafeFeedLink(candidate, baseUrl);
    if (!resolved) continue;

    if (!rel || rel === 'alternate') {
      return resolved;
    }
    if (rel !== 'self' && rel !== 'edit' && !fallbackHref) {
      fallbackHref = resolved;
    }
  }

  const guid = extractXmlTag(block, ['guid', 'id']);
  if (guid && /^https?:\/\//i.test(guid)) {
    return resolveSafeFeedLink(guid, baseUrl);
  }
  return fallbackHref;
}

function toIsoTimestamp(rawDate: string): string | undefined {
  if (!rawDate) return undefined;
  const ms = Date.parse(rawDate);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

export function parseRssOrAtomFeed(
  xml: string,
  feedUrl: string
): {
  feedFormat: 'rss' | 'atom';
  feedTitle: string;
  feedDescription?: string;
  feedLink?: string;
  items: RssFeedItem[];
} {
  const isAtom = /<feed(?:\s|>)/i.test(xml) && /<entry(?:\s|>)/i.test(xml);
  const feedFormat: 'rss' | 'atom' = isAtom ? 'atom' : 'rss';

  const headerChunk = xml.split(/<(?:item|entry)[\s>]/i)[0] || xml;
  const feedTitle = extractXmlTag(headerChunk, ['title']);
  const feedDescription =
    extractXmlTag(headerChunk, ['description', 'subtitle', 'tagline'], {
      decodeHtmlTwice: true,
    }).slice(0, 280) || undefined;
  const feedLink = extractFeedLink(headerChunk, feedUrl) || undefined;

  const rawBlocks = isAtom
    ? Array.from(xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi))
    : Array.from(xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi));

  const parsedItems: Array<{ item: RssFeedItem; ts: number; idx: number }> = [];

  rawBlocks.forEach((m, idx) => {
    const block = m[1];
    const title = extractXmlTag(block, ['title']);
    const link = extractFeedLink(block, feedUrl);
    const published = extractXmlTag(block, [
      'pubDate',
      'published',
      'updated',
      'dc:date',
      'date',
    ]);
    const publishedIso = toIsoTimestamp(published);
    const authorBlockMatch = /<author\b[^>]*>([\s\S]*?)<\/author>/i.exec(block);
    const author =
      (authorBlockMatch ? extractXmlTag(authorBlockMatch[1], ['name']) : '') ||
      extractXmlTag(block, ['dc:creator', 'author', 'creator']) ||
      undefined;
    const categories = extractXmlCategories(block);
    const summary = extractXmlTag(
      block,
      ['summary', 'description', 'content:encoded', 'content'],
      { decodeHtmlTwice: true }
    ).slice(0, 420);

    if (title || link) {
      parsedItems.push({
        item: {
          title: title || '(untitled)',
          link,
          published,
          ...(publishedIso ? { publishedIso } : {}),
          ...(author ? { author } : {}),
          ...(categories.length > 0 ? { categories } : {}),
          summary,
        },
        ts: publishedIso ? Date.parse(publishedIso) : Number.NEGATIVE_INFINITY,
        idx,
      });
    }
  });

  parsedItems.sort((a, b) => {
    if (Number.isFinite(a.ts) && Number.isFinite(b.ts) && a.ts !== b.ts) {
      return b.ts - a.ts;
    }
    return a.idx - b.idx;
  });

  return {
    feedFormat,
    feedTitle,
    feedDescription,
    feedLink,
    items: parsedItems.map((entry) => entry.item),
  };
}

async function runRssReadTool(args: Record<string, unknown>): Promise<{
  summary: string;
  output: RssFeedOutput;
}> {
  const toolsCfg = getConfig().tools ?? getDefaultToolsConfig();
  let targetUrl = String(args.url ?? '').trim();
  const presetName = String(args.preset ?? args.input ?? '').trim().toLowerCase();

  if (!targetUrl && presetName) {
    const matched = toolsCfg.rss_presets.find(
      (p) =>
        p.label.toLowerCase() === presetName ||
        p.label.toLowerCase().includes(presetName)
    );
    if (matched) {
      targetUrl = matched.url;
    } else if (/^https?:\/\//i.test(String(args.input ?? ''))) {
      targetUrl = String(args.input).trim();
    }
  }

  if (!targetUrl && toolsCfg.rss_presets.length > 0) {
    targetUrl = toolsCfg.rss_presets[0].url;
  }
  if (!targetUrl) {
    throw new Error('rss_read requires a feed "url" or matching "preset" label.');
  }

  const safeUrl = await assertSafePublicUrl(targetUrl);
  const limit = Math.min(25, Math.max(1, Number(args.limit ?? 8) || 8));
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const sinceHoursRaw = Number(args.since_hours);
  const sinceHours =
    Number.isFinite(sinceHoursRaw) && sinceHoursRaw > 0 ? sinceHoursRaw : undefined;

  const res = await fetchTextBounded(safeUrl.toString(), {
    headers: {
      Accept:
        'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5',
    },
  });
  if (!res.ok) {
    throw new Error(`Feed request returned HTTP ${res.status}.`);
  }

  const parsed = parseRssOrAtomFeed(res.text, res.finalUrl || safeUrl.toString());
  let filtered = parsed.items;

  if (sinceHours !== undefined) {
    const cutoffMs = Date.now() - sinceHours * 3600_000;
    filtered = filtered.filter((item) => {
      if (!item.publishedIso) return true;
      const ts = Date.parse(item.publishedIso);
      return Number.isFinite(ts) ? ts >= cutoffMs : true;
    });
  }

  if (query) {
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    filtered = filtered.filter((item) => {
      const haystack = [
        item.title,
        item.summary,
        item.author ?? '',
        ...(item.categories ?? []),
      ]
        .join(' ')
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  const items = filtered.slice(0, limit);
  const titleLabel = parsed.feedTitle || safeUrl.hostname;
  const queryNote = query ? ` matching "${query}"` : '';

  return {
    summary: `Read ${items.length} ${parsed.feedFormat.toUpperCase()} articles${queryNote} from ${titleLabel}`,
    output: {
      feedFormat: parsed.feedFormat,
      feedTitle: titleLabel,
      ...(parsed.feedDescription ? { feedDescription: parsed.feedDescription } : {}),
      ...(parsed.feedLink ? { feedLink: parsed.feedLink } : {}),
      url: safeUrl.toString(),
      ...(query ? { query } : {}),
      ...(sinceHours !== undefined ? { sinceHours } : {}),
      totalFeedItems: parsed.items.length,
      matchedCount: filtered.length,
      itemCount: items.length,
      items,
    },
  };
}

export function extractTablesFromHtml(html: string, maxTables = 8): ExtractedTable[] {
  const tables: ExtractedTable[] = [];
  const tableRegex = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch: RegExpExecArray | null;

  while ((tableMatch = tableRegex.exec(html)) !== null && tables.length < maxTables) {
    const tableBody = tableMatch[1];
    // Skip nested inner tables by ignoring fragments that start another table inside
    const captionMatch = /<caption\b[^>]*>([\s\S]*?)<\/caption>/i.exec(tableBody);
    const caption = captionMatch ? cleanXmlText(captionMatch[1]) : undefined;

    const theadMatch = /<thead\b[^>]*>([\s\S]*?)<\/thead>/i.exec(tableBody);
    const rawRows = Array.from(tableBody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi));
    if (rawRows.length === 0) continue;

    const parseRowCells = (rowHtml: string): { cells: string[]; hasTh: boolean } => {
      const cells: string[] = [];
      let hasTh = false;
      for (const cell of rowHtml.matchAll(/<(t[hd])\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)) {
        if (cell[1].toLowerCase() === 'th') hasTh = true;
        const text = cleanXmlText(cell[2]).slice(0, 200);
        cells.push(text);
        if (cells.length >= 16) break;
      }
      return { cells, hasTh };
    };

    const parsedRows = rawRows
      .map((r) => parseRowCells(r[1]))
      .filter((r) => r.cells.some((c) => c.length > 0));

    if (parsedRows.length === 0) continue;

    let headers: string[] = [];
    let dataRows: string[][] = [];

    if (theadMatch) {
      const theadRows = Array.from(theadMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi))
        .map((r) => parseRowCells(r[1]).cells)
        .filter((cells) => cells.some((c) => c.length > 0));
      if (theadRows.length > 0) {
        headers = theadRows[theadRows.length - 1];
      }
    }

    if (headers.length > 0) {
      // Remove rows that match the thead rows
      const tbodyMatch = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i.exec(tableBody);
      if (tbodyMatch) {
        dataRows = Array.from(tbodyMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi))
          .map((r) => parseRowCells(r[1]).cells)
          .filter((cells) => cells.some((c) => c.length > 0));
      } else {
        const bodyWithoutHead = tableBody.replace(/<thead\b[^>]*>[\s\S]*?<\/thead>/gi, '');
        dataRows = Array.from(bodyWithoutHead.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi))
          .map((r) => parseRowCells(r[1]).cells)
          .filter((cells) => cells.some((c) => c.length > 0));
      }
    } else if (parsedRows[0].hasTh || parsedRows.length >= 2) {
      headers = parsedRows[0].cells;
      dataRows = parsedRows.slice(1).map((r) => r.cells);
    } else {
      continue;
    }

    if (headers.length === 0 || (dataRows.length === 0 && parsedRows.length < 2)) {
      continue;
    }

    const columnCount = Math.max(
      headers.length,
      ...dataRows.map((r) => r.length)
    );
    const boundedRows = dataRows.slice(0, 40).map((row) => {
      const normalized = [...row];
      while (normalized.length < columnCount) normalized.push('');
      return normalized.slice(0, columnCount);
    });
    const normalizedHeaders = [...headers];
    while (normalizedHeaders.length < columnCount) {
      normalizedHeaders.push(`Column ${normalizedHeaders.length + 1}`);
    }

    tables.push({
      ...(caption ? { caption } : {}),
      headers: normalizedHeaders.slice(0, columnCount),
      rows: boundedRows,
      rowCount: boundedRows.length,
      columnCount,
    });
  }

  return tables;
}

async function runSkillReadTool(args: Record<string, unknown>): Promise<{
  summary: string;
  output: unknown;
}> {
  const { readSkillContent } = await import('./skills');
  const needle = String(args.name ?? args.skill ?? args.input ?? '').trim();
  if (!needle) {
    throw new Error('skill_read requires a "name" string, e.g. {"name": "diagram-design"}.');
  }
  const skill = readSkillContent(needle);
  if (!skill) {
    const { getSkillsIndex } = await import('./skills');
    const suggestions = getSkillsIndex()
      .filter((s) => needle.toLowerCase().split(/[\s-]+/).some((w) => s.name.toLowerCase().includes(w)))
      .slice(0, 10)
      .map((s) => s.name);
    throw new Error(
      `No skill matches "${needle}".${
        suggestions.length ? ` Close skills: ${suggestions.join(', ')}.` : ' Try a shorter/partial name.'
      }`
    );
  }
  return {
    summary: `Loaded skill "${skill.name}" (${skill.content.length} chars)`,
    output: {
      skill: skill.name,
      folder: skill.folder,
      content: skill.content,
    },
  };
}

function extractLinksFromHtml(
  html: string,
  baseUrl: string
): Array<{ text: string; href: string }> {
  const links: Array<{ text: string; href: string }> = [];
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (links.length >= 12) break;
    const text = cleanXmlText(m[2]).slice(0, 80);
    const href = resolveSafeFeedLink(m[1], baseUrl);
    if (text && href) {
      links.push({ text, href });
    }
  }
  return links;
}

async function runPlaywrightBrowseTool(args: Record<string, unknown>): Promise<{
  summary: string;
  output: PlaywrightBrowseOutput;
}> {
  const rawUrl = String(args.url ?? args.input ?? '').trim();
  if (!rawUrl) {
    throw new Error(
      'playwright_browse requires a "url" string. Call the tool again with the full JSON, ' +
        'for example: {"url": "https://example.com/page", "action": "extract_tables"}. ' +
        'Never call it with "action" alone - the url is always required.'
    );
  }
  const safeUrl = await assertSafePublicUrl(rawUrl);
  const rawAction = String(args.action ?? 'read').trim().toLowerCase();
  const action =
    rawAction === 'tables' || rawAction === 'table'
      ? 'extract_tables'
      : rawAction;
  const selector = typeof args.selector === 'string' ? args.selector.trim() : '';
  const textToFill = typeof args.text === 'string' ? args.text : '';
  const fullPage = args.full_page === true || args.fullPage === true;
  const captureScreenshot =
    action === 'screenshot' || args.screenshot === true;
  const waitMs = Math.min(5000, Math.max(0, Number(args.wait_ms ?? 500) || 500));

  const status = detectPlaywrightStatus();
  const toolsCfg = getConfig().tools ?? getDefaultToolsConfig();

  if (!status.available || !status.executablePath) {
    if (action !== 'read' && action !== 'extract_tables') {
      throw new Error(
        `Playwright action "${action}" requires a local Chromium/Chrome binary. ${status.message}`
      );
    }
    const fallback = await fetchTextBounded(safeUrl.toString());
    if (!fallback.ok) {
      throw new Error(`Fallback HTTP fetch failed (${fallback.status}).`);
    }
    const parsed = stripHtmlToText(fallback.text);
    const tables = extractTablesFromHtml(fallback.text);
    const links = extractLinksFromHtml(fallback.text, fallback.finalUrl);
    const tableNote =
      tables.length > 0 ? `, extracted ${tables.length} table(s)` : '';

    return {
      summary:
        action === 'extract_tables'
          ? `Extracted ${tables.length} table(s) from ${parsed.title || safeUrl.hostname} (HTTP fallback)`
          : `Read ${parsed.title || safeUrl.hostname}${tableNote} (HTTP fallback — local Chromium not installed)`,
      output: {
        engine: 'http-fallback',
        action,
        url: fallback.finalUrl,
        title: parsed.title,
        notice: status.message,
        tables,
        textExcerpt:
          action === 'extract_tables'
            ? parsed.text.slice(0, 800)
            : parsed.text.slice(0, 4000),
        links,
      },
    };
  }

  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    executablePath: status.executablePath,
    headless: toolsCfg.playwright.headless,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(toolsCfg.playwright.timeout_ms);

    await page.route('**/*', async (route) => {
      const reqUrl = route.request().url();
      if (!reqUrl.startsWith('http://') && !reqUrl.startsWith('https://')) {
        await route.abort();
        return;
      }
      try {
        await assertSafePublicUrl(reqUrl);
        await route.continue();
      } catch {
        await route.abort();
      }
    });

    await page.goto(safeUrl.toString(), { waitUntil: 'domcontentloaded' });
    if (waitMs > 0) {
      await page.waitForTimeout(waitMs);
    }

    if (action === 'click') {
      if (!selector) throw new Error('playwright_browse action "click" requires "selector".');
      await page.locator(selector).first().click();
      await page.waitForTimeout(400);
    } else if (action === 'fill') {
      if (!selector) throw new Error('playwright_browse action "fill" requires "selector".');
      await page.locator(selector).first().fill(textToFill);
    }

    let screenshotInfo:
      | {
          screenshotUrl: string;
          screenshotFile: string;
          screenshotBytes: number;
          fullPage: boolean;
        }
      | undefined;

    if (captureScreenshot) {
      const target = allocateScreenshotTarget();
      if (selector && action === 'screenshot') {
        await page.locator(selector).first().screenshot({ path: target.absPath });
      } else {
        await page.screenshot({ path: target.absPath, fullPage });
      }
      const stat = fs.statSync(target.absPath);
      screenshotInfo = {
        screenshotUrl: target.publicUrl,
        screenshotFile: target.relPath,
        screenshotBytes: stat.size,
        fullPage: selector && action === 'screenshot' ? false : fullPage,
      };
    }

    const title = await page.title();
    const finalUrl = page.url();
    const pageData = await page.evaluate((targetSelector: string) => {
      const bodyText = document.body?.innerText || '';
      const links = Array.from(document.querySelectorAll('a[href]'))
        .slice(0, 12)
        .map((a) => ({
          text: (a.textContent || '').trim().slice(0, 80),
          href: (a as HTMLAnchorElement).href,
        }))
        .filter((l) => l.text && l.href.startsWith('http'));

      let tableNodes: HTMLTableElement[] = [];
      if (targetSelector) {
        const scoped = document.querySelector(targetSelector);
        if (scoped) {
          if (scoped.tagName === 'TABLE') {
            tableNodes = [scoped as HTMLTableElement];
          } else {
            tableNodes = Array.from(scoped.querySelectorAll('table'));
          }
        }
      } else {
        tableNodes = Array.from(document.querySelectorAll('table'));
      }

      const tables: Array<{
        caption?: string;
        headers: string[];
        rows: string[][];
        rowCount: number;
        columnCount: number;
      }> = [];

      for (const tbl of tableNodes) {
        if (tables.length >= 8) break;
        const allRows = Array.from(tbl.querySelectorAll('tr'));
        if (allRows.length === 0) continue;

        const cleanCell = (el: Element): string =>
          ((el as HTMLElement).innerText || el.textContent || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 200);

        const rowCells = (tr: Element): string[] =>
          Array.from(tr.querySelectorAll(':scope > th, :scope > td'))
            .slice(0, 16)
            .map(cleanCell);

        const theadRows = Array.from(tbl.querySelectorAll(':scope > thead > tr'))
          .map(rowCells)
          .filter((cells) => cells.some(Boolean));

        let headers: string[] = [];
        let bodyTrs: Element[] = [];

        if (theadRows.length > 0) {
          headers = theadRows[theadRows.length - 1];
          const tbody = tbl.querySelector(':scope > tbody');
          bodyTrs = tbody
            ? Array.from(tbody.querySelectorAll(':scope > tr'))
            : allRows.filter((tr) => !tr.closest('thead'));
        } else {
          const directRows = allRows.filter((tr) => tr.closest('table') === tbl);
          if (directRows.length < 2) continue;
          headers = rowCells(directRows[0]);
          bodyTrs = directRows.slice(1);
        }

        const dataRows = bodyTrs
          .map(rowCells)
          .filter((cells) => cells.some(Boolean));

        if (headers.length === 0 || dataRows.length === 0) continue;

        const columnCount = Math.max(
          headers.length,
          ...dataRows.map((r) => r.length)
        );
        const normalizedHeaders = [...headers];
        while (normalizedHeaders.length < columnCount) {
          normalizedHeaders.push(`Column ${normalizedHeaders.length + 1}`);
        }
        const boundedRows = dataRows.slice(0, 40).map((r) => {
          const copy = [...r];
          while (copy.length < columnCount) copy.push('');
          return copy.slice(0, columnCount);
        });

        const captionText = (tbl.querySelector('caption')?.textContent || '')
          .replace(/\s+/g, ' ')
          .trim();

        tables.push({
          ...(captionText ? { caption: captionText } : {}),
          headers: normalizedHeaders.slice(0, columnCount),
          rows: boundedRows,
          rowCount: boundedRows.length,
          columnCount,
        });
      }

      return {
        textExcerpt: bodyText.replace(/\n{3,}/g, '\n\n').trim(),
        links,
        tables,
      };
    }, selector);

    await context.close();

    const textLimit = action === 'extract_tables' ? 800 : 4000;
    const summaryParts = [`Playwright (${action}): ${title || finalUrl}`];
    if (pageData.tables.length > 0) {
      summaryParts.push(`${pageData.tables.length} table(s)`);
    }
    if (screenshotInfo) {
      summaryParts.push(`screenshot saved (${screenshotInfo.screenshotFile})`);
    }

    return {
      summary: summaryParts.join(' · '),
      output: {
        engine: 'playwright-chromium',
        action,
        url: finalUrl,
        title,
        ...(screenshotInfo ?? {}),
        tables: pageData.tables,
        textExcerpt: pageData.textExcerpt.slice(0, textLimit),
        links: pageData.links,
      },
    };
  } finally {
    await browser.close();
  }
}

async function runHomeAssistantTool(args: Record<string, unknown>): Promise<{
  summary: string;
  output: unknown;
}> {
  const ha = getHomeAssistantSettings();
  if (!ha.baseUrl || !ha.token) {
    throw new Error(
      `Home Assistant is not configured. Set tools.home_assistant.base_url in omnirun.yaml (or HOME_ASSISTANT_URL) and provide ${ha.tokenEnv} in your environment.`
    );
  }
  const base = assertConfiguredEndpointUrl(ha.baseUrl).toString().replace(/\/+$/, '');
  const action = String(args.action ?? 'get_states').trim();
  const headers = {
    Authorization: `Bearer ${ha.token}`,
    'Content-Type': 'application/json',
  };

  if (action === 'get_state') {
    const entityId = String(args.entity_id ?? '').trim();
    if (!entityId) throw new Error('home_assistant "get_state" requires "entity_id".');
    const res = await fetchTextBounded(`${base}/api/states/${encodeURIComponent(entityId)}`, {
      headers,
    });
    if (!res.ok) throw new Error(`Home Assistant error (${res.status}): ${res.text}`);
    const parsed = JSON.parse(res.text) as { entity_id?: string; state?: string };
    return {
      summary: `${parsed.entity_id ?? entityId}: ${parsed.state ?? 'unknown'}`,
      output: parsed,
    };
  }

  if (action === 'call_service') {
    const domain = String(args.domain ?? '').trim();
    const service = String(args.service ?? '').trim();
    if (!domain || !service) {
      throw new Error('home_assistant "call_service" requires "domain" and "service".');
    }
    const payload: Record<string, unknown> = {
      ...(args.service_data && typeof args.service_data === 'object'
        ? (args.service_data as Record<string, unknown>)
        : {}),
      ...(typeof args.entity_id === 'string' && args.entity_id.trim()
        ? { entity_id: args.entity_id.trim() }
        : {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(
        `${base}/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        }
      );
      const raw = await res.text();
      if (!res.ok) throw new Error(`Home Assistant service error (${res.status}): ${raw}`);
      let parsed: unknown = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // keep text
      }
      return {
        summary: `Triggered ${domain}.${service}${payload.entity_id ? ` on ${String(payload.entity_id)}` : ''}`,
        output: parsed,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  const res = await fetchTextBounded(`${base}/api/states`, { headers });
  if (!res.ok) throw new Error(`Home Assistant error (${res.status}): ${res.text}`);
  const states = JSON.parse(res.text) as Array<{
    entity_id: string;
    state: string;
    attributes?: { friendly_name?: string };
  }>;
  const compact = states.slice(0, 40).map((s) => ({
    entity_id: s.entity_id,
    state: s.state,
    name: s.attributes?.friendly_name ?? s.entity_id,
  }));
  return {
    summary: `Retrieved ${compact.length} Home Assistant entities`,
    output: { totalEntities: states.length, entities: compact },
  };
}

function interpolateServerSecrets(str: string): string {
  return str.replace(/\$\{([A-Z0-9_]+)\}/g, (_m, varName: string) => {
    return process.env[varName] ?? '';
  });
}

function interpolateWebhookTemplate(
  template: string,
  args: Record<string, unknown>
): string {
  return template.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_m, key: string) => {
    const val = args[key];
    return val === undefined || val === null ? '' : String(val);
  });
}

async function runWebhookTool(
  webhook: CustomWebhookTool,
  args: Record<string, unknown>
): Promise<{ summary: string; output: unknown }> {
  const endpoint = assertConfiguredEndpointUrl(webhook.url);
  const headers: Record<string, string> = {
    'User-Agent': 'OmniRun-Webhook/1.0',
  };
  if (webhook.headers) {
    for (const [k, v] of Object.entries(webhook.headers)) {
      headers[k] = interpolateServerSecrets(v);
    }
  }

  let body: string | undefined;
  if (webhook.method === 'GET') {
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined && v !== null) {
        endpoint.searchParams.set(
          k,
          typeof v === 'object' ? JSON.stringify(v) : String(v)
        );
      }
    }
  } else {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    body = webhook.body_template
      ? interpolateWebhookTemplate(webhook.body_template, args)
      : JSON.stringify(args);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint.toString(), {
      method: webhook.method,
      headers,
      body,
      signal: controller.signal,
    });
    const text = (await res.text()).slice(0, 8000);
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw text
    }
    if (!res.ok) {
      throw new Error(`Webhook HTTP ${res.status}: ${text.slice(0, 400)}`);
    }
    return {
      summary: `${webhook.name} (${webhook.method} ${res.status})`,
      output: parsed,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function executeOpenTool(params: {
  toolId: string;
  args: Record<string, unknown>;
  approved: boolean;
}): Promise<ToolExecutionResult> {
  const started = Date.now();
  const toolsCfg = getConfig().tools ?? getDefaultToolsConfig();
  const builtinMeta = BUILTIN_CATALOG.find((b) => b.id === params.toolId);
  const webhook = toolsCfg.webhooks.find((w) => w.id === params.toolId);

  const displayName = builtinMeta?.displayName ?? webhook?.name ?? params.toolId;
  const category = builtinMeta?.category ?? webhook?.category ?? 'data';

  if (!params.approved) {
    return {
      ok: false,
      toolId: params.toolId,
      displayName,
      category,
      summary: 'Tool execution blocked: explicit user confirmation is required.',
      output: null,
      durationMs: Date.now() - started,
      error: 'Confirmation required before executing any tool.',
    };
  }

  if (builtinMeta && !toolsCfg.enabled_builtins.includes(builtinMeta.id)) {
    return {
      ok: false,
      toolId: params.toolId,
      displayName,
      category,
      summary: `${displayName} is disabled in omnirun.yaml.`,
      output: null,
      durationMs: Date.now() - started,
      error: `Tool "${params.toolId}" is currently disabled in omnirun.yaml.`,
    };
  }

  try {
    let result: { summary: string; output: unknown };
    switch (params.toolId) {
      case 'weather_time':
        result = await runWeatherTimeTool(params.args);
        break;
      case 'web_search':
        result = await runWebSearchTool(params.args);
        break;
      case 'fetch_url':
        result = await runFetchUrlTool(params.args);
        break;
      case 'rss_read':
        result = await runRssReadTool(params.args);
        break;
      case 'playwright_browse':
        result = await runPlaywrightBrowseTool(params.args);
        break;
      case 'home_assistant':
        result = await runHomeAssistantTool(params.args);
        break;
      case 'skill_read':
        result = await runSkillReadTool(params.args);
        break;
      default:
        if (!webhook) {
          throw new Error(`Unknown tool "${params.toolId}".`);
        }
        result = await runWebhookTool(webhook, params.args);
        break;
    }

    return {
      ok: true,
      toolId: params.toolId,
      displayName,
      category,
      summary: result.summary,
      output: result.output,
      durationMs: Math.max(1, Date.now() - started),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Tool execution failed.';
    return {
      ok: false,
      toolId: params.toolId,
      displayName,
      category,
      summary: msg,
      output: null,
      durationMs: Math.max(1, Date.now() - started),
      error: msg,
    };
  }
}
