/**
 * 自动存档点统一策略（P1-B 数据层）
 *
 * 与 qq-bridge/src/checkpoint.mjs 的三触发引擎同口径：
 *  - 空闲周期点默认 6 小时（P1-A 契约 `6 * 3600 * 1000`）；
 *  - 脏哈希去重：状态脏哈希与上次成功存档相同 ⇒ 跳过周期点；
 *  - 环状保留：14 个周期点 / 5 个 pre-handoff / 3 个 full；
 *  - 跨端异机镜像开关（默认关，纯本地存档不产生外发流量）。
 *
 * 本模块只做「策略常量 + 校验 + 读写」，不扫描存档目录、不触发存档、不联网。
 * Node 24 strip-only：无 enum / namespace / 装饰器，相对 import 不带外部依赖。
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 策略文件默认落点：<repo>/runtime/state/checkpoint-policy.json（可由 env 改到夹具目录）。 */
export const CHECKPOINT_POLICY_FILE = fileURLToPath(
  new URL('../../../runtime/state/checkpoint-policy.json', import.meta.url),
);

/** 策略文件覆盖环境变量：验收/单测指向临时目录，绝不写正式运行态。 */
export const CHECKPOINT_POLICY_FILE_ENV = 'TARS_CHECKPOINT_POLICY_FILE';

export const CHECKPOINT_POLICY_VERSION = 1;
/** 统一空闲周期：6 小时（毫秒同步导出，避免各处自行换算）。 */
export const CHECKPOINT_INTERVAL_HOURS = 6;
export const CHECKPOINT_INTERVAL_MS = CHECKPOINT_INTERVAL_HOURS * 60 * 60 * 1000;
/** 环状保留上限（也是校验硬上限；允许配更小，不允许突破上限）。 */
export const CHECKPOINT_RETENTION = { cycles: 14, preHandoff: 5, full: 3 } as const;
export const CHECKPOINT_RETENTION_LIMITS = { cycles: 14, preHandoff: 5, full: 3 } as const;
/** 单次策略 JSON 体积上限（防误写巨块）。 */
export const CHECKPOINT_POLICY_MAX_BYTES = 16 * 1024;

export type CheckpointRetention = {
  /** 周期点保留数。 */
  cycles: number;
  /** pre-handoff 事件点保留数。 */
  preHandoff: number;
  /** full 全量档保留数。 */
  full: number;
};

export type CheckpointPolicy = {
  version: number;
  intervalHours: number;
  intervalMs: number;
  dirtyHashDedupe: boolean;
  retention: CheckpointRetention;
  /** 跨端异机镜像开关：true 才允许向在线对端异步推送脱敏镜像。 */
  mirrorEnabled: boolean;
};

export const DEFAULT_CHECKPOINT_POLICY: CheckpointPolicy = Object.freeze({
  version: CHECKPOINT_POLICY_VERSION,
  intervalHours: CHECKPOINT_INTERVAL_HOURS,
  intervalMs: CHECKPOINT_INTERVAL_MS,
  dirtyHashDedupe: true,
  retention: Object.freeze({
    cycles: CHECKPOINT_RETENTION.cycles,
    preHandoff: CHECKPOINT_RETENTION.preHandoff,
    full: CHECKPOINT_RETENTION.full,
  }),
  mirrorEnabled: false,
}) as CheckpointPolicy;

/** 深拷贝默认策略：读取降级时返回独立对象，调用方改动不污染模块级默认值。 */
function cloneDefaultPolicy(): CheckpointPolicy {
  return {
    ...DEFAULT_CHECKPOINT_POLICY,
    retention: { ...DEFAULT_CHECKPOINT_POLICY.retention },
  };
}

export type CheckpointPolicyValidation =
  | { ok: true; policy: CheckpointPolicy; warnings: string[] }
  | { ok: false; error: string; detail: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isIntInRange(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function reject(error: string, detail: string): CheckpointPolicyValidation {
  return { ok: false, error, detail };
}

/**
 * 校验并规范化策略（缺省字段回默认；未知字段只记 warning，不阻断）。
 *
 * 硬约束：
 *  - `intervalHours` 必须是统一的 6（跨端周期一致，禁止各端自配不同周期）；
 *  - `intervalMs` 若出现必须等于 6h；
 *  - 保留数必须为正整数且不超过 14 / 5 / 3（可配更小以省空间）；
 *  - `dirtyHashDedupe` / `mirrorEnabled` 必须是布尔。
 */
export function validateCheckpointPolicy(raw: unknown): CheckpointPolicyValidation {
  if (!isPlainObject(raw)) return reject('invalid_policy', '策略根节点必须是对象');

  const warnings: string[] = [];

  if (raw.version !== undefined && raw.version !== CHECKPOINT_POLICY_VERSION) {
    return reject('invalid_version', `version 只允许 ${CHECKPOINT_POLICY_VERSION}`);
  }

  if (raw.intervalHours !== undefined && raw.intervalHours !== CHECKPOINT_INTERVAL_HOURS) {
    return reject('invalid_interval', `intervalHours 只允许统一值 ${CHECKPOINT_INTERVAL_HOURS}`);
  }
  if (raw.intervalMs !== undefined && raw.intervalMs !== CHECKPOINT_INTERVAL_MS) {
    return reject('invalid_interval', `intervalMs 只允许统一值 ${CHECKPOINT_INTERVAL_MS}`);
  }

  let dirtyHashDedupe = DEFAULT_CHECKPOINT_POLICY.dirtyHashDedupe;
  if (raw.dirtyHashDedupe !== undefined) {
    if (typeof raw.dirtyHashDedupe !== 'boolean') return reject('invalid_dedupe', 'dirtyHashDedupe 必须是布尔');
    dirtyHashDedupe = raw.dirtyHashDedupe;
  }

  let mirrorEnabled = DEFAULT_CHECKPOINT_POLICY.mirrorEnabled;
  if (raw.mirrorEnabled !== undefined) {
    if (typeof raw.mirrorEnabled !== 'boolean') return reject('invalid_mirror', 'mirrorEnabled 必须是布尔');
    mirrorEnabled = raw.mirrorEnabled;
  }

  let retention: CheckpointRetention = { ...DEFAULT_CHECKPOINT_POLICY.retention };
  if (raw.retention !== undefined) {
    if (!isPlainObject(raw.retention)) return reject('invalid_retention', 'retention 必须是对象');
    const r = raw.retention;
    const lim = CHECKPOINT_RETENTION_LIMITS;
    if (r.cycles !== undefined && !isIntInRange(r.cycles, 1, lim.cycles)) {
      return reject('invalid_retention', `retention.cycles 必须是 1..${lim.cycles} 的整数`);
    }
    if (r.preHandoff !== undefined && !isIntInRange(r.preHandoff, 1, lim.preHandoff)) {
      return reject('invalid_retention', `retention.preHandoff 必须是 1..${lim.preHandoff} 的整数`);
    }
    if (r.full !== undefined && !isIntInRange(r.full, 1, lim.full)) {
      return reject('invalid_retention', `retention.full 必须是 1..${lim.full} 的整数`);
    }
    retention = {
      cycles: r.cycles === undefined ? retention.cycles : (r.cycles as number),
      preHandoff: r.preHandoff === undefined ? retention.preHandoff : (r.preHandoff as number),
      full: r.full === undefined ? retention.full : (r.full as number),
    };
  }

  const known = new Set(['version', 'intervalHours', 'intervalMs', 'dirtyHashDedupe', 'retention', 'mirrorEnabled']);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) warnings.push(`忽略未知策略字段：${key}`);
  }

  return {
    ok: true,
    warnings,
    policy: {
      version: CHECKPOINT_POLICY_VERSION,
      intervalHours: CHECKPOINT_INTERVAL_HOURS,
      intervalMs: CHECKPOINT_INTERVAL_MS,
      dirtyHashDedupe,
      retention,
      mirrorEnabled,
    },
  };
}

/** 合并部分策略（patch 覆盖 base），再走统一校验。 */
export function mergeCheckpointPolicy(patch: unknown, base: CheckpointPolicy = DEFAULT_CHECKPOINT_POLICY): CheckpointPolicyValidation {
  if (!isPlainObject(patch)) return reject('invalid_policy', '策略补丁必须是对象');
  const merged: Record<string, unknown> = { ...base, ...patch };
  if (patch.retention !== undefined) {
    if (!isPlainObject(patch.retention)) return reject('invalid_retention', 'retention 必须是对象');
    merged.retention = { ...base.retention, ...patch.retention };
  }
  return validateCheckpointPolicy(merged);
}

/** 策略文件路径（env 覆盖 → 夹具；否则仓内 runtime/state）。 */
export function resolveCheckpointPolicyFile(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env[CHECKPOINT_POLICY_FILE_ENV] === 'string' ? env[CHECKPOINT_POLICY_FILE_ENV].trim() : '';
  return override === '' ? CHECKPOINT_POLICY_FILE : resolve(override);
}

export type CheckpointPolicyRead = {
  ok: boolean;
  policy: CheckpointPolicy;
  /** file = 读到了合法落盘；default = 文件不存在；fallback = 文件损坏按默认降级。 */
  source: 'file' | 'default' | 'fallback';
  error: string | null;
  file: string;
};

/** 读策略：任何异常都降级为默认策略（`ok:false` + 人话 error），绝不抛。 */
export function readCheckpointPolicy(env: NodeJS.ProcessEnv = process.env): CheckpointPolicyRead {
  const file = resolveCheckpointPolicyFile(env);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e && e.code === 'ENOENT') {
      return { ok: true, policy: cloneDefaultPolicy(), source: 'default', error: null, file };
    }
    return {
      ok: false,
      policy: cloneDefaultPolicy(),
      source: 'fallback',
      error: `读取存档策略失败：${(e && e.message) || String(err)}`,
      file,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    return {
      ok: false,
      policy: cloneDefaultPolicy(),
      source: 'fallback',
      error: `存档策略 JSON 解析失败：${(err as Error)?.message || String(err)}`,
      file,
    };
  }

  const validated = validateCheckpointPolicy(parsed);
  if (!validated.ok) {
    return {
      ok: false,
      policy: cloneDefaultPolicy(),
      source: 'fallback',
      error: `存档策略校验失败（${validated.error}）：${validated.detail}`,
      file,
    };
  }
  return { ok: true, policy: validated.policy, source: 'file', error: null, file };
}

export type CheckpointPolicyWrite = {
  ok: boolean;
  policy: CheckpointPolicy;
  file: string;
  error: string | null;
};

/**
 * 原子写策略（`.tmp` → rename）。只允许写 `CHECKPOINT_POLICY_FILE` 或其 env 覆盖路径；
 * 路径写死 / env 显式给出，不接受请求参数拼接。
 */
export function writeCheckpointPolicy(raw: unknown, env: NodeJS.ProcessEnv = process.env): CheckpointPolicyWrite {
  const file = resolveCheckpointPolicyFile(env);
  const validated = validateCheckpointPolicy(raw);
  if (!validated.ok) {
    return {
      ok: false,
      policy: cloneDefaultPolicy(),
      file,
      error: `${validated.error}: ${validated.detail}`,
    };
  }

  const text = `${JSON.stringify(validated.policy, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > CHECKPOINT_POLICY_MAX_BYTES) {
    return { ok: false, policy: validated.policy, file, error: `策略体积超过 ${CHECKPOINT_POLICY_MAX_BYTES} bytes` };
  }

  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, file);
    return { ok: true, policy: validated.policy, file, error: null };
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 清理临时文件失败不影响回包 */
    }
    return {
      ok: false,
      policy: validated.policy,
      file,
      error: `写入存档策略失败：${(err as Error)?.message || String(err)}`,
    };
  }
}
