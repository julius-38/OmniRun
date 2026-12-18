'use client';

import { Camera, ExternalLink, Rss, Table2 } from 'lucide-react';
import Image from 'next/image';
import type { ExtractedTable, RssFeedItem } from '@/lib/types';

function isSafeHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  return /^https?:\/\//i.test(raw.trim());
}

function isSafeScreenshotUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  return /^\/api\/tools\/screenshots\/[a-zA-Z0-9._%-]+\.png$/i.test(raw.trim());
}

function isExtractedTable(val: unknown): val is ExtractedTable {
  if (!val || typeof val !== 'object') return false;
  const t = val as Record<string, unknown>;
  return Array.isArray(t.headers) && Array.isArray(t.rows);
}

function isRssFeedItem(val: unknown): val is RssFeedItem {
  if (!val || typeof val !== 'object') return false;
  const item = val as Record<string, unknown>;
  return typeof item.title === 'string';
}

export function hasStructuredToolPreview(output: unknown): boolean {
  if (!output || typeof output !== 'object') return false;
  const obj = output as Record<string, unknown>;
  if (isSafeScreenshotUrl(obj.screenshotUrl)) return true;
  if (Array.isArray(obj.tables) && obj.tables.some(isExtractedTable)) return true;
  if (
    (obj.feedFormat === 'rss' || obj.feedFormat === 'atom' || typeof obj.feedTitle === 'string') &&
    Array.isArray(obj.items) &&
    obj.items.some(isRssFeedItem)
  ) {
    return true;
  }
  return false;
}

export function ToolResultPreview({ output }: { output: unknown }) {
  if (!output || typeof output !== 'object') return null;
  const obj = output as Record<string, unknown>;

  const screenshotUrl = isSafeScreenshotUrl(obj.screenshotUrl) ? obj.screenshotUrl : null;
  const screenshotFile = typeof obj.screenshotFile === 'string' ? obj.screenshotFile : null;
  const screenshotBytes =
    typeof obj.screenshotBytes === 'number' ? obj.screenshotBytes : null;

  const tables = Array.isArray(obj.tables)
    ? obj.tables.filter(isExtractedTable).slice(0, 4)
    : [];

  const isFeed =
    obj.feedFormat === 'rss' ||
    obj.feedFormat === 'atom' ||
    typeof obj.feedTitle === 'string';
  const feedItems =
    isFeed && Array.isArray(obj.items)
      ? obj.items.filter(isRssFeedItem).slice(0, 10)
      : [];

  if (!screenshotUrl && tables.length === 0 && feedItems.length === 0) {
    return null;
  }

  return (
    <div className="mt-2.5 space-y-2.5">
      {screenshotUrl && (
        <div className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)]">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 text-[11px]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <Camera className="h-3.5 w-3.5 text-[var(--accent)]" />
              Local Screenshot
              {screenshotFile && (
                <span className="font-mono text-[10px] text-[var(--text-muted)]">
                  {screenshotFile}
                </span>
              )}
            </span>
            <div className="flex items-center gap-2">
              {screenshotBytes !== null && (
                <span className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                  {(screenshotBytes / 1024).toFixed(1)} KB
                </span>
              )}
              <a
                href={screenshotUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 font-mono text-[10px] text-[var(--accent)] hover:underline"
              >
                Open PNG
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          </div>
          <div className="p-2 bg-[var(--bg-canvas)]">
            <Image
              src={screenshotUrl}
              alt="Playwright captured page screenshot"
              width={1280}
              height={800}
              referrerPolicy="no-referrer"
              className="max-h-64 w-full rounded border border-[var(--border-subtle)] object-contain"
            />
          </div>
        </div>
      )}

      {tables.map((tbl, idx) => (
        <div
          key={`table-${idx}`}
          className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)]"
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 text-[11px]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <Table2 className="h-3.5 w-3.5 text-[var(--accent)]" />
              {tbl.caption || `Extracted Table ${idx + 1}`}
            </span>
            <span className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
              {tbl.rowCount} rows × {tbl.columnCount} cols
            </span>
          </div>
          <div className="max-h-60 overflow-auto">
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="sticky top-0 bg-[var(--bg-elevated)] text-[var(--text-primary)]">
                <tr>
                  {tbl.headers.map((header, hIdx) => (
                    <th
                      key={`h-${hIdx}`}
                      className="border-b border-r border-[var(--border-subtle)] px-2.5 py-1.5 font-semibold last:border-r-0 whitespace-nowrap"
                    >
                      {header || `Col ${hIdx + 1}`}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] text-[var(--text-secondary)]">
                {tbl.rows.slice(0, 15).map((row, rIdx) => (
                  <tr key={`r-${rIdx}`} className="hover:bg-[var(--bg-hover)]/40">
                    {tbl.headers.map((_, cIdx) => (
                      <td
                        key={`c-${cIdx}`}
                        className="border-r border-[var(--border-subtle)] px-2.5 py-1.5 align-top last:border-r-0"
                      >
                        {row[cIdx] ?? ''}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {tbl.rows.length > 15 && (
            <div className="border-t border-[var(--border-subtle)] px-3 py-1 font-mono text-[10px] text-[var(--text-muted)]">
              Showing first 15 of {tbl.rows.length} rows
            </div>
          )}
        </div>
      ))}

      {feedItems.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 text-[11px]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <Rss className="h-3.5 w-3.5 text-[var(--accent)]" />
              {typeof obj.feedTitle === 'string' ? obj.feedTitle : 'Feed Articles'}
            </span>
            <div className="flex items-center gap-2 font-mono text-[10px] text-[var(--text-muted)]">
              {typeof obj.feedFormat === 'string' && (
                <span className="uppercase">{obj.feedFormat}</span>
              )}
              {typeof obj.query === 'string' && obj.query && (
                <span>query: &ldquo;{obj.query}&rdquo;</span>
              )}
              <span className="tabular-nums">{feedItems.length} shown</span>
            </div>
          </div>
          <div className="max-h-64 divide-y divide-[var(--border-subtle)] overflow-y-auto">
            {feedItems.map((item, idx) => (
              <div key={`rss-${idx}`} className="px-3 py-2 text-[11px]">
                <div className="flex items-start justify-between gap-2">
                  {isSafeHttpUrl(item.link) ? (
                    <a
                      href={item.link}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-medium text-[var(--text-primary)] hover:text-[var(--accent)] hover:underline"
                    >
                      {item.title}
                    </a>
                  ) : (
                    <span className="font-medium text-[var(--text-primary)]">{item.title}</span>
                  )}
                  {item.published && (
                    <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                      {item.publishedIso
                        ? new Date(item.publishedIso).toLocaleDateString()
                        : item.published.slice(0, 22)}
                    </span>
                  )}
                </div>
                {item.summary && (
                  <p className="mt-1 line-clamp-2 text-[10px] leading-relaxed text-[var(--text-secondary)]">
                    {item.summary}
                  </p>
                )}
                {(item.author || (item.categories && item.categories.length > 0)) && (
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                    {item.author && <span>by {item.author}</span>}
                    {item.categories?.slice(0, 3).map((cat) => (
                      <span
                        key={cat}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[9px]"
                      >
                        {cat}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
