/**
 * P1-A · 三触发 / 两档 / 防损坏环状自动存档引擎（checkpoint.mjs）
 *
 * 设计铁律（任务书 §B）：
 *   ① 三类触发：事件点（pre-handoff / pre-restore / pre-evolve，强制写、不走脏跳过）、
 *      空闲周期点（默认 6 小时，24 小时保底；仅在「无活跃回合」且「状态脏哈希变了」时落盘）、
 *      优雅停机前（gracefulShutdownCheckpoint()）。
 *   ② 脱敏：绝不落 consoleToken / apiKey / password / secret / agentToken / accessToken 明文。
 *   ③ 防损坏：先写 .tmp，逐文件 sha256 + bytes 写 manifest；写完全部读回校验 SHA256，
 *      全部通过才原子 rename 成正式存档点；任何一步失败 ⇒ 删除损坏的 .tmp，历史点一个字节不动。
 *   ④ 环状保留：周期点 14 / pre-handoff 5 / full 3（超出按时间从旧到新淘汰）。
 *   ⑤ 跨端镜像钩子：落盘成功后异步非阻塞尝试推给对端；对端离线只记日志，绝不拖慢本地存档。
 *
 * 本模块不 import 桥内任何东西：文件集合、日志、时钟、镜像通道全部由 deps 注入，
 * 因此可以脱离 bridge.js 在临时沙盒里单独跑单测。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/** 与 bridge.js 存档脱敏同一套键名（改这里要两边一起看；`token` 为 P1-A 追加）。 */
export const SECRET_KEY_RE = /^(?:consoleToken|accessToken|apiKey|agentToken|refreshToken|authToken|wsToken|token|password|secret|accessKey|secretKey)$/i;

/** 深度脱敏：保留键名与结构，值一律换成 [REDACTED]。 */
export function redactSecretsDeep(node) {
  if (Array.isArray(node)) return node.map(redactSecretsDeep);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (SECRET_KEY_RE.test(k) && (typeof v === 'string' || typeof v === 'number')) {
      out[k] = '[REDACTED]';
      continue;
    }
    out[k] = redactSecretsDeep(v);
  }
  return out;
}

/**
 * 整值脱敏：agent-tokens.json 这种「键是会话 key、值是裸令牌」的文件，
 * 按键名匹配挡不住，只能把**所有叶子值**都换成 [REDACTED]（保留键与结构）。
 */
export function redactAllValuesDeep(node) {
  if (Array.isArray(node)) return node.map(redactAllValuesDeep);
  if (!node || typeof node !== 'object') {
    return (typeof node === 'string' || typeof node === 'number') ? '[REDACTED]' : node;
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = redactAllValuesDeep(v);
  return out;
}

/**
 * 对「JSON 文本」做脱敏。解析失败返回 null：调用方必须**跳过**这份文件，
 * 宁可少存一份，也不把一份可能含明文凭据的坏 JSON 原样落盘。
 * @param {string} text
 * @param {{ allValues?: boolean }} [options] allValues=true 用于 agent-tokens 这类裸令牌文件
 */
export function redactJsonText(text, options = {}) {
  const raw = String(text ?? '');
  try {
    const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    const redacted = options.allValues === true ? redactAllValuesDeep(parsed) : redactSecretsDeep(parsed);
    return `${JSON.stringify(redacted, null, 2)}\n`;
  } catch {
    return null;
  }
}

/** 简单文本兜底脱敏（非 JSON 文件里出现 `"consoleToken": "xxx"` 时也挡一道）。 */
const TEXT_SECRET_RE = /("(?:consoleToken|accessToken|apiKey|agentToken|refreshToken|authToken|wsToken|password|secret)"\s*:\s*)("(?:[^"\\]|\\.)*"|\d+)/gi;
export function redactSecretsText(text) {
  return String(text ?? '').replace(TEXT_SECRET_RE, '$1"[REDACTED]"');
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 总摘要：按 name 排序后对 `name:sha256\n` 逐行取 SHA256（跨端可复算）。 */
export function computeTotalDigest(files) {
  const lines = (Array.isArray(files) ? files : [])
    .map((f) => `${f.name}:${f.sha256}`)
    .sort()
    .join('\n');
  return sha256Hex(Buffer.from(`${lines}\n`, 'utf8'));
}

export const CHECKPOINT_RETENTION = Object.freeze({ cycle: 14, preHandoff: 5, full: 3 });
export const DEFAULT_IDLE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_IDLE_FALLBACK_MS = 24 * 60 * 60 * 1000;
export const EVENT_REASONS = Object.freeze(['pre-handoff', 'pre-restore', 'pre-evolve']);

const REASON_PREFIX = Object.freeze({
  'pre-handoff': 'pre-handoff',
  'pre-restore': 'pre-restore',
  'pre-evolve': 'pre-evolve',
  idle: 'cycle',
  graceful: 'cycle',
  manual: 'cycle',
  full: 'full'
});

/** 只用于脏哈希比较的易变文件：它们天天变，不能当「状态有实质变化」的证据。 */
const DIRTY_IGNORE_RE = /(?:^|\/)(?:lease|last-alive|mood-shadow|gate-shadow|voice-status|plan-schedule|token-usage|tool-calls|qq-activity)\.(?:json|jsonl|log)$/i;

/** 存档点 id 分桶（保留策略用）。 */
export function classifyCheckpointId(id) {
  const name = String(id ?? '');
  if (name.startsWith('pre-handoff-')) return 'preHandoff';
  if (name.startsWith('full-')) return 'full';
  return 'cycle';
}

/** 文件名安全化：只接受 posix 相对路径，禁止绝对路径 / 上跳 / 盘符。 */
export function normalizeCheckpointName(name) {
  const raw = String(name ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!raw || raw.length > 240) return null;
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null;
  const parts = raw.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  if (parts.some((p) => /[\u0000-\u001f]/.test(p))) return null;
  return parts.join('/');
}

function stampForId(date) {
  const d = date instanceof Date ? date : new Date(date);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function isoOf(date) {
  try { return date.toISOString(); } catch { return new Date().toISOString(); }
}

export class CheckpointCorruptError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'CheckpointCorruptError';
    this.code = 'CHECKPOINT_CORRUPT';
    this.detail = detail;
  }
}

/**
 * 创建存档引擎。
 *
 * deps:
 *   checkpointsDir  存档点根目录（正式目录 + .tmp 都在它下面）
 *   collectSources  async () => [{ name, bytes }]。name 是相对路径，bytes 是原始内容。
 *                   引擎负责脱敏、算 hash、写盘与校验。
 *   now             可选，返回 Date
 *   log             可选，日志函数 (msg) => void
 *   mirror          可选，async (manifest) => any。落盘成功后异步调用，不阻塞、不抛。
 *   hasActiveTurn   可选，() => boolean。空闲周期点用它跳过「正在干活」的时刻。
 *   retention       可选，覆盖 { cycle, preHandoff, full }
 *   maxFileBytes    可选，单文件上限（默认 16MB）
 *   maxTotalBytes   可选，整包上限（默认 128MB）
 */
export function createCheckpointEngine(deps = {}) {
  const checkpointsDir = path.resolve(String(deps.checkpointsDir ?? path.join(process.cwd(), 'checkpoints')));
  const collectSources = typeof deps.collectSources === 'function' ? deps.collectSources : async () => [];
  const nowFn = typeof deps.now === 'function' ? deps.now : () => new Date();
  const logFn = typeof deps.log === 'function' ? deps.log : () => {};
  const hasActiveTurn = typeof deps.hasActiveTurn === 'function' ? deps.hasActiveTurn : () => false;
  const retention = { ...CHECKPOINT_RETENTION, ...(deps.retention && typeof deps.retention === 'object' ? deps.retention : {}) };
  const maxFileBytes = Math.max(1024, Number(deps.maxFileBytes) || 16 * 1024 * 1024);
  const maxTotalBytes = Math.max(maxFileBytes, Number(deps.maxTotalBytes) || 128 * 1024 * 1024);
  let lastDirtyHash = '';
  let running = Promise.resolve();
  let idleTimer = null;
  let idleFallbackTimer = null;

  const tmpRoot = path.join(checkpointsDir, '.tmp');

  function log(msg) {
    try { logFn(String(msg)); } catch { /* 日志失败绝不能影响存档 */ }
  }

  /** 串行化所有写存档的动作（定时器 + 手工 + 交接可能同时到）。 */
  function serialize(task) {
    const next = running.then(task, task);
    running = next.catch(() => {});
    return next;
  }

  async function readSources() {
    const raw = await collectSources();
    if (!Array.isArray(raw)) return [];
    const out = [];
    let total = 0;
    for (const item of raw) {
      const name = normalizeCheckpointName(item?.name);
      if (!name) { log(`[checkpoint] 跳过非法路径：${String(item?.name ?? '')}`); continue; }
      const bytes = Buffer.isBuffer(item?.bytes) ? item.bytes : Buffer.from(item?.bytes ?? '', 'utf8');
      if (bytes.length > maxFileBytes) { log(`[checkpoint] 跳过超大文件：${name}（${bytes.length} 字节）`); continue; }
      total += bytes.length;
      if (total > maxTotalBytes) { log(`[checkpoint] 整包超过上限，停止收集：${name}`); break; }
      out.push({ name, bytes, redacted: item?.redacted === true });
    }
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return out;
  }

  /** 状态脏哈希：忽略易变文件，只对「实质状态」取摘要。 */
  async function computeStateDirtyHash() {
    const sources = await readSources();
    const h = crypto.createHash('sha256');
    for (const s of sources) {
      if (DIRTY_IGNORE_RE.test(s.name)) continue;
      h.update(`${s.name}:${sha256Hex(s.bytes)}\n`, 'utf8');
    }
    return h.digest('hex');
  }

  function nextId(reason, tier, date) {
    const prefix = tier === 'full' ? 'full'
      : (REASON_PREFIX[String(reason)] ?? 'cycle');
    return `${prefix}-${stampForId(date)}`;
  }

  async function uniqueId(base) {
    for (let i = 0; i < 50; i += 1) {
      const candidate = i === 0 ? base : `${base}-${i}`;
      try {
        await fs.access(path.join(checkpointsDir, candidate));
      } catch {
        return candidate;
      }
    }
    return `${base}-${crypto.randomBytes(3).toString('hex')}`;
  }

  /** 删除一个目录，失败只记日志（清理不能反过来把正式存档搞坏）。 */
  async function removeDirSafe(dir) {
    try { await fs.rm(dir, { recursive: true, force: true }); }
    catch (error) { log(`[checkpoint] 清理失败 ${dir}：${error?.message ?? error}`); }
  }

  async function verifyWritten(filePath, expectedSha, expectedBytes) {
    const got = await fs.readFile(filePath);
    if (got.length !== expectedBytes) {
      throw new CheckpointCorruptError(`读回校验失败：${path.basename(filePath)} 字节数不一致（期望 ${expectedBytes}，实际 ${got.length}）`, { file: filePath });
    }
    const sha = sha256Hex(got);
    if (sha !== expectedSha) {
      throw new CheckpointCorruptError(`读回校验失败：${path.basename(filePath)} SHA256 不一致`, { file: filePath, expectedSha, gotSha: sha });
    }
  }

  async function listCheckpoints() {
    let names = [];
    try { names = await fs.readdir(checkpointsDir); } catch { return []; }
    const out = [];
    for (const name of names) {
      if (!name || name.startsWith('.')) continue;
      const dir = path.join(checkpointsDir, name);
      let st;
      try { st = await fs.stat(dir); } catch { continue; }
      if (!st.isDirectory()) continue;
      try {
        const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
        if (!manifest || !Array.isArray(manifest.files)) continue;
        out.push({
          id: name,
          reason: manifest.reason ?? null,
          tier: manifest.tier ?? 'cycle',
          createdAt: manifest.createdAt ?? null,
          files: manifest.files.length,
          bytes: Number(manifest.bytes) || manifest.files.reduce((s, f) => s + (Number(f.bytes) || 0), 0),
          totalSha256: manifest.totalSha256 ?? null
        });
      } catch { /* 没 manifest 的目录不是存档点 */ }
    }
    out.sort((a, b) => String(b.createdAt ?? b.id).localeCompare(String(a.createdAt ?? a.id)));
    return out;
  }

  /** 环形保留：超出的按 createdAt 从旧到新删。 */
  async function prune() {
    const all = await listCheckpoints();
    const buckets = { cycle: [], preHandoff: [], full: [] };
    for (const item of all) buckets[classifyCheckpointId(item.id)].push(item);
    const removed = [];
    for (const [bucket, limit] of Object.entries(retention)) {
      const list = buckets[bucket] ?? [];
      const over = list.slice(Math.max(0, Number(limit) || 0));
      for (const item of over) {
        await removeDirSafe(path.join(checkpointsDir, item.id));
        removed.push(item.id);
      }
    }
    // 顺带清掉超过 1 小时的半成品 .tmp（进程被杀留下的）
    let tmpNames = [];
    try { tmpNames = await fs.readdir(tmpRoot); } catch { tmpNames = []; }
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const name of tmpNames) {
      const dir = path.join(tmpRoot, name);
      try {
        const st = await fs.stat(dir);
        if (st.mtimeMs < cutoff) await removeDirSafe(dir);
      } catch { /* ignore */ }
    }
    if (removed.length) log(`[checkpoint] 保留策略淘汰 ${removed.length} 个旧点：${removed.join(', ')}`);
    return removed;
  }

  /**
   * 运行一次存档。
   * 事件点（pre-handoff / pre-restore / pre-evolve）天然 force=true；完整点 tier:'full'。
   * 空闲周期点必须 force=false 且满足「无活跃回合 + 脏哈希变化」。
   */
  function runCheckpoint(options = {}) {
    const reason = String(options.reason ?? 'idle');
    const isEvent = EVENT_REASONS.includes(reason);
    const force = options.force === true || isEvent;
    const tier = options.tier === 'full' || options.tier === 'persona' ? options.tier
      : (reason === 'full' ? 'full' : 'cycle');
    return serialize(async () => {
      const date = nowFn();
      if (!force) {
        if (hasActiveTurn()) {
          log('[checkpoint] 有活跃回合，跳过本轮周期点');
          return { ok: true, skipped: 'busy', reason, tier };
        }
        const dirty = await computeStateDirtyHash();
        if (dirty && dirty === lastDirtyHash) {
          return { ok: true, skipped: 'clean', reason, tier, dirtyHash: dirty };
        }
      }

      let sources;
      try { sources = await readSources(); }
      catch (error) {
        return { ok: false, stage: 'collect', error: String(error?.message ?? error) };
      }
      if (sources.length === 0) return { ok: true, skipped: 'empty', reason, tier };

      const id = await uniqueId(nextId(reason, tier, date));
      const staging = path.join(tmpRoot, `${id}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
      const finalDir = path.join(checkpointsDir, id);
      const files = [];
      let bytesTotal = 0;
      try {
        await fs.mkdir(staging, { recursive: true });
        for (const src of sources) {
          let bytes = src.bytes;
          let redacted = src.redacted === true;
          if (/\.json$/i.test(src.name)) {
            const allValues = /(^|\/)agent-tokens\.json$/i.test(src.name);
            const redactedText = redactJsonText(bytes.toString('utf8'), { allValues });
            if (redactedText !== null) {
              bytes = Buffer.from(redactedText, 'utf8');
              redacted = true;
            } else if (redacted || allValues) {
              // 明确标记为凭据文件且解析失败：跳过，绝不落原文。
              log(`[checkpoint] 跳过无法脱敏的凭据 JSON：${src.name}`);
              continue;
            } else {
              bytes = Buffer.from(redactSecretsText(bytes.toString('utf8')), 'utf8');
            }
          } else if (redacted) {
            bytes = Buffer.from(redactSecretsText(bytes.toString('utf8')), 'utf8');
          }
          const dest = path.join(staging, src.name);
          await fs.mkdir(path.dirname(dest), { recursive: true });
          await fs.writeFile(dest, bytes, { mode: 0o600 });
          const sha = sha256Hex(bytes);
          files.push({ name: src.name, bytes: bytes.length, sha256: sha, redacted });
          bytesTotal += bytes.length;
        }
        const manifest = {
          version: 1,
          id,
          reason,
          tier,
          createdAt: isoOf(date),
          files,
          bytes: bytesTotal,
          totalSha256: computeTotalDigest(files),
          note: 'P1-A 自动存档点：逐文件 SHA256 + 总摘要；凭据一律 [REDACTED]'
        };
        const manifestPath = path.join(staging, 'manifest.json');
        const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        await fs.writeFile(manifestPath, manifestBytes, { mode: 0o600 });

        // 逐文件读回校验（含 manifest 本身）：任何一份不一致 ⇒ 整包作废。
        for (const f of files) await verifyWritten(path.join(staging, f.name), f.sha256, f.bytes);
        await verifyWritten(manifestPath, sha256Hex(manifestBytes), manifestBytes.length);

        // 全部通过才原子改名；目标已存在则放弃（绝不覆盖历史点）。
        try { await fs.access(finalDir); throw new Error('目标存档点已存在'); } catch (e) { if (e?.message === '目标存档点已存在') throw e; }
        await fs.mkdir(checkpointsDir, { recursive: true });
        await fs.rename(staging, finalDir);
        await fs.chmod(finalDir, 0o700).catch(() => {});
      } catch (error) {
        // 关键：校验失败 ⇒ 删掉 .tmp，历史点一个不动。
        await removeDirSafe(staging);
        log(`[checkpoint] 存档失败（已清理半成品）：${error?.message ?? error}`);
        return {
          ok: false,
          stage: 'write',
          corrupt: error instanceof CheckpointCorruptError,
          error: String(error?.message ?? error),
          reason,
          tier
        };
      }

      const dirtyHash = await computeStateDirtyHash().catch(() => '');
      if (dirtyHash) lastDirtyHash = dirtyHash;

      // 镜像钩子：异步、非阻塞、失败只记日志。
      if (typeof deps.mirror === 'function') {
        Promise.resolve()
          .then(() => deps.mirror({
            id,
            reason,
            tier,
            createdAt: isoOf(date),
            dir: finalDir,
            bytes: bytesTotal,
            files,
            totalSha256: computeTotalDigest(files)
          }))
          .catch((error) => log(`[checkpoint] 镜像推送失败（忽略）：${error?.message ?? error}`));
      }

      void prune().catch((error) => log(`[checkpoint] 保留策略执行失败：${error?.message ?? error}`));

      return {
        ok: true,
        id,
        reason,
        tier,
        createdAt: isoOf(date),
        files: files.length,
        bytes: bytesTotal,
        totalSha256: computeTotalDigest(files),
        path: finalDir,
        mirror: typeof deps.mirror === 'function' ? 'queued' : 'none'
      };
    });
  }

  /** 空闲周期点：默认 6 小时一次，24 小时兜底（保底落一次，避免永远没机会）。 */
  function idleTick() {
    return runCheckpoint({ reason: 'idle', tier: 'cycle', force: false });
  }

  /** 优雅停机前：强制写一次周期点。 */
  function gracefulShutdownCheckpoint() {
    return runCheckpoint({ reason: 'graceful', tier: 'cycle', force: true });
  }

  function startIdleLoop(options = {}) {
    stopIdleLoop();
    const intervalMs = Math.max(60 * 1000, Number(options.intervalMs) || DEFAULT_IDLE_INTERVAL_MS);
    const fallbackMs = Math.max(intervalMs, Number(options.fallbackMs) || DEFAULT_IDLE_FALLBACK_MS);
    idleTimer = setInterval(() => { void idleTick().catch(() => {}); }, intervalMs);
    idleTimer?.unref?.();
    idleFallbackTimer = setInterval(() => {
      void runCheckpoint({ reason: 'idle-fallback', tier: 'cycle', force: false }).catch(() => {});
    }, fallbackMs);
    idleFallbackTimer?.unref?.();
    log(`[checkpoint] 空闲自动存档已启用：${Math.round(intervalMs / 3600000)}h（保底 ${Math.round(fallbackMs / 3600000)}h）`);
    return { intervalMs, fallbackMs };
  }

  function stopIdleLoop() {
    if (idleTimer) { try { clearInterval(idleTimer); } catch {} idleTimer = null; }
    if (idleFallbackTimer) { try { clearInterval(idleFallbackTimer); } catch {} idleFallbackTimer = null; }
  }

  /** 统计：给 /api/handoff/status 用，不含任何正文。 */
  async function summary() {
    const all = await listCheckpoints();
    const latest = all[0] ?? null;
    return {
      dir: checkpointsDir,
      count: all.length,
      latest: latest ? { id: latest.id, reason: latest.reason, tier: latest.tier, createdAt: latest.createdAt, files: latest.files, bytes: latest.bytes } : null,
      retention
    };
  }

  /**
   * 接收对端推来的脱敏镜像（跨端异机镜像钩子的落点）。
   * 与本地存档同一套铁律：逐文件 SHA256/字节校验 → 写 .tmp → 原子 rename；
   * 校验失败删 .tmp，绝不覆盖本地历史点。
   */
  async function importMirroredCheckpoint(payload = {}) {
    const manifest = payload?.manifest;
    const files = Array.isArray(payload?.files) ? payload.files : [];
    if (!manifest || !Array.isArray(manifest.files) || !files.length) {
      return { ok: false, error: '镜像载荷结构非法' };
    }
    const filesById = new Map(files.map((f) => [String(f?.name ?? ''), f]));
    const id = String(manifest.id ?? '').trim();
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(id)) return { ok: false, error: '镜像 id 非法' };
    const staging = path.join(tmpRoot, `mirror-${id}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
    try {
      await fs.mkdir(staging, { recursive: true });
      const outFiles = [];
      let bytesTotal = 0;
      for (const f of manifest.files) {
        const name = normalizeCheckpointName(f?.name);
        if (!name) throw new CheckpointCorruptError(`镜像路径非法：${f?.name}`);
        const item = filesById.get(name);
        if (!item) throw new CheckpointCorruptError(`镜像缺少文件：${name}`);
        const bytes = Buffer.from(String(item.content ?? ''), 'base64');
        if (bytes.length !== Number(f.bytes) || sha256Hex(bytes) !== String(f.sha256 ?? '').toLowerCase()) {
          throw new CheckpointCorruptError(`镜像校验失败：${name}`);
        }
        const dest = path.join(staging, name);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, bytes, { mode: 0o600 });
        outFiles.push({ name, bytes: bytes.length, sha256: String(f.sha256).toLowerCase(), redacted: f?.redacted === true });
        bytesTotal += bytes.length;
      }
      const stored = {
        version: 1,
        id,
        reason: String(manifest.reason ?? 'mirror'),
        tier: manifest.tier === 'persona' || manifest.tier === 'full' ? manifest.tier : 'cycle',
        createdAt: String(manifest.createdAt ?? isoOf(nowFn())),
        files: outFiles,
        bytes: bytesTotal,
        totalSha256: computeTotalDigest(outFiles),
        mirrored: true,
        note: '跨端镜像存档点（已脱敏）'
      };
      const manifestBytes = Buffer.from(`${JSON.stringify(stored, null, 2)}\n`, 'utf8');
      await fs.writeFile(path.join(staging, 'manifest.json'), manifestBytes, { mode: 0o600 });
      await verifyWritten(path.join(staging, 'manifest.json'), sha256Hex(manifestBytes), manifestBytes.length);
      const targetId = await uniqueId(id);
      const finalDir = path.join(checkpointsDir, targetId);
      await fs.mkdir(checkpointsDir, { recursive: true });
      await fs.rename(staging, finalDir);
      await fs.chmod(finalDir, 0o700).catch(() => {});
      void prune().catch(() => {});
      log(`[checkpoint] 已接收对端镜像 ${id} → ${targetId}（${outFiles.length} 文件）`);
      return { ok: true, id: targetId, files: outFiles.length, totalSha256: stored.totalSha256 };
    } catch (error) {
      await removeDirSafe(staging);
      log(`[checkpoint] 镜像接收失败（已清理）：${error?.message ?? error}`);
      return { ok: false, error: String(error?.message ?? error), corrupt: error instanceof CheckpointCorruptError };
    }
  }

  return {
    checkpointsDir,
    computeStateDirtyHash,
    runCheckpoint,
    importMirroredCheckpoint,
    listCheckpoints,
    prune,
    idleTick,
    gracefulShutdownCheckpoint,
    startIdleLoop,
    stopIdleLoop,
    summary,
    get lastDirtyHash() { return lastDirtyHash; }
  };
}
