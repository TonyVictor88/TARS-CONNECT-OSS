// SPDX-License-Identifier: MIT
// Pure, low-power passive desktop timeline memory (Screenpipe-inspired, 100% local, zero cloud upload).
// Safe-by-default: disabled until explicitly opted in by the owner.
// Filters sensitive/private windows (incognito, password managers, banking, credential views)
// before persistence, deduplicates consecutive identical windows, and supports bounded rolling recall.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export interface PassiveTimelineEntry {
  readonly id: string;
  readonly ts: number;
  readonly source: string;
  readonly app: string;
  readonly title: string;
  readonly summary?: string;
}

export interface PassiveTimelineConfig {
  readonly enabled: boolean;
  readonly minIntervalMs: number;
  readonly maxEntries: number;
  readonly retentionDays: number;
}

export const DEFAULT_PASSIVE_TIMELINE_CONFIG: PassiveTimelineConfig = {
  enabled: false,
  minIntervalMs: 15_000,
  maxEntries: 2000,
  retentionDays: 7,
};

const PRIVATE_WINDOW_RE = /(?:incognito|inprivate|private\s+browsing|无痕|隐私浏览|1password|bitwarden|keepass|lastpass|keychain|钥匙串|bank|银行|支付宝|微信支付|paypal|wallet|metamask|password|密码|credential|凭据|secret|\.env\b)/iu;

export function isPrivateOrSensitiveWindow(app: string, title: string): boolean {
  const combined = `${String(app ?? '')} ${String(title ?? '')}`.trim();
  if (!combined) return true;
  return PRIVATE_WINDOW_RE.test(combined);
}

function sanitizeLine(raw: string, maxLen = 180): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function normalizeTimelineSample(input: {
  source?: string;
  app?: string;
  title?: string;
  summary?: string;
  ts?: number;
}): PassiveTimelineEntry | null {
  const app = sanitizeLine(input.app ?? '', 64);
  const title = sanitizeLine(input.title ?? '', 180);
  if (!app && !title) return null;
  if (isPrivateOrSensitiveWindow(app, title)) return null;
  const summary = sanitizeLine(input.summary ?? '', 240);
  return {
    id: `tl-${randomUUID().slice(0, 12)}`,
    ts: Number.isFinite(Number(input.ts)) ? Number(input.ts) : Date.now(),
    source: sanitizeLine(input.source ?? 'local', 48) || 'local',
    app: app || 'unknown',
    title: title || app || 'untitled',
    ...(summary ? { summary } : {}),
  };
}

export function queryPassiveTimeline(
  entries: readonly PassiveTimelineEntry[],
  opts: { query?: string; sinceMs?: number; limit?: number; source?: string } = {},
): PassiveTimelineEntry[] {
  const sinceMs = Number.isFinite(Number(opts.sinceMs)) ? Number(opts.sinceMs) : 0;
  const sourceFilter = String(opts.source ?? '').trim().toLowerCase();
  const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.limit ?? 20))));
  const qRaw = String(opts.query ?? '').trim().toLowerCase();
  const tokens = qRaw
    ? qRaw.split(/[\s,，。.!！?？:：;；/\\|()（）]+/).filter((t) => t.length >= 2)
    : [];

  const filtered = entries.filter((e) => {
    if (!e || e.ts < sinceMs) return false;
    if (sourceFilter && e.source.toLowerCase() !== sourceFilter) return false;
    if (!tokens.length) return true;
    const hay = `${e.app} ${e.title} ${e.summary ?? ''} ${e.source}`.toLowerCase();
    return tokens.some((tok) => hay.includes(tok));
  });

  if (!tokens.length) {
    return filtered.slice().sort((a, b) => b.ts - a.ts).slice(0, limit);
  }

  return filtered
    .map((entry) => {
      const hay = `${entry.app} ${entry.title} ${entry.summary ?? ''}`.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (entry.title.toLowerCase().includes(tok)) score += 3;
        else if (entry.app.toLowerCase().includes(tok)) score += 2;
        else if (hay.includes(tok)) score += 1;
      }
      return { entry, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.entry.ts - a.entry.ts)
    .slice(0, limit)
    .map((x) => x.entry);
}

export interface PassiveTimelineStore {
  getConfig(): PassiveTimelineConfig;
  setConfig(patch: Partial<PassiveTimelineConfig>): PassiveTimelineConfig;
  record(input: { source?: string; app?: string; title?: string; summary?: string; ts?: number; force?: boolean }): {
    recorded: boolean;
    reason?: string;
    entry?: PassiveTimelineEntry;
  };
  query(opts?: { query?: string; sinceMs?: number; limit?: number; source?: string }): PassiveTimelineEntry[];
  count(): number;
}

export function createPassiveTimelineStore(opts: {
  filePath?: string;
  configPath?: string;
  now?: () => number;
  config?: Partial<PassiveTimelineConfig>;
} = {}): PassiveTimelineStore {
  const filePath = opts.filePath ? path.resolve(opts.filePath) : null;
  const configPath = opts.configPath ? path.resolve(opts.configPath) : null;
  const nowFn = opts.now ?? (() => Date.now());

  let config: PassiveTimelineConfig = {
    ...DEFAULT_PASSIVE_TIMELINE_CONFIG,
    ...(opts.config ?? {}),
  };
  let entries: PassiveTimelineEntry[] = [];
  const lastBySource = new Map<string, { sig: string; ts: number }>();

  if (configPath && fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Partial<PassiveTimelineConfig>;
      config = {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : config.enabled,
        minIntervalMs: Number.isFinite(Number(parsed.minIntervalMs)) ? Math.max(1000, Number(parsed.minIntervalMs)) : config.minIntervalMs,
        maxEntries: Number.isFinite(Number(parsed.maxEntries)) ? Math.max(50, Math.min(20_000, Math.floor(Number(parsed.maxEntries)))) : config.maxEntries,
        retentionDays: Number.isFinite(Number(parsed.retentionDays)) ? Math.max(1, Math.min(90, Math.floor(Number(parsed.retentionDays)))) : config.retentionDays,
      };
    } catch (err) {
      void err;
    }
  }

  if (filePath && fs.existsSync(filePath)) {
    try {
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as PassiveTimelineEntry;
          if (parsed && typeof parsed.id === 'string' && typeof parsed.title === 'string' && Number.isFinite(parsed.ts)) {
            entries.push(parsed);
          }
        } catch (err) {
          void err;
        }
      }
      if (entries.length > config.maxEntries) {
        entries = entries.slice(-config.maxEntries);
      }
    } catch (err) {
      void err;
    }
  }

  function prune(now: number): void {
    const cutoff = now - config.retentionDays * 86_400_000;
    if (entries.length > 0 && entries[0]!.ts < cutoff) {
      entries = entries.filter((e) => e.ts >= cutoff);
    }
    if (entries.length > config.maxEntries) {
      entries = entries.slice(-config.maxEntries);
    }
  }

  function persistConfig(): void {
    if (!configPath) return;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmp = `${configPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, configPath);
  }

  function appendDisk(entry: PassiveTimelineEntry): void {
    if (!filePath) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  return {
    getConfig: () => ({ ...config }),
    setConfig(patch) {
      config = {
        enabled: typeof patch.enabled === 'boolean' ? patch.enabled : config.enabled,
        minIntervalMs: Number.isFinite(Number(patch.minIntervalMs)) ? Math.max(1000, Number(patch.minIntervalMs)) : config.minIntervalMs,
        maxEntries: Number.isFinite(Number(patch.maxEntries)) ? Math.max(50, Math.min(20_000, Math.floor(Number(patch.maxEntries)))) : config.maxEntries,
        retentionDays: Number.isFinite(Number(patch.retentionDays)) ? Math.max(1, Math.min(90, Math.floor(Number(patch.retentionDays)))) : config.retentionDays,
      };
      persistConfig();
      return { ...config };
    },
    record(input) {
      if (!config.enabled && input.force !== true) {
        return { recorded: false, reason: 'timeline_disabled' };
      }
      const ts = Number.isFinite(Number(input.ts)) ? Number(input.ts) : nowFn();
      const normalized = normalizeTimelineSample({ ...input, ts });
      if (!normalized) {
        return { recorded: false, reason: 'privacy_or_empty_filtered' };
      }
      const sig = `${normalized.app.toLowerCase()}||${normalized.title.toLowerCase()}`;
      const prev = lastBySource.get(normalized.source);
      if (prev && prev.sig === sig && ts - prev.ts < Math.max(60_000, config.minIntervalMs * 4)) {
        return { recorded: false, reason: 'duplicate_window' };
      }
      if (prev && ts - prev.ts < config.minIntervalMs && input.force !== true) {
        return { recorded: false, reason: 'rate_limited' };
      }
      lastBySource.set(normalized.source, { sig, ts });
      entries.push(normalized);
      prune(ts);
      try {
        appendDisk(normalized);
      } catch (err) {
        void err;
      }
      return { recorded: true, entry: normalized };
    },
    query: (qOpts = {}) => queryPassiveTimeline(entries, qOpts),
    count: () => entries.length,
  };
}
