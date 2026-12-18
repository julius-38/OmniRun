import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  BuiltinToolId,
  CustomWebhookTool,
  OpenToolDescriptor,
  PlaywrightStatus,
  ToolExecutionResult,
  ToolsRegistryPayload,
} from '../lib/types';
import { getConfig, getDefaultToolsConfig } from './config';

const MAX_RESPONSE_BYTES = 1_500_000;
const DEFAULT_FETCH_TIMEOUT_MS = 12_000;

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
  const token = process.env[tokenEnv]?.trim() || null;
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
      'Read live headlines, publish dates, links, and summaries from any RSS 2.0 or Atom feed URL or configured RSS preset.',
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
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Number of feed items to return (default 8)',
      },
    ],
  },
  {
    id: 'playwright_browse',
    displayName: 'Playwright Browser',
    description:
      'Open a public webpage in a real local headless Chromium browser (Playwright) to render JavaScript apps, read page text/links, or click/fill elements.',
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
        description: '"read" (default), "click", or "fill"',
      },
      {
        name: 'selector',
        type: 'string',
        required: false,
        description: 'Optional CSS selector for click or fill action',
      },
      {
        name: 'text',
        type: 'string',
        required: false,
        description: 'Text to type when action is "fill"',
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

function extractXmlTag(block: string, tagNames: string[]): string {
  for (const tag of tagNames) {
    const regex = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const m = regex.exec(block);
    if (m) {
      return decodeHtmlEntities(m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    }
  }
  return '';
}

function extractAtomLink(block: string): string {
  const attrMatch = /<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  if (attrMatch) return decodeHtmlEntities(attrMatch[1].trim());
  return extractXmlTag(block, ['link']);
}

async function runRssReadTool(args: Record<string, unknown>): Promise<{
  summary: string;
  output: unknown;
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
  const limit = Math.min(20, Math.max(1, Number(args.limit ?? 8) || 8));

  const res = await fetchTextBounded(safeUrl.toString(), {
    headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
  });
  if (!res.ok) {
    throw new Error(`Feed request returned HTTP ${res.status}.`);
  }

  const xml = res.text;
  const feedTitle = extractXmlTag(xml.split(/<(?:item|entry)[\s>]/i)[0] || xml, ['title']);

  const items: Array<{ title: string; link: string; published: string; summary: string }> = [];
  const itemMatches = [
    ...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi),
    ...xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi),
  ];

  for (const m of itemMatches) {
    if (items.length >= limit) break;
    const block = m[1];
    const title = extractXmlTag(block, ['title']);
    const link = extractAtomLink(block);
    const published = extractXmlTag(block, ['pubDate', 'published', 'updated', 'dc:date']);
    const summary = extractXmlTag(block, ['description', 'summary', 'content']).slice(0, 280);
    if (title || link) {
      items.push({ title: title || '(untitled)', link, published, summary });
    }
  }

  return {
    summary: `Read ${items.length} items from ${feedTitle || safeUrl.hostname}`,
    output: {
      feedTitle: feedTitle || safeUrl.hostname,
      url: safeUrl.toString(),
      itemCount: items.length,
      items,
    },
  };
}

async function runPlaywrightBrowseTool(args: Record<string, unknown>): Promise<{
  summary: string;
  output: unknown;
}> {
  const rawUrl = String(args.url ?? args.input ?? '').trim();
  if (!rawUrl) {
    throw new Error('playwright_browse requires a "url" string.');
  }
  const safeUrl = await assertSafePublicUrl(rawUrl);
  const action = String(args.action ?? 'read').toLowerCase();
  const selector = typeof args.selector === 'string' ? args.selector.trim() : '';
  const textToFill = typeof args.text === 'string' ? args.text : '';
  const waitMs = Math.min(5000, Math.max(0, Number(args.wait_ms ?? 500) || 500));

  const status = detectPlaywrightStatus();
  const toolsCfg = getConfig().tools ?? getDefaultToolsConfig();

  if (!status.available || !status.executablePath) {
    if (action !== 'read') {
      throw new Error(
        `Playwright interactive action "${action}" requires a local Chromium/Chrome binary. ${status.message}`
      );
    }
    const fallback = await fetchTextBounded(safeUrl.toString());
    if (!fallback.ok) {
      throw new Error(`Fallback HTTP fetch failed (${fallback.status}).`);
    }
    const parsed = stripHtmlToText(fallback.text);
    return {
      summary: `Read ${parsed.title || safeUrl.hostname} (HTTP fallback — local Chromium not installed)`,
      output: {
        engine: 'http-fallback',
        notice: status.message,
        url: fallback.finalUrl,
        title: parsed.title,
        textExcerpt: parsed.text.slice(0, 5000),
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

    const title = await page.title();
    const finalUrl = page.url();
    const pageData = await page.evaluate(() => {
      const bodyText = document.body?.innerText || '';
      const links = Array.from(document.querySelectorAll('a[href]'))
        .slice(0, 12)
        .map((a) => ({
          text: (a.textContent || '').trim().slice(0, 80),
          href: (a as HTMLAnchorElement).href,
        }))
        .filter((l) => l.text && l.href.startsWith('http'));
      return {
        textExcerpt: bodyText.replace(/\n{3,}/g, '\n\n').trim().slice(0, 5000),
        links,
      };
    });

    await context.close();

    return {
      summary: `Playwright (${action}): ${title || finalUrl}`,
      output: {
        engine: 'playwright-chromium',
        action,
        url: finalUrl,
        title,
        textExcerpt: pageData.textExcerpt,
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
