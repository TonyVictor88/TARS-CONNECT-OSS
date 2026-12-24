// 电脑/手机自动操控与陪看共用的帧变化检测 + 流式操作记忆滑窗（零依赖、无 I/O）
import crypto from 'node:crypto';
import { isRawPerceptionDump } from './memory-write-gate.mjs';

function hashBuf(buf) {
  if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) return '';
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

/**
 * 比对操作前/后两帧画面：
 * - 完全同哈希 ⇒ 界面无变化（提示仍在加载或操作未生效，避免盲目连点/白传重复图）
 */
export function compareScreenFrames(beforeBuf, afterBuf) {
  const bh = hashBuf(beforeBuf);
  const ah = hashBuf(afterBuf);
  if (!ah) {
    return { changed: false, reason: 'empty_after_frame', beforeHash: bh, afterHash: ah, deltaBytes: 0, deltaRatio: 0 };
  }
  if (!bh) {
    return { changed: true, reason: 'initial_frame', beforeHash: bh, afterHash: ah, deltaBytes: afterBuf.length, deltaRatio: 1 };
  }
  if (bh === ah) {
    return {
      changed: false,
      reason: 'unchanged',
      hint: '界面无变化，可能仍在加载或上一步操作未生效',
      beforeHash: bh,
      afterHash: ah,
      deltaBytes: 0,
      deltaRatio: 0,
    };
  }
  const deltaBytes = Math.abs(afterBuf.length - beforeBuf.length);
  const base = Math.max(1, Math.min(afterBuf.length, beforeBuf.length));
  return {
    changed: true,
    reason: 'changed',
    beforeHash: bh,
    afterHash: ah,
    deltaBytes,
    deltaRatio: Math.round((deltaBytes / base) * 1000) / 1000,
  };
}

/**
 * 自动操控流式帧记忆滑窗：
 * - 重复静止帧不入视觉窗，仅记一次「无变化」提醒；
 * - 超过 maxFrames 时驱逐最旧原始帧图像，浓缩进 rolling summaryText。
 */
export function createActionFrameTracker({ maxFrames = 12, stuckThreshold = 2 } = {}) {
  const cap = Math.max(1, Math.min(36, Math.floor(Number(maxFrames) || 12)));
  const stuckLimit = Math.max(2, Math.min(8, Math.floor(Number(stuckThreshold) || 2)));
  const active = [];
  const evictedNotes = [];
  let lastBuf = null;
  let deduped = 0;
  let consecutiveUnchanged = 0;

  function push({ step = 0, action = '', buf = null, note = '' } = {}) {
    const cmp = compareScreenFrames(lastBuf, buf);
    if (!cmp.changed && cmp.reason === 'unchanged') {
      deduped += 1;
      consecutiveUnchanged += 1;
      const stuck = consecutiveUnchanged >= stuckLimit;
      const reflectionHint = stuck
        ? `连续 ${consecutiveUnchanged} 步界面无变化：停下来确认你正在做什么，先换策略（focus_window / scroll / 查技能本 / 换入口）或向主人确认，不要盲目连点。`
        : '';
      return { kept: false, deduped: true, consecutiveUnchanged, stuck, reflectionHint, ...cmp };
    }
    consecutiveUnchanged = 0;
    if (buf && Buffer.isBuffer(buf) && buf.length > 0) lastBuf = buf;
    const cleanNote = String(note || action || '').trim();
    const safeNote = isRawPerceptionDump(cleanNote).isRaw ? '[已过滤原始感知流]' : cleanNote.slice(0, 80);
    active.push({ step, action, note: safeNote, hash: cmp.afterHash, bytes: buf ? buf.length : 0 });

    if (active.length > cap) {
      const old = active.shift();
      evictedNotes.push(`#${old.step} ${old.note || old.action}`);
      if (evictedNotes.length > 40) evictedNotes.splice(0, evictedNotes.length - 40);
    }
    return { kept: true, deduped: false, consecutiveUnchanged: 0, stuck: false, reflectionHint: '', ...cmp };
  }

  function snapshot() {
    const summaryText = evictedNotes.length
      ? `前段操作流式摘要（已释放 ${evictedNotes.length} 帧）：${evictedNotes.slice(-10).join(' → ')}`
      : '';
    return {
      activeCount: active.length,
      evictedCount: evictedNotes.length,
      dedupedCount: deduped,
      consecutiveUnchanged,
      stuck: consecutiveUnchanged >= stuckLimit,
      activeFrames: [...active],
      summaryText,
    };
  }

  return { push, snapshot };
}

export { isRawPerceptionDump };
