// 统一记忆写门禁与版本化快照（无网络依赖、纯逻辑核 + 显式 I/O 边界）
// 设计来源：
// - Google Agent Memory 架构（BV1NxCXzEE7q）：原始感知流不直接进入长期记忆，快写慢提分离
// - Text2Mem（BV1p2DyB4Ee3）：写操作契约校验 + 双层卫生门禁（防自污染与坏习惯强化）
// - Letta（BV1p2DyB4Ee3）：写入前轻快照留底，支持列表查询与安全回滚

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_URI_RE = /data:(?:image|audio|video)\/[a-z0-9.+-]+;base64,/i;
const LONG_BASE64_RE = /[A-Za-z0-9+/]{160,}={0,2}/;
const RAW_BBOX_OR_FRAME_RE = /"(?:bbox|bounding_box|pixel_data|frame_base64|raw_ocr|image_base64|embedding)"\s*:/i;
const PURE_TIMESTAMP_NOISE_RE = /^[\s\d:/T.,\-Z+]+$/;

// 防止「复盘认错体 / 压缩电报体」写进 lesson 或 self-memory 自我强化
const TELEGRAPH_LESSON_RE = /^\s*[\u4e00-\u9fa5]{1,2}\s*[：:]|[\p{L}\p{N}]{1,10}\s*=\s*[\p{L}\p{N}]{1,10}|复盘认毛病|鱼八股/u;

/**
 * 判定文本是否属于「原始感知流转储」（base64 图片、原始 OCR/帧 JSON、纯时间戳噪声等）。
 * 这类内容只该留在短期观察窗口，绝不该直接落进长期记忆。
 */
export function isRawPerceptionDump(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { isRaw: false, reason: '' };

  if (DATA_URI_RE.test(raw)) {
    return { isRaw: true, reason: 'raw_data_uri' };
  }
  if (LONG_BASE64_RE.test(raw)) {
    return { isRaw: true, reason: 'raw_base64_blob' };
  }
  if (RAW_BBOX_OR_FRAME_RE.test(raw)) {
    return { isRaw: true, reason: 'raw_perception_json' };
  }
  if (PURE_TIMESTAMP_NOISE_RE.test(raw) && raw.length >= 6) {
    return { isRaw: true, reason: 'timestamp_only_noise' };
  }
  // 大段原始 JSON 工具返回值直接塞进记忆（非简短摘要）
  if (raw.length > 260 && (raw.startsWith('{') || raw.startsWith('['))) {
    try {
      JSON.parse(raw);
      return { isRaw: true, reason: 'raw_json_dump' };
    } catch {}
  }

  return { isRaw: false, reason: '' };
}

/**
 * Text2Mem 风格双层写校验：
 *  - 第 1 层（契约层）：非空、长度上限、agreement/lesson 要求有效来源/依据
 *  - 第 2 层（卫生层）：拦截原始感知流、完全重复写入、以及会自我强化坏文风的教训
 */
export function validateMemoryWrite({
  kind = 'experience',
  text = '',
  source = '',
  evidence = '',
  existingTexts = [],
  maxChars = 500,
} = {}) {
  const content = String(text ?? '').trim();
  if (!content) {
    return { ok: false, layer: 'contract', error: 'empty_text', reason: '记忆内容不能为空' };
  }
  if ([...content].length > maxChars) {
    return { ok: false, layer: 'contract', error: 'text_too_long', reason: `记忆内容超过 ${maxChars} 字上限` };
  }
  if ((kind === 'agreement' || kind === 'lesson') && !String(source || evidence || '').trim()) {
    return { ok: false, layer: 'contract', error: 'missing_evidence', reason: `${kind} 必须带来源或依据` };
  }

  const perc = isRawPerceptionDump(content);
  if (perc.isRaw) {
    return { ok: false, layer: 'hygiene', error: perc.reason, reason: `拒绝写入原始感知流（${perc.reason}）` };
  }

  if (kind === 'lesson' && TELEGRAPH_LESSON_RE.test(content)) {
    return {
      ok: false,
      layer: 'hygiene',
      error: 'telegraph_lesson_blocked',
      reason: '拒绝写入压缩电报/复盘认错体 lesson，防止自我强化坏习惯',
    };
  }

  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const targetNorm = norm(content);
  if (Array.isArray(existingTexts) && existingTexts.some((t) => norm(t) === targetNorm)) {
    return { ok: false, layer: 'hygiene', error: 'duplicate_entry', reason: '已存在相同记忆条目，跳过重复写入' };
  }

  return { ok: true, layer: 'ok', normalizedText: content };
}

const SAFE_SNAP_NAME_RE = /^[A-Za-z0-9._-]{1,80}\.json$/;

// copyFile can preserve the source mtime on Windows. The embedded UTC stamp
// records the backup order independently of the source document.
function snapshotIdentity(name) {
  const m = /^([A-Za-z0-9_-]+)-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3}Z)-[0-9a-f]{4}\.json$/.exec(name);
  return m && { label: m[1], stamp: Date.parse(m[2] + ':' + m[3] + ':' + m[4] + '.' + m[5]) };
}

/**
 * Letta 风格版本化快照管理器：写入前留底、限额淘汰旧快照、支持安全回滚。
 */
export function createSnapshotManager(backupDir, { maxKeep = 20 } = {}) {
  const dir = path.resolve(String(backupDir));
  const keep = Math.max(1, Math.min(200, Math.floor(Number(maxKeep) || 20)));

  function snapshotFile(targetPath, label = 'doc') {
    if (!fs.existsSync(targetPath)) return { ok: false, skipped: true, reason: 'source_missing' };
    fs.mkdirSync(dir, { recursive: true });
    const safeLabel = String(label || 'doc').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'doc';
    const prior = listSnapshots(safeLabel);
    const previous = prior.length ? snapshotIdentity(prior[0].name)?.stamp : 0;
    const stamp = new Date(Math.max(Date.now(), (previous || 0) + 1)).toISOString().replace(/[:.]/g, '-');
    const rand = crypto.randomBytes(2).toString('hex');
    const name = `${safeLabel}-${stamp}-${rand}.json`;
    const dst = path.join(dir, name);
    fs.copyFileSync(targetPath, dst, fs.constants.COPYFILE_EXCL);
    for (const stale of prior.slice(keep - 1)) {
      try { fs.unlinkSync(path.join(dir, stale.name)); } catch { /* keep extra history */ }
    }
    return { ok: true, name, path: dst };
  }

  function listSnapshots(label = '') {
    if (!fs.existsSync(dir)) return [];
    const wanted = String(label || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
    return fs.readdirSync(dir)
      .filter(f => SAFE_SNAP_NAME_RE.test(f) && (!label || snapshotIdentity(f)?.label === wanted))
      .map(name => {
        const st = fs.statSync(path.join(dir, name));
        return { name, size: st.size, mtime: st.mtime.toISOString(), stamp: snapshotIdentity(name)?.stamp ?? st.mtimeMs };
      })
      .sort((a, b) => b.stamp - a.stamp || b.name.localeCompare(a.name))
      .map(({ name, size, mtime }) => ({ name, size, mtime }));
  }

  function restoreSnapshot(targetPath, snapshotName) {
    const name = String(snapshotName ?? '').trim();
    if (!SAFE_SNAP_NAME_RE.test(name)) {
      return { ok: false, error: 'invalid_snapshot_name' };
    }
    const src = path.join(dir, name);
    if (!fs.existsSync(src)) {
      return { ok: false, error: 'snapshot_not_found' };
    }
    const raw = fs.readFileSync(src, 'utf8');
    JSON.parse(raw); // 校验合法 JSON 再覆盖
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, raw, 'utf8');
    fs.renameSync(tmp, targetPath);
    return { ok: true, restored: name, targetPath };
  }

  return { snapshotFile, listSnapshots, restoreSnapshot, backupDir: dir };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 遗忘曲线 + 访问强化评分：
 * - pinned 条目永远返回 Infinity（永不遗忘）
 * - 其余条目 = importance × (1 + 0.15 × ln(1 + hitCount)) × 2^(-ageDays / halfLifeDays)
 */
export function computeMemoryScore(entry = {}, { now = Date.now(), halfLifeDays = 14 } = {}) {
  if (entry.pinned === true) return Number.POSITIVE_INFINITY;
  const importance = Math.min(1, Math.max(0.05, Number.isFinite(Number(entry.importance)) ? Number(entry.importance) : 0.5));
  const hitCount = Math.max(0, Number.isFinite(Number(entry.hitCount)) ? Number(entry.hitCount) : 0);
  const tsRaw = entry.lastAccessAt ?? entry.updatedAt ?? entry.createdAt;
  const ts = typeof tsRaw === 'number' ? tsRaw : (tsRaw ? Date.parse(String(tsRaw)) : now);
  const ageDays = Math.max(0, (now - (Number.isFinite(ts) ? ts : now)) / DAY_MS);
  const hl = Math.max(1, Number(halfLifeDays) || 14);
  const boost = 1 + 0.15 * Math.log(1 + hitCount);
  const decay = Math.pow(2, -ageDays / hl);
  return Math.round(importance * boost * decay * 10000) / 10000;
}

/**
 * 流式记忆总结与遗忘（纯函数）：
 * - pinned 永久保留；
 * - 超过 forgetThreshold 且在 maxActive 额度内的条目保留（retained）；
 * - 低重要性且久未命中（> hardExpireDays 且 hitCount=0）的陈旧琐事直接遗忘（dropped）；
 * - 其余退温或溢出条目压成一条流式摘要（summaryEntry），保留大意同时释放上下文水位。
 */
export function applyMemoryDecayAndSummarize(entries = [], {
  now = Date.now(),
  halfLifeDays = 14,
  forgetThreshold = 0.15,
  hardExpireDays = 45,
  maxActive = 80,
  maxSummaryChars = 480,
  maxChanges = Infinity,
  canArchive = () => true,
} = {}) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && typeof e === 'object') : [];
  const scored = list.map((e) => {
    const tsRaw = e.lastAccessAt ?? e.updatedAt ?? e.createdAt;
    const ts = typeof tsRaw === 'number' ? tsRaw : (tsRaw ? Date.parse(String(tsRaw)) : now);
    const ageDays = Math.max(0, (now - (Number.isFinite(ts) ? ts : now)) / DAY_MS);
    return {
      entry: e,
      score: computeMemoryScore(e, { now, halfLifeDays }),
      ageDays,
    };
  });

  const pinned = scored.filter((x) => x.entry.pinned === true).map((x) => x.entry);
  const nonPinned = scored.filter((x) => x.entry.pinned !== true).sort((a, b) => b.score - a.score);

  const retained = [...pinned];
  const toArchive = [];
  const dropped = [];
  const roomForNonPinned = Math.max(0, maxActive - pinned.length);

  for (let i = 0; i < nonPinned.length; i += 1) {
    const item = nonPinned[i];
    if (toArchive.length + dropped.length >= maxChanges) {
      retained.push(item.entry);
      continue;
    }
    const importance = Number.isFinite(Number(item.entry.importance)) ? Number(item.entry.importance) : 0.5;
    const hits = Math.max(0, Number(item.entry.hitCount) || 0);
    if (item.score < forgetThreshold) {
      if (importance < 0.3 && hits === 0 && item.ageDays >= hardExpireDays) {
        dropped.push(item.entry);
      } else {
        (canArchive(item.entry) ? toArchive : retained).push(item.entry);
      }
      continue;
    }
    if (i < roomForNonPinned) {
      retained.push(item.entry);
    } else {
      (canArchive(item.entry) ? toArchive : retained).push(item.entry);
    }
  }

  let summaryEntry = null;
  if (toArchive.length > 0) {
    const snippets = [];
    let used = 0;
    for (const item of toArchive) {
      const s = String(item.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!s) continue;
      if (used + s.length + 3 > maxSummaryChars) break;
      snippets.push(s);
      used += s.length + 3;
    }
    if (snippets.length > 0) {
      summaryEntry = {
        id: `mem-summary-${new Date(now).toISOString().slice(0, 10)}`,
        category: 'summary',
        pinned: false,
        importance: 0.45,
        hitCount: 0,
        text: `历史归档（${toArchive.length}条）：${snippets.join(' / ')}`,
        updatedAt: new Date(now).toISOString(),
        tags: ['rolling-summary'],
      };
    }
  }

  return {
    retained,
    archived: toArchive,
    dropped,
    summaryEntry,
    stats: {
      total: list.length,
      retained: retained.length,
      archived: toArchive.length,
      dropped: dropped.length,
      hasSummary: Boolean(summaryEntry),
    },
  };
}
