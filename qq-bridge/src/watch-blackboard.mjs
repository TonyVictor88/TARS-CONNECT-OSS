/**
 * W252-D · 自主陪伴统一视觉黑板（events.jsonl 永不截断追加 + 仅主人私聊游标读取）
 */
import fs from 'node:fs';
import path from 'node:path';

export function isOwnerPrivateRoomKey(targetKey, ownerQQ) {
  const cleanKey = String(targetKey ?? '').trim();
  const cleanOwner = String(ownerQQ ?? '').trim();
  if (!cleanKey) return false;
  if (cleanKey === 'master' || cleanKey === 'console:owner') return true;
  if (!cleanOwner) return false;
  return cleanKey === `private:${cleanOwner}`;
}

export function createWatchBlackboard({ stateDir, now = () => Date.now() } = {}) {
  const dir = path.join(String(stateDir || '.'), 'watch-blackboard');
  const eventsFile = path.join(dir, 'events.jsonl');
  let seq = 0;

  function loadInitialSeq() {
    try {
      if (!fs.existsSync(eventsFile)) return 0;
      const raw = fs.readFileSync(eventsFile, 'utf8');
      let maxSeq = 0;
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (Number.isInteger(obj?.seq) && obj.seq > maxSeq) maxSeq = obj.seq;
        } catch {
          /* skip malformed historical line */
        }
      }
      return maxSeq;
    } catch {
      return 0;
    }
  }

  seq = loadInitialSeq();

  function appendEvent(input = {}) {
    fs.mkdirSync(dir, { recursive: true });
    seq += 1;
    const entry = {
      seq,
      atMs: Number.isFinite(Number(input.atMs)) ? Number(input.atMs) : now(),
      kind: String(input.kind || 'play_episode').trim().slice(0, 64),
      summary: String(input.summary || '').trim().slice(0, 200),
      state: String(input.state || '').trim().slice(0, 40),
    };
    fs.appendFileSync(eventsFile, JSON.stringify(entry) + '\n', 'utf8');
    return entry;
  }

  function querySince({ cursorSeq = 0, targetKey = '', ownerQQ = '' } = {}) {
    const floor = Math.max(0, Math.floor(Number(cursorSeq) || 0));
    if (!isOwnerPrivateRoomKey(targetKey, ownerQQ)) {
      return {
        ok: true,
        events: [],
        cursor: floor,
        blockedReason: 'owner_private_only',
      };
    }
    if (!fs.existsSync(eventsFile)) {
      return { ok: true, events: [], cursor: floor };
    }
    const events = [];
    let latest = floor;
    const raw = fs.readFileSync(eventsFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (Number.isInteger(obj?.seq) && obj.seq > floor) {
          events.push(obj);
          if (obj.seq > latest) latest = obj.seq;
        }
      } catch {
        /* skip malformed line */
      }
    }
    return { ok: true, events, cursor: latest };
  }

  return {
    appendEvent,
    querySince,
    eventsFile,
  };
}
