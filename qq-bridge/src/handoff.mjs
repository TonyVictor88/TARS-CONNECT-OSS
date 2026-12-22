/**
 * P1-A · 手动单活交接 + 连续态同步包（handoff.mjs）
 *
 * 解决两件事：
 *   ① PC 与手机默认都叫 `localhost-3100` 的身份冲突：按平台生成可区分的默认实例 id
 *      （`pc-<host>-<port>` / `android-<host>-<port>`）。
 *   ② `role.mode='manual'`：**彻底禁用**自动选举抢占与到期自动夺权 —— 只有人显式
 *      `confirm:true` 才切换。六步手工交接：
 *        校验 → 交接前存档点 → 排空活跃回合 → 导出连续态包 →
 *        推送对端 + 校验回执 → 促进对端 active、本端降级 standby。
 *      升主请求发出后可能丢回执。记录待对账事务，不能承诺分区下单活。
 *
 * 本模块不 import 桥内任何东西：文件集合、存档引擎、网络、落盘角色全部由 deps 注入，
 * 因此可以脱离 bridge.js 在临时沙盒里单独跑单测。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { computeTotalDigest, normalizeCheckpointName, redactJsonText, redactSecretsText, sha256Hex } from './checkpoint.mjs';

export const HANDOFF_PLATFORMS = Object.freeze(['pc', 'android']);

/** 连续态包里允许出现的根：VIVIAN.json + persona/ data/ refs/ state/ procedures/。 */
export const BUNDLE_ALLOWED_PREFIXES = Object.freeze(['persona/', 'data/', 'refs/', 'state/', 'procedures/']);
export const BUNDLE_ROOT_FILES = Object.freeze(['VIVIAN.json']);
export const BUNDLE_VERSION = 1;
export const DEFAULT_WAIT_TIMEOUT_MS = 8000;

const ID_SAFE_RE = /[^A-Za-z0-9._:-]/g;

/** 实例 id 只保留可比较的安全字符（会进 URL / JSON）。 */
export function sanitizeInstanceId(value) {
  return String(value ?? '').trim().slice(0, 96).replace(ID_SAFE_RE, '');
}

/**
 * 平台判定：显式 role.platform 优先；否则 process.platform==='android' 判手机；
 * 再否则看是否在 Android 环境（TERMUX / PRoot 的 ANDROID_ROOT 等）。
 */
export function detectPlatform({ explicit, processPlatform, env } = {}) {
  const raw = String(explicit ?? '').trim().toLowerCase();
  if (raw === 'pc' || raw === 'android') return raw;
  const plat = String(processPlatform ?? (typeof process !== 'undefined' ? process.platform : '')).toLowerCase();
  if (plat === 'android') return 'android';
  const e = env ?? (typeof process !== 'undefined' ? process.env : {});
  if (e && (e.ANDROID_ROOT || e.TERMUX_VERSION || e.PREFIX === '/data/data/com.termux/files/usr')) return 'android';
  return 'pc';
}

/** 可区分的默认实例 id：`pc-<host>-<port>` / `android-<host>-<port>`。 */
export function buildInstanceId({ platform = 'pc', hostname, port, explicit } = {}) {
  const given = sanitizeInstanceId(explicit);
  if (given) return given;
  const host = String(hostname || 'bridge').toLowerCase().replace(/[^a-z0-9.-]/g, '') || 'bridge';
  const p = Math.max(0, Math.round(Number(port) || 3100));
  const plat = platform === 'android' ? 'android' : 'pc';
  return `${plat}-${host}-${p}`;
}

/** 连续态包路径校验：只允许白名单根，禁止绝对路径 / 上跳 / 盘符。 */
export function isBundlePathAllowed(relPath) {
  const p = String(relPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return false;
  const parts = p.split('/');
  if (parts.some((x) => !x || x === '.' || x === '..')) return false;
  if (BUNDLE_ROOT_FILES.includes(p)) return true;
  return BUNDLE_ALLOWED_PREFIXES.some((prefix) => p.startsWith(prefix));
}

/** 把相对路径安全地解析到 root 之下（越界返回 null）。 */
export function resolveWithin(root, relPath) {
  const base = path.resolve(String(root ?? ''));
  const target = path.resolve(base, String(relPath ?? '').replace(/\//g, path.sep));
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

/**
 * 构建连续态包。collect() 返回 [{ path, bytes }]（相对 vivian 根）。
 * JSON 一律脱敏（凭据型文件整值脱敏）；无法解析的 JSON 直接跳过，绝不落明文。
 */
export async function buildSyncBundle({ collect, selfId = null, now = () => new Date() } = {}) {
  if (typeof collect !== 'function') throw new Error('buildSyncBundle 需要 collect()');
  const raw = await collect();
  const files = [];
  const skipped = [];
  let total = 0;
  const seen = new Set();
  for (const item of Array.isArray(raw) ? raw : []) {
    const name = String(item?.path ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!isBundlePathAllowed(name) || seen.has(name)) { skipped.push(name || '(空路径)'); continue; }
    seen.add(name);
    let bytes = Buffer.isBuffer(item?.bytes) ? item.bytes : Buffer.from(item?.bytes ?? '', 'utf8');
    if (/\.json$/i.test(name)) {
      const allValues = /(^|\/)agent-tokens\.json$/i.test(name);
      const redacted = redactJsonText(bytes.toString('utf8'), { allValues });
      if (redacted === null) { skipped.push(`${name}（JSON 解析失败，已跳过）`); continue; }
      bytes = Buffer.from(redacted, 'utf8');
    } else {
      bytes = Buffer.from(redactSecretsText(bytes.toString('utf8')), 'utf8');
    }
    total += bytes.length;
    files.push({ path: name, sha256: sha256Hex(bytes), bytes: bytes.length, content: bytes.toString('base64') });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const digestInput = files.map((f) => ({ name: f.path, sha256: f.sha256 }));
  return {
    version: BUNDLE_VERSION,
    kind: 'p1-sync-bundle',
    createdAt: new Date(now()).toISOString(),
    selfId: selfId ?? null,
    files,
    totalSha256: computeTotalDigest(digestInput),
    bytes: total,
    skipped
  };
}

/** 校验连续态包：路径白名单 + 逐文件 SHA256 + 总摘要。 */
export function verifySyncBundle(bundle) {
  const errors = [];
  if (!bundle || typeof bundle !== 'object') return { ok: false, errors: ['连续态包不是对象'], files: [] };
  if (Number(bundle.version) !== BUNDLE_VERSION) errors.push(`不支持的包版本：${bundle.version}`);
  if (!Array.isArray(bundle.files)) return { ok: false, errors: [...errors, 'files 不是数组'], files: [] };
  const files = [];
  for (const f of bundle.files) {
    const p = String(f?.path ?? '');
    if (!isBundlePathAllowed(p)) { errors.push(`路径不在白名单：${p}`); continue; }
    const sha = String(f?.sha256 ?? '');
    if (!/^[0-9a-f]{64}$/i.test(sha)) { errors.push(`sha256 非法：${p}`); continue; }
    let buf;
    try { buf = Buffer.from(String(f?.content ?? ''), 'base64'); }
    catch { errors.push(`content base64 非法：${p}`); continue; }
    if (Number(f?.bytes) !== buf.length) errors.push(`字节数不符：${p}（声明 ${f?.bytes}，实际 ${buf.length}）`);
    if (sha256Hex(buf) !== sha.toLowerCase()) errors.push(`SHA256 校验失败：${p}`);
    files.push({ path: p, bytes: buf, sha256: sha.toLowerCase() });
  }
  const expect = computeTotalDigest(files.map((f) => ({ name: f.path, sha256: f.sha256 })));
  if (String(bundle.totalSha256 ?? '') !== expect) errors.push(`总摘要不符（声明 ${bundle.totalSha256 ?? '(空)'}，实算 ${expect}）`);
  return { ok: errors.length === 0, errors, files, digest: expect };
}

/**
 * 把连续态包落到目标 vivian 根。先校验、再逐文件「临时文件 + rename」原子写；
 * 任何一份校验失败整包不落（fail-closed）。
 */
export async function importSyncBundle(bundle, { vivianDir, dryRun = false } = {}) {
  const root = path.resolve(String(vivianDir ?? ''));
  const verified = verifySyncBundle(bundle);
  if (!verified.ok) return { ok: false, errors: verified.errors, digest: verified.digest ?? null, written: [] };
  const written = [];
  for (const f of verified.files) {
    const target = resolveWithin(root, f.path);
    if (!target) return { ok: false, errors: [`路径越界：${f.path}`], digest: verified.digest, written };
    if (dryRun) { written.push(f.path); continue; }
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.import-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, f.bytes, { mode: 0o600 });
      // 写完再读回校验一次，避免磁盘/杀软改写导致「回执说成功、磁盘是坏的」。
      const readBack = await fs.readFile(tmp);
      if (sha256Hex(readBack) !== f.sha256) {
        await fs.rm(tmp, { force: true });
        return { ok: false, errors: [`写入后读回校验失败：${f.path}`], digest: verified.digest, written };
      }
      await fs.rename(tmp, target);
      written.push(f.path);
    } catch (error) {
      return { ok: false, errors: [`写入失败 ${f.path}：${error?.message ?? error}`], digest: verified.digest, written };
    }
  }
  return { ok: true, errors: [], digest: verified.digest, written };
}

/**
 * 从存档点目录恢复文件。resolveTarget(name) 返回 { path, allowRedacted? } 或 null（跳过）。
 * 每个文件先校验 SHA256 再原子写；凭据型（redacted=true 且 allowRedacted!==true）默认跳过。
 */
export async function restoreCheckpointFiles({ checkpointDir, resolveTarget, allowRedacted = false } = {}) {
  const dir = path.resolve(String(checkpointDir ?? ''));
  let manifest;
  try { manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8')); }
  catch (error) { return { ok: false, error: `manifest 读取失败：${error?.message ?? error}`, restored: [], skipped: [] }; }
  if (!manifest || !Array.isArray(manifest.files)) return { ok: false, error: 'manifest 结构非法', restored: [], skipped: [] };
  const restored = [];
  const skipped = [];
  const staged = [];
  const targets = new Set();
  const liveHash = async file => {
    const stat = await fs.lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!stat) return null;
    if (!stat.isFile()) throw Error('恢复目标不是普通文件');
    const hash = crypto.createHash('sha256');
    const handle = await fs.open(file, 'r');
    try {
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      return hash.digest('hex');
    } finally { await handle.close(); }
  };
  try {
    if (manifest.totalSha256 && manifest.totalSha256 !== computeTotalDigest(manifest.files)) {
      throw Error('manifest 摘要不一致');
    }
    for (const f of manifest.files) {
      const name = normalizeCheckpointName(f?.name);
      if (!name || name !== f.name || name.includes(':')) throw Error('存档点文件名非法');
      const resolved = typeof resolveTarget === 'function' ? resolveTarget(name) : null;
      if (!resolved?.path) { skipped.push({ name, why: 'no-target' }); continue; }
      if (f.redacted === true && allowRedacted !== true && resolved.allowRedacted !== true) {
        skipped.push({ name, why: 'redacted' });
        continue;
      }
      const target = path.resolve(resolved.path);
      const key = process.platform === 'win32' ? target.toLowerCase() : target;
      if (targets.has(key)) throw Error('重复目标 ' + name);
      targets.add(key);
      const bytes = await fs.readFile(path.join(dir, name));
      if ((f.bytes !== undefined && bytes.length !== f.bytes) || sha256Hex(bytes) !== String(f.sha256 ?? '').toLowerCase()) {
        throw Error('SHA256 或长度校验失败 ' + name);
      }
      if (/\.json$/i.test(name)) {
        JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
        if (bytes.includes('[REDACTED]')) { skipped.push({ name, why: 'placeholder' }); continue; }
      }
      if (resolved.root) {
        const root = path.resolve(resolved.root);
        const rel = path.relative(root, target);
        if (rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || rel === '..' || !rel) throw Error('无效目标 ' + name);
        let parent = root;
        for (const part of ['', ...rel.split(path.sep).slice(0, -1)]) {
          parent = path.join(parent, part);
          const st = await fs.lstat(parent).catch(e => { if (e.code !== 'ENOENT') throw e; });
          if (st && !st.isDirectory()) throw Error('无效目录 ' + name);
        }
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tmp = target + '.restore-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.tmp';
      const entry = { name, target, tmp: null, backup: null, before: await liveHash(target), after: sha256Hex(bytes) };
      staged.push(entry);
      if (entry.before !== null) {
        const backup = tmp + '.bak';
        await fs.copyFile(target, backup, fs.constants.COPYFILE_EXCL);
        entry.backup = backup;
        if ((await liveHash(backup)) !== entry.before) throw Error('备份校验失败 ' + name);
      }
      entry.tmp = tmp;
      await fs.writeFile(tmp, bytes, { mode: 0o600, flag: 'wx', flush: true });
      if (sha256Hex(await fs.readFile(tmp)) !== sha256Hex(bytes)) throw Error('暂存校验失败 ' + name);
    }
    if (!staged.length) throw Error('没有可恢复的文件，请核对跳过原因');
    for (const entry of staged) {
      if ((await liveHash(entry.target)) !== entry.before) throw Error('恢复目标已变化 ' + entry.name);
      await fs.rename(entry.tmp, entry.target);
      entry.tmp = null;
      restored.push(entry.name);
      if ((await liveHash(entry.target)) !== entry.after) throw Error('写入校验失败 ' + entry.name);
    }
    return { ok: true, error: null, restored, skipped, totalSha256: manifest.totalSha256 ?? null };
  } catch (error) {
    const conflicts = [];
    for (let i = restored.length - 1; i >= 0; --i) {
      const entry = staged[i];
      try {
        if ((await liveHash(entry.target)) !== entry.after) throw Error('目标有其他写入');
        if (entry.backup) await fs.rename(entry.backup, entry.target);
        else await fs.unlink(entry.target);
        entry.backup = null;
        if ((await liveHash(entry.target)) !== entry.before) throw Error('回滚校验失败');
        restored.splice(i, 1);
      } catch {
        conflicts.push(entry.backup || entry.name);
        entry.backup = null; // 不删除未完成回滚所需的原件。
      }
    }
    const detail = conflicts.length ? '，回滚未完成，请核对 ' + conflicts.join(', ') : '';
    return { ok: false, error: String(error?.message ?? error) + detail, restored, skipped };
  } finally {
    for (const entry of staged) {
      if (entry.tmp) await fs.rm(entry.tmp, { force: true }).catch(() => {});
      if (entry.backup) await fs.rm(entry.backup, { force: true }).catch(() => {});
    }
  }
}

function iso(ms) {
  try { return new Date(ms).toISOString(); } catch { return new Date().toISOString(); }
}

/**
 * 交接 / 恢复核心。deps（全部注入，测试可完全离网离线）：
 *   selfId, platform
 *   getMode()  -> 'manual' | 'auto' | 'active' | 'standby'
 *   getRole()  -> 'active' | 'standby'
 *   getHolder()-> string | null
 *   getOrphaned()/setOrphaned(bool)
 *   setRole(role, meta) -> Promise<void>   持久化 role & holder
 *   checkpoint { runCheckpoint(opts), listCheckpoints() }
 *   collectBundle() -> [{ path, bytes }]
 *   postToPeer(baseUrl, pathname, body) -> Promise<object>   带令牌 + 超时
 *   probeTarget(baseUrl) -> Promise<{ok:boolean,status?:number,error?:string}>
 *   probeHolder(holderId) -> Promise<{reachable:boolean,error?:string}>
 *   waitIdle({timeoutMs}) -> Promise<{ok:boolean, blockers?:string[]}>
 *   vivianDir
 *   now(), log(), waitTimeoutMs
 */
export function createHandoffCore(deps = {}) {
  const selfId = String(deps.selfId ?? '');
  const platform = deps.platform === 'android' ? 'android' : 'pc';
  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const logFn = typeof deps.log === 'function' ? deps.log : () => {};
  const waitTimeoutMs = Math.max(0, Number(deps.waitTimeoutMs) || DEFAULT_WAIT_TIMEOUT_MS);
  const state = { orphaned: false, lastHandoff: deps.readHandoffRecord?.() ?? null };
  let switching = false;
  const exclusive = fn => async options => {
    if (switching) return { ok: false, stage: 'drain', error: 'lock_busy' };
    switching = true;
    try { return await fn(options); } finally { switching = false; }
  };
  const log = (msg) => { try { logFn(String(msg)); } catch { /* ignore */ } };

  const getRole = () => (typeof deps.getRole === 'function' ? deps.getRole() : 'standby');
  const getHolder = () => (typeof deps.getHolder === 'function' ? deps.getHolder() : null);
  const getMode = () => (typeof deps.getMode === 'function' ? deps.getMode() : 'active');
  const getOrphaned = () => (typeof deps.getOrphaned === 'function' ? deps.getOrphaned() === true : state.orphaned);
  const setOrphaned = async (value) => {
    state.orphaned = value === true;
    if (typeof deps.setOrphaned === 'function') await deps.setOrphaned(state.orphaned);
  };
  const setRole = async (role, meta) => {
    if (typeof deps.setRole !== 'function') throw new Error('deps.setRole 未注入');
    await deps.setRole(role, meta);
  };

  function assertManual(action) {
    const mode = getMode();
    if (mode !== 'manual') {
      return { ok: false, stage: 'mode', error: `${action} 仅在 role.mode='manual' 下允许（当前 ${mode}）` };
    }
    return null;
  }

  async function safeProbeTarget(baseUrl) {
    if (!baseUrl) return { ok: false, error: '缺少 targetUrl' };
    if (typeof deps.probeTarget !== 'function') return { ok: true };
    try { return await deps.probeTarget(baseUrl); }
    catch (error) { return { ok: false, error: String(error?.message ?? error) }; }
  }

  /**
   * 六步手工交接。只由用户显式 confirm:true 触发。
   * 失败语义：**原端保持 active**；只有第 ⑥ 步对端 promote 成功后才降级本端。
   */
  async function executeManualHandoff({ targetId, targetUrl, confirm, waitMs } = {}) {
    const startedAt = nowFn();
    const fail = (stage, error, extra = {}) => {
      log(`[handoff] 中止（${stage}）：${error}`);
      return { ok: false, stage, error, from: selfId, to: String(targetId ?? ''), ...extra };
    };
    if (confirm !== true) return fail('confirm', '必须显式 confirm: true');
    const modeBlock = assertManual('手动交接');
    if (modeBlock) return modeBlock;
    const to = sanitizeInstanceId(targetId);
    if (!to) return fail('precondition', 'targetId 不能为空');
    if (to === selfId) return fail('precondition', '目标端就是本端，拒绝重复切换');
    if (!/^https?:\/\//i.test(String(targetUrl ?? ''))) return fail('precondition', 'targetUrl 必须是 http(s) 地址');
    const baseUrl = String(targetUrl).replace(/\/+$/, '');

    // ① 校验当前本端为 active（或目标端可达），防止重复切换。
    const active = getRole() === 'active';
    const generation = deps.getGeneration?.();
    const holder = getHolder();
    if (!active) {
      if (holder === to) return fail('precondition', `目标端 ${to} 已经是当前 holder`);
      const probe = await safeProbeTarget(baseUrl);
      if (!probe.ok) return fail('precondition', `本端非 active 且目标端不可达：${probe.error ?? `HTTP ${probe.status ?? '?'}`}`);
    }

    // ② 交接前不可变存档点。
    let checkpoint = null;
    if (deps.checkpoint && typeof deps.checkpoint.runCheckpoint === 'function') {
      try {
        checkpoint = await deps.checkpoint.runCheckpoint({ reason: 'pre-handoff', tier: 'persona', force: true });
      } catch (error) {
        return fail('checkpoint', `交接前存档点失败：${error?.message ?? error}`);
      }
      if (!checkpoint || checkpoint.ok !== true) {
        return fail('checkpoint', `交接前存档点失败：${checkpoint?.error ?? '未知原因'}`);
      }
    } else {
      return fail('checkpoint', '存档引擎未就绪');
    }

    // ③ 等待活跃回合与出站队列排空（超时给清晰 blocker，不硬切）。
    const timeoutMs = Math.min(60000, Math.max(0, Number(waitMs ?? waitTimeoutMs)));
    let idle = { ok: true };
    if (typeof deps.waitIdle === 'function') {
      try { idle = await deps.waitIdle({ timeoutMs }); }
      catch (error) { idle = { ok: false, blockers: [String(error?.message ?? error)] }; }
    }
    if (!idle || idle.ok !== true) {
      return fail('drain', `活跃回合/出站队列未排空（超时 ${timeoutMs}ms），未做任何切换`, { blockers: idle?.blockers ?? [] });
    }

    // ④ 导出连续态包（已脱敏 + 逐文件 SHA256 + 总摘要）。
    let bundle;
    try {
      bundle = await buildSyncBundle({ collect: deps.collectBundle, selfId, now: () => new Date(nowFn()) });
    } catch (error) {
      return fail('export', `连续态包导出失败：${error?.message ?? error}`);
    }
    if (!bundle.files.length) return fail('export', '连续态包为空，拒绝交接');

    // ⑤ 推送对端并校验验证回执；打不通/摘要不符 ⇒ 中止，原端保持 active。
    let receipt;
    try {
      receipt = await deps.postToPeer(baseUrl, '/api/sync/import', { bundle });
    } catch (error) {
      return fail('import', `推送对端失败：${error?.message ?? error}`);
    }
    if (!receipt || receipt.ok !== true) return fail('import', `对端拒收连续态包：${receipt?.error ?? '无回执'}`);
    if (receipt.digest !== bundle.totalSha256) {
      return fail('import', `对端回执摘要不符（期望 ${bundle.totalSha256}，收到 ${receipt.digest ?? '(空)'}）`);
    }

    // ⑥ 促进对端为 manual active，然后自我降级为 standby。
    const transactionId = crypto.randomUUID();
    const record = {
      type: 'switch', from: selfId, to, at: iso(nowFn()), generation, transactionId,
      syncDigest: bundle.totalSha256, checkpointId: checkpoint.id, reconciliationRequired: true
    };
    if (generation !== deps.getGeneration?.() || active !== (getRole() === 'active') || getMode() !== 'manual') {
      return fail('precondition', '交接期间角色已变化，请重新核对');
    }
    // 先记录意图。对端可能已经提交，不能把超时当作未执行。
    try {
      await deps.writeHandoffRecord?.(record);
      state.lastHandoff = record;
    } catch (error) {
      return fail('record', '无法记录交接意图，尚未提升对端 ' + String(error?.message ?? error));
    }
    const uncertain = (stage, error) => fail(stage,
      '交接结果待核对，可能双活，请先检查两端角色 ' + error, { transactionId, reconciliationRequired: true });
    let promo;
    try {
      promo = await deps.postToPeer(baseUrl, '/api/lease/manual-promote', { confirm: true, holder: to, from: selfId, transactionId });
    } catch (error) {
      return uncertain('promote', String(error?.message ?? error));
    }
    if (!promo || promo.ok !== true || promo.role !== 'active' ||
        (promo.transactionId != null && promo.transactionId !== transactionId) ||
        (promo.holder != null && promo.holder !== to)) {
      return uncertain('promote', promo?.error || '对端回执不匹配');
    }
    try {
      await setRole('standby', { holder: to, reason: 'manual-handoff' });
      await deps.writeHandoffRecord?.({ ...record, at: iso(nowFn()), reconciliationRequired: false });
    } catch (error) {
      return uncertain('demote', '对端已提升，本端降级或记录未确认 ' + String(error?.message ?? error));
    }
    await setOrphaned(false);
    const completedAt = nowFn();
    const result = {
      ok: true,
      transactionId,
      from: { id: selfId, role: 'active', platform },
      to: { id: to, url: baseUrl, role: 'active' },
      checkpoint: { id: checkpoint.id, createdAt: checkpoint.createdAt, totalSha256: checkpoint.totalSha256 },
      syncDigest: bundle.totalSha256,
      files: bundle.files.length,
      completedAt: iso(completedAt),
      durationMs: Math.max(0, completedAt - startedAt)
    };
    state.lastHandoff = { type: 'switch', ...result };
    log(`[handoff] 手动交接完成：${selfId} → ${to}（存档 ${checkpoint.id}，${bundle.files.length} 文件）`);
    return result;
  }

  /**
   * 对端失联的手工恢复。待机端**绝不自动抢占**；只有人显式 confirm:true 才从
   * 最新存档点恢复并接管 active。holder 仍可达时拒绝（那属于正常交接）。
   */
  async function recoverManualLease({ confirm, snapshotId, targetId } = {}) {
    const fail = (stage, error, extra = {}) => {
      log(`[recover] 中止（${stage}）：${error}`);
      return { ok: false, stage, error, ...extra };
    };
    if (confirm !== true) return fail('confirm', '必须显式 confirm: true');
    const modeBlock = assertManual('手工恢复');
    if (modeBlock) return modeBlock;
    if (targetId && sanitizeInstanceId(targetId) !== selfId) return fail('precondition', '只能恢复本端'); 
    if (getRole() === 'active') return fail('already-active', '本端已是 active，无需恢复');

    const holder = getHolder();
    if (holder && holder !== selfId) {
      let reachable = false;
      try {
        if (typeof deps.probeHolder === 'function') reachable = (await deps.probeHolder(holder))?.reachable === true;
      } catch { reachable = false; }
      if (reachable) {
        return fail('holder-alive', `holder ${holder} 仍可达，拒绝抢占；请用 /api/handoff/switch 正常交接`);
      }
    }
    await setOrphaned(true);

    let list = [];
    try { list = await deps.checkpoint.listCheckpoints(); }
    catch (error) { return fail('snapshot', `读取存档点失败：${error?.message ?? error}`, { orphaned: true }); }
    const wanted = String(snapshotId ?? '');
    const snapshot = wanted ? list.find((c) => c.id === wanted) : (list[0] ?? null);
    if (!snapshot) {
      return fail('no-snapshot', wanted ? `存档点不存在：${wanted}` : '没有任何可用存档点，拒绝无依据接管', { orphaned: true });
    }

    let restore = { ok: false, error: '恢复器未就绪', restored: [], skipped: [] };
    if (typeof deps.restoreCheckpoint === 'function') {
      try { restore = await deps.restoreCheckpoint(snapshot.id); }
      catch (error) { restore = { ok: false, error: String(error?.message ?? error) }; }
    }
    if (!restore?.ok || !Array.isArray(restore.restored) || !restore.restored.length) {
      return fail('restore', '从存档点恢复失败 ' + (restore?.error || '无文件恢复'), {
        orphaned: true, snapshot: { id: snapshot.id }, restored: restore?.restored ?? [], skipped: restore?.skipped ?? []
      });
    }

    try { await setRole('active', { holder: selfId, reason: 'manual-recover' }); }
    catch (error) { return fail('promote', `本端接管失败：${error?.message ?? error}`, { orphaned: true }); }
    await setOrphaned(false);
    const result = {
      ok: true,
      holder: selfId,
      role: 'active',
      snapshot: { id: snapshot.id, createdAt: snapshot.createdAt ?? null, totalSha256: snapshot.totalSha256 ?? null },
      restored: restore.restored ?? [],
      skipped: restore.skipped ?? [],
      completedAt: iso(nowFn())
    };
    state.lastHandoff = { type: 'recover', ...result };
    log(`[recover] 手工恢复完成：${selfId} 接管 active（存档 ${snapshot.id}）`);
    return result;
  }

  async function getStatus() {
    let checkpointSummary = null;
    try {
      if (deps.checkpoint && typeof deps.checkpoint.summary === 'function') checkpointSummary = await deps.checkpoint.summary();
      else if (deps.checkpoint && typeof deps.checkpoint.listCheckpoints === 'function') {
        const list = await deps.checkpoint.listCheckpoints();
        checkpointSummary = { count: list.length, latest: list[0] ?? null };
      }
    } catch { checkpointSummary = null; }
    const role = getRole();
    const mode = getMode();
    return {
      ok: true,
      selfId,
      platform,
      mode,
      manual: mode === 'manual',
      role,
      active: role === 'active',
      holder: getHolder(),
      orphaned: getOrphaned(),
      autoTakeover: false,
      lastHandoff: state.lastHandoff,
      checkpoints: checkpointSummary,
      at: iso(nowFn())
    };
  }

  async function exportBundle() {
    return buildSyncBundle({ collect: deps.collectBundle, selfId, now: () => new Date(nowFn()) });
  }

  return {
    selfId,
    platform,
    executeManualHandoff: exclusive(executeManualHandoff),
    recoverManualLease: exclusive(recoverManualLease),
    getStatus,
    exportBundle,
    get orphaned() { return getOrphaned(); }
  };
}
