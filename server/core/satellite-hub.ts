// SPDX-License-Identifier: MIT
// Pure cross-platform Thin Satellite Hub core (zero global singletons, zero consoleToken leaks).
// Lets remote laptops/tablets (e.g. office macOS CLI agent or PWA /satellite.html) pair with the
// home TARS host using a short-lived 6-digit pairing code and scoped satellite bearer token.

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { PassiveTimelineStore } from './passive-timeline.ts';

export type SatellitePlatform = 'darwin' | 'win32' | 'linux' | 'pwa' | 'unknown';
export type SatelliteHudMood = 'idle' | 'listening' | 'thinking' | 'speaking' | 'alert';

export interface SatellitePermissions {
  readonly chat: boolean;
  readonly hud: boolean;
  readonly screenPush: boolean;
  readonly timelinePush: boolean;
  readonly desktopAct: boolean;
}

export interface SatelliteRecord {
  readonly id: string;
  readonly name: string;
  readonly platform: SatellitePlatform;
  readonly tokenHash: string;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly activeApp: string;
  readonly activeWindow: string;
  readonly permissions: SatellitePermissions;
}

export interface PublicSatelliteView {
  readonly id: string;
  readonly name: string;
  readonly platform: SatellitePlatform;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly online: boolean;
  readonly activeApp: string;
  readonly activeWindow: string;
  readonly hasScreenFrame: boolean;
  readonly screenFrameAt: number | null;
  readonly permissions: SatellitePermissions;
}

export interface SatelliteEvent {
  readonly kind: 'hud' | 'caption' | 'reply' | 'satellites' | 'ping';
  readonly ts: number;
  readonly data: Record<string, unknown>;
}

export interface PairingCodeInfo {
  readonly code: string;
  readonly expiresAt: number;
}

export interface SatelliteScreenFrame {
  readonly ts: number;
  readonly mimeType: string;
  readonly base64: string;
}

const DEFAULT_PERMISSIONS: SatellitePermissions = {
  chat: true,
  hud: true,
  screenPush: false,
  timelinePush: false,
  desktopAct: false,
};

const ONLINE_WINDOW_MS = 65_000;
const PAIR_CODE_TTL_MS = 5 * 60_000;
const MAX_PAIR_ATTEMPTS = 8;
const MAX_FRAMES_PER_SAT = 2;
const MAX_FRAME_BYTES = 1_200_000;

function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch (err) {
    void err;
    return false;
  }
}

function normalizePlatform(raw: unknown): SatellitePlatform {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'darwin' || v === 'mac' || v === 'macos') return 'darwin';
  if (v === 'win32' || v === 'win' || v === 'windows') return 'win32';
  if (v === 'linux') return 'linux';
  if (v === 'pwa' || v === 'web' || v === 'browser') return 'pwa';
  return 'unknown';
}

function cleanLabel(raw: unknown, maxLen = 64): string {
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, maxLen);
}

export interface SatelliteHubOptions {
  readonly storePath?: string;
  readonly now?: () => number;
  readonly timeline?: PassiveTimelineStore;
  readonly onlineWindowMs?: number;
}

export interface SatelliteHub {
  mintPairingCode(ttlMs?: number): PairingCodeInfo;
  getPairingStatus(): { active: boolean; code?: string; expiresAt?: number };
  exchangePairingCode(input: {
    code: string;
    name?: string;
    platform?: string;
  }): { ok: true; satToken: string; satellite: PublicSatelliteView } | { ok: false; error: string };
  authenticate(rawToken: string): SatelliteRecord | null;
  revoke(id: string): boolean;
  setPermissions(id: string, patch: Partial<SatellitePermissions>): PublicSatelliteView | null;
  heartbeat(satId: string, input: { app?: string; windowTitle?: string; name?: string }): PublicSatelliteView | null;
  pushFrame(satId: string, input: { base64: string; mimeType?: string }): { ok: boolean; error?: string };
  getLatestFrame(satId: string): SatelliteScreenFrame | null;
  broadcast(event: Omit<SatelliteEvent, 'ts'>): void;
  setHudState(state: SatelliteHudMood, caption?: string): void;
  getHudState(): { mood: SatelliteHudMood; caption: string; updatedAt: number };
  subscribe(listener: (evt: SatelliteEvent) => void): () => void;
  listSatellites(): PublicSatelliteView[];
}

export function createSatelliteHub(opts: SatelliteHubOptions = {}): SatelliteHub {
  const storePath = opts.storePath ? path.resolve(opts.storePath) : null;
  const nowFn = opts.now ?? (() => Date.now());
  const onlineWindowMs = Math.max(5_000, opts.onlineWindowMs ?? ONLINE_WINDOW_MS);

  let records: SatelliteRecord[] = [];
  let activePair: { code: string; expiresAt: number; attempts: number } | null = null;
  let hudState: { mood: SatelliteHudMood; caption: string; updatedAt: number } = {
    mood: 'idle',
    caption: '',
    updatedAt: nowFn(),
  };
  const framesBySat = new Map<string, SatelliteScreenFrame[]>();
  const listeners = new Set<(evt: SatelliteEvent) => void>();

  if (storePath && fs.existsSync(storePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8')) as { satellites?: SatelliteRecord[] };
      if (Array.isArray(parsed?.satellites)) {
        records = parsed.satellites.filter((r) => r && typeof r.id === 'string' && typeof r.tokenHash === 'string');
      }
    } catch (err) {
      void err;
    }
  }

  function persist(): void {
    if (!storePath) return;
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    const tmp = `${storePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ schema: 'tars-satellites-v1', satellites: records }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmp, storePath);
  }

  function toPublicView(rec: SatelliteRecord, now: number): PublicSatelliteView {
    const ring = framesBySat.get(rec.id) ?? [];
    const latestFrame = ring.length > 0 ? ring[ring.length - 1] : null;
    return {
      id: rec.id,
      name: rec.name,
      platform: rec.platform,
      createdAt: rec.createdAt,
      lastSeenAt: rec.lastSeenAt,
      online: now - rec.lastSeenAt <= onlineWindowMs,
      activeApp: rec.activeApp,
      activeWindow: rec.activeWindow,
      hasScreenFrame: Boolean(latestFrame),
      screenFrameAt: latestFrame ? latestFrame.ts : null,
      permissions: { ...rec.permissions },
    };
  }

  function broadcast(event: Omit<SatelliteEvent, 'ts'>): void {
    const full: SatelliteEvent = { ...event, ts: nowFn() };
    for (const fn of listeners) {
      try {
        fn(full);
      } catch (err) {
        void err;
      }
    }
  }

  return {
    mintPairingCode(ttlMs = PAIR_CODE_TTL_MS) {
      const code = String(randomInt(100_000, 1_000_000));
      const expiresAt = nowFn() + Math.max(30_000, Math.min(30 * 60_000, ttlMs));
      activePair = { code, expiresAt, attempts: 0 };
      return { code, expiresAt };
    },

    getPairingStatus() {
      const now = nowFn();
      if (!activePair || now >= activePair.expiresAt) {
        activePair = null;
        return { active: false };
      }
      return { active: true, code: activePair.code, expiresAt: activePair.expiresAt };
    },

    exchangePairingCode(input) {
      const now = nowFn();
      if (!activePair || now >= activePair.expiresAt) {
        activePair = null;
        return { ok: false, error: 'pairing_code_expired' };
      }
      activePair.attempts += 1;
      if (activePair.attempts > MAX_PAIR_ATTEMPTS) {
        activePair = null;
        return { ok: false, error: 'pairing_rate_limited' };
      }
      const candidate = String(input.code ?? '').trim();
      if (candidate !== activePair.code) {
        return { ok: false, error: 'invalid_pairing_code' };
      }
      // Single-use pairing code consumed immediately
      activePair = null;
      const satToken = `sat_${randomBytes(24).toString('base64url')}`;
      const id = `sat-${randomBytes(6).toString('hex')}`;
      const platform = normalizePlatform(input.platform);
      const name = cleanLabel(input.name, 48) || (platform === 'darwin' ? 'Office Mac' : platform === 'pwa' ? 'Web HUD' : 'Satellite');
      const rec: SatelliteRecord = {
        id,
        name,
        platform,
        tokenHash: hashToken(satToken),
        createdAt: now,
        lastSeenAt: now,
        activeApp: '',
        activeWindow: '',
        permissions: { ...DEFAULT_PERMISSIONS },
      };
      records.push(rec);
      persist();
      const pub = toPublicView(rec, now);
      broadcast({ kind: 'satellites', data: { count: records.length, updatedId: id } });
      return { ok: true, satToken, satellite: pub };
    },

    authenticate(rawToken) {
      const clean = String(rawToken ?? '').trim();
      if (!clean.startsWith('sat_') || clean.length < 16) return null;
      const digest = hashToken(clean);
      return records.find((r) => safeEqualHex(r.tokenHash, digest)) ?? null;
    },

    revoke(id) {
      const before = records.length;
      records = records.filter((r) => r.id !== id);
      framesBySat.delete(id);
      if (records.length !== before) {
        persist();
        broadcast({ kind: 'satellites', data: { count: records.length, revokedId: id } });
        return true;
      }
      return false;
    },

    setPermissions(id, patch) {
      const idx = records.findIndex((r) => r.id === id);
      if (idx < 0) return null;
      const prev = records[idx]!;
      const next: SatelliteRecord = {
        ...prev,
        permissions: {
          chat: typeof patch.chat === 'boolean' ? patch.chat : prev.permissions.chat,
          hud: typeof patch.hud === 'boolean' ? patch.hud : prev.permissions.hud,
          screenPush: typeof patch.screenPush === 'boolean' ? patch.screenPush : prev.permissions.screenPush,
          timelinePush: typeof patch.timelinePush === 'boolean' ? patch.timelinePush : prev.permissions.timelinePush,
          // Hard safe default: remote satellites never gain raw desktopAct unless explicitly toggled true
          desktopAct: typeof patch.desktopAct === 'boolean' ? patch.desktopAct : prev.permissions.desktopAct,
        },
      };
      records[idx] = next;
      persist();
      return toPublicView(next, nowFn());
    },

    heartbeat(satId, input) {
      const idx = records.findIndex((r) => r.id === satId);
      if (idx < 0) return null;
      const now = nowFn();
      const prev = records[idx]!;
      const activeApp = input.app !== undefined ? cleanLabel(input.app, 64) : prev.activeApp;
      const activeWindow = input.windowTitle !== undefined ? cleanLabel(input.windowTitle, 180) : prev.activeWindow;
      const next: SatelliteRecord = {
        ...prev,
        name: input.name ? cleanLabel(input.name, 48) || prev.name : prev.name,
        lastSeenAt: now,
        activeApp,
        activeWindow,
      };
      records[idx] = next;
      if (opts.timeline && next.permissions.timelinePush && (activeApp || activeWindow)) {
        opts.timeline.record({
          source: `sat:${next.name}`,
          app: activeApp,
          title: activeWindow,
          ts: now,
        });
      }
      return toPublicView(next, now);
    },

    pushFrame(satId, input) {
      const rec = records.find((r) => r.id === satId);
      if (!rec) return { ok: false, error: 'satellite_not_found' };
      if (!rec.permissions.screenPush) return { ok: false, error: 'screen_push_forbidden' };
      const b64 = String(input.base64 ?? '').replace(/^data:image\/[a-z+]+;base64,/i, '').trim();
      if (!b64 || b64.length > MAX_FRAME_BYTES) return { ok: false, error: 'invalid_or_oversized_frame' };
      const mimeType = input.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
      const ring = framesBySat.get(satId) ?? [];
      ring.push({ ts: nowFn(), mimeType, base64: b64 });
      while (ring.length > MAX_FRAMES_PER_SAT) ring.shift();
      framesBySat.set(satId, ring);
      return { ok: true };
    },

    getLatestFrame(satId) {
      const ring = framesBySat.get(satId);
      return ring && ring.length > 0 ? ring[ring.length - 1]! : null;
    },

    broadcast,

    setHudState(mood, caption) {
      const now = nowFn();
      hudState = {
        mood,
        caption: caption !== undefined ? cleanLabel(caption, 400) : hudState.caption,
        updatedAt: now,
      };
      broadcast({ kind: 'hud', data: { ...hudState } });
    },

    getHudState: () => ({ ...hudState }),

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    listSatellites() {
      const now = nowFn();
      return records.map((r) => toPublicView(r, now));
    },
  };
}
