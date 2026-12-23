// Read-only legacy data migrator: vivian-self-memory.json + social-v2.json -> .tars-save slot.
// NEVER modifies or deletes source files. Strips credentials/tokens/live runtime queues.
// Usage:
//   node scripts/migrate-legacy-to-save.mjs --state-dir <qq-bridge/state> [--saves-root <user-data/saves>] [--slot legacy-import] [--agent-name "AI 伙伴"] [--dry-run] [--json]
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { TarsSaveBus } from '../server/memory/tars-save.ts';

const OWNER_CTX = { channel: 'console', roomType: 'owner_console', isOwner: true };

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function contentKey(scope, content) {
  const norm = String(content ?? '').trim().replace(/\s+/g, ' ');
  return createHash('sha256').update(`${scope}\0${norm}`).digest('hex');
}

function parseLegacyScope(rawKey) {
  const k = String(rawKey ?? '').trim();
  if (/^group:[A-Za-z0-9_-]+$/.test(k)) return { scope: k, valid: true };
  if (/^(private:|console:owner|owner)/i.test(k)) return { scope: 'owner_private', valid: true };
  if (k === 'public' || k === 'console:watch') return { scope: 'public', valid: true };
  return { scope: 'public', valid: false };
}

function loadExistingKeys(savesRoot, slotId) {
  const entriesPath = path.join(savesRoot, slotId, 'L2-episodic', 'entries.json');
  const qPath = path.join(savesRoot, slotId, 'quarantine', 'queue.json');
  const tagIds = new Set();
  const contentHashes = new Set();
  const load = (p) => {
    try {
      return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : [];
    } catch {
      return [];
    }
  };
  for (const row of load(entriesPath)) {
    if (Array.isArray(row.tags)) {
      for (const t of row.tags) {
        if (typeof t === 'string' && t.startsWith('legacy:')) tagIds.add(t);
      }
    }
    contentHashes.add(contentKey(row.scope, row.content));
  }
  for (const row of load(qPath)) {
    contentHashes.add(contentKey(`quarantine:${row.scope}`, row.content));
  }
  return { tagIds, contentHashes };
}

export function migrateLegacyToSave(opts = {}) {
  const stateDir = path.resolve(opts.stateDir || path.join(process.cwd(), 'qq-bridge', 'state'));
  const savesRoot = path.resolve(opts.savesRoot || path.join(process.cwd(), 'user-data', 'saves'));
  const slotId = String(opts.slotId || 'legacy-import').trim();
  const agentName = String(opts.agentName || 'AI 伙伴').trim() || 'AI 伙伴';
  const dryRun = Boolean(opts.dryRun);

  const report = {
    schema: 'tars-legacy-migration-v1',
    dryRun,
    slotId,
    sourceFiles: {
      selfMemory: path.join(stateDir, 'vivian-self-memory.json'),
      socialV2: path.join(stateDir, 'social-v2.json'),
    },
    sourcePresent: { selfMemory: false, socialV2: false },
    counts: {
      imported: 0,
      duplicate: 0,
      quarantined: 0,
      unmapped: 0,
      secretsSkipped: 0,
    },
    details: {
      selfEntriesSeen: 0,
      workingEventsSeen: 0,
      crossRoomSeen: 0,
      sharedNotesSeen: 0,
      conversationsSeen: 0,
      recentMessagesSkipped: 0,
    },
    snapshotId: null,
  };

  // 0. Pre-validate ALL source JSON files before creating the slot or writing ANY record.
  const selfData = readJsonSafe(report.sourceFiles.selfMemory);
  const socialData = readJsonSafe(report.sourceFiles.socialV2);

  const bus = new TarsSaveBus(savesRoot);
  if (!dryRun) {
    const existing = bus.listSlots().some((s) => s.slotId === slotId);
    if (!existing) {
      bus.createSlot({ slotId, agentName });
    } else {
      bus.createSnapshot(slotId, 'pre-legacy-migration');
    }
  }
  const seen = loadExistingKeys(savesRoot, slotId);

  const recordEpisode = (scope, content, tags, legacyTag) => {
    const text = String(content ?? '').trim();
    if (!text) {
      report.counts.unmapped += 1;
      return;
    }
    const ck = contentKey(scope, text);
    if ((legacyTag && seen.tagIds.has(legacyTag)) || seen.contentHashes.has(ck)) {
      report.counts.duplicate += 1;
      return;
    }
    if (!dryRun) {
      const finalTags = legacyTag ? [...tags, legacyTag] : tags;
      bus.remember(slotId, {
        scope,
        content: text,
        tags: [...new Set(finalTags.filter(Boolean))],
        source: 'legacy-migrator',
        caller: OWNER_CTX,
      });
    }
    if (legacyTag) seen.tagIds.add(legacyTag);
    seen.contentHashes.add(ck);
    report.counts.imported += 1;
  };

  const recordQuarantine = (scope, content, tags, reason) => {
    const text = String(content ?? '').trim();
    if (!text) {
      report.counts.unmapped += 1;
      return;
    }
    const ck = contentKey(`quarantine:${scope}`, text);
    if (seen.contentHashes.has(ck)) {
      report.counts.duplicate += 1;
      return;
    }
    if (!dryRun) {
      bus.quarantineWrite(slotId, {
        scope,
        content: text,
        tags: [...new Set(tags.filter(Boolean))],
        source: 'legacy-migrator',
        reason,
      });
    }
    seen.contentHashes.add(ck);
    report.counts.quarantined += 1;
  };

  // 1. vivian-self-memory.json (read-only; already parsed above)
  if (selfData && typeof selfData === 'object') {
    report.sourcePresent.selfMemory = true;
    const entries = Array.isArray(selfData.entries) ? selfData.entries : [];
    report.details.selfEntriesSeen = entries.length;
    for (const item of entries) {
      if (!item || typeof item !== 'object') {
        report.counts.unmapped += 1;
        continue;
      }
      const id = item.id ? String(item.id).trim() : '';
      const legacyTag = id ? `legacy:vivian-self:${id}` : '';
      const tags = ['migrated', 'vivian-self'];
      if (item.category) tags.push(`cat:${String(item.category)}`);
      if (item.pinned === true) tags.push('pinned');
      if (Array.isArray(item.tags)) {
        for (const t of item.tags) if (typeof t === 'string' && t.trim()) tags.push(t.trim());
      }
      if (typeof item.text !== 'string' || !item.text.trim()) {
        recordQuarantine('owner_private', JSON.stringify(item).slice(0, 400), tags, 'missing_text_field');
        continue;
      }
      recordEpisode('owner_private', item.text, tags, legacyTag);
    }
  }

  // 2. social-v2.json (read-only; already parsed above; NEVER copies tokens/sessions/queues)
  if (socialData && typeof socialData === 'object') {
    report.sourcePresent.socialV2 = true;

    if (socialData.conversations && typeof socialData.conversations === 'object') {
      const convEntries = Object.entries(socialData.conversations);
      report.details.conversationsSeen = convEntries.length;
      for (const [, conv] of convEntries) {
        if (!conv || typeof conv !== 'object') continue;
        if (conv.agentToken) report.counts.secretsSkipped += 1;
        if (Array.isArray(conv.recentMessages)) {
          report.details.recentMessagesSkipped += conv.recentMessages.length;
          report.counts.unmapped += conv.recentMessages.length;
        }
      }
    }

    const wmEvents = socialData.workingMemory && Array.isArray(socialData.workingMemory.events)
      ? socialData.workingMemory.events
      : [];
    report.details.workingEventsSeen = wmEvents.length;
    for (const ev of wmEvents) {
      if (!ev || typeof ev !== 'object') {
        report.counts.unmapped += 1;
        continue;
      }
      const text = typeof ev.text === 'string' ? ev.text : (typeof ev.summary === 'string' ? ev.summary : '');
      if (!text.trim()) {
        report.counts.unmapped += 1;
        continue;
      }
      const parsed = parseLegacyScope(ev.scope || ev.conversationKey || ev.key);
      const legacyTag = ev.id ? `legacy:social-wm:${String(ev.id)}` : '';
      if (parsed.valid) {
        recordEpisode(parsed.scope, text, ['migrated', 'social-v2', 'working-memory'], legacyTag);
      } else {
        recordQuarantine('public', text, ['migrated', 'social-v2'], 'unknown_legacy_scope');
      }
    }

    const crossEntries = socialData.crossRoom && Array.isArray(socialData.crossRoom.entries)
      ? socialData.crossRoom.entries
      : [];
    report.details.crossRoomSeen = crossEntries.length;
    for (const ce of crossEntries) {
      const text = typeof ce === 'string' ? ce : (ce && typeof ce === 'object' ? (ce.text || ce.summary || ce.note || '') : '');
      if (!String(text).trim()) {
        report.counts.unmapped += 1;
        continue;
      }
      // Cross-room digests go to quarantine for explicit owner approval before entering searchable memory.
      recordQuarantine('public', String(text), ['migrated', 'social-v2', 'cross-room'], 'cross_room_review_required');
    }

    const sharedNotes = socialData.groupPolicy && Array.isArray(socialData.groupPolicy.sharedNotes)
      ? socialData.groupPolicy.sharedNotes
      : [];
    report.details.sharedNotesSeen = sharedNotes.length;
    for (const note of sharedNotes) {
      const text = typeof note === 'string' ? note : (note && typeof note === 'object' ? (note.text || note.note || '') : '');
      if (!String(text).trim()) {
        report.counts.unmapped += 1;
        continue;
      }
      recordQuarantine('public', String(text), ['migrated', 'social-v2', 'shared-note'], 'shared_note_review_required');
    }
  }

  if (!dryRun && (report.counts.imported > 0 || report.counts.quarantined > 0)) {
    const snap = bus.createSnapshot(slotId, 'legacy-migrated');
    report.snapshotId = snap.snapshotId;
  }

  return report;
}

function isMain() {
  try {
    return path.resolve(process.argv[1] || '') === path.resolve(import.meta.filename);
  } catch {
    return false;
  }
}

if (isMain()) {
  const args = process.argv.slice(2);
  const flagVal = (name) => {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const report = migrateLegacyToSave({
    stateDir: flagVal('--state-dir'),
    savesRoot: flagVal('--saves-root'),
    slotId: flagVal('--slot'),
    agentName: flagVal('--agent-name'),
    dryRun: args.includes('--dry-run'),
  });
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[migrate-legacy] slot=${report.slotId} dryRun=${report.dryRun}`);
    console.log(`  imported=${report.counts.imported} duplicate=${report.counts.duplicate} quarantined=${report.counts.quarantined} unmapped=${report.counts.unmapped} secretsSkipped=${report.counts.secretsSkipped}`);
    if (report.snapshotId) console.log(`  snapshot=${report.snapshotId}`);
  }
}
