// SPDX-License-Identifier: MIT
// Shared autonomous kernel: WorldStateBlackboard + salience gate + adaptive cadence.
// Keeps low-compute local loops quiet when nothing changed and emits compact tail deltas.

export interface WorldEvent {
  id: string;
  ts: number;
  source: string;
  summary: string;
  salience: number;
}

export interface WorldBlackboardOptions {
  maxEvents?: number;
  minSalienceToWake?: number;
  wakeCooldownMs?: number;
  now?: () => number;
}

export class WorldStateBlackboard {
  private readonly maxEvents: number;
  private readonly minSalienceToWake: number;
  private readonly wakeCooldownMs: number;
  private readonly now: () => number;
  private readonly events: WorldEvent[] = [];
  private cursor = 0;
  private lastWakeAt = 0;
  private seq = 0;

  constructor(options: WorldBlackboardOptions = {}) {
    this.maxEvents = Math.max(10, Math.floor(options.maxEvents ?? 200));
    this.minSalienceToWake = Math.max(0, Math.min(1, options.minSalienceToWake ?? 0.5));
    this.wakeCooldownMs = Math.max(0, Math.floor(options.wakeCooldownMs ?? 15_000));
    this.now = options.now ?? Date.now;
  }

  public pushEvent(input: { source: string; summary: string; salience?: number; ts?: number }): WorldEvent {
    const summary = String(input.summary ?? '').trim();
    if (!summary) throw new Error('World event summary cannot be empty');
    this.seq += 1;
    const ev: WorldEvent = {
      id: `evt_${this.seq}`,
      ts: input.ts ?? this.now(),
      source: String(input.source || 'sensor'),
      summary: summary.slice(0, 320),
      salience: Math.max(0, Math.min(1, input.salience ?? 0.5)),
    };
    this.events.push(ev);
    if (this.events.length > this.maxEvents) {
      const overflow = this.events.length - this.maxEvents;
      this.events.splice(0, overflow);
      this.cursor = Math.max(0, this.cursor - overflow);
    }
    return ev;
  }

  /** Adaptive tick cadence: 5s active, 20s warm, 60s quiet idle. */
  public recommendedCadenceMs(): 5000 | 20000 | 60000 {
    const ts = this.now();
    const latest = this.events.at(-1);
    if (!latest) return 60000;
    const idleMs = ts - latest.ts;
    if (idleMs <= 30_000) return 5000;
    if (idleMs <= 5 * 60_000) return 20000;
    return 60000;
  }

  /** Salience + anti-spam cooldown gate deciding whether to wake the main brain. */
  public shouldWake(): boolean {
    if (this.cursor >= this.events.length) return false;
    const ts = this.now();
    if (this.lastWakeAt > 0 && ts - this.lastWakeAt < this.wakeCooldownMs) return false;
    const unread = this.events.slice(this.cursor);
    return unread.some((e) => e.salience >= this.minSalienceToWake);
  }

  /** Drains unread events into a compact KV-friendly delta string and marks wake cursor. */
  public consumeDelta(maxItems = 8): string {
    if (this.cursor >= this.events.length) return '';
    const unread = this.events.slice(this.cursor);
    this.cursor = this.events.length;
    this.lastWakeAt = this.now();
    const limit = Math.max(1, maxItems);
    let selected = unread;
    if (unread.length > limit) {
      const highSalience = unread.filter((e) => e.salience >= this.minSalienceToWake);
      const keepSet = new Set<WorldEvent>(highSalience.slice(-limit));
      for (let i = unread.length - 1; i >= 0 && keepSet.size < limit; i -= 1) {
        keepSet.add(unread[i]!);
      }
      selected = unread.filter((e) => keepSet.has(e));
    }
    return selected
      .map((e) => `[${e.source}] ${e.summary}`)
      .join(' | ');
  }

  public getEvents(limit = 20): WorldEvent[] {
    return this.events.slice(-Math.max(1, limit));
  }
}
