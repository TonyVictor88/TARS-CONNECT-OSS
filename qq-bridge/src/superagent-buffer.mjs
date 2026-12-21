// superagent-buffer.mjs — QQ 脊椎插件的 DSH 重启回放缓冲与内部报错零外泄守卫
// 零第三方依赖，纯 ESM 闭包实现；不读写文件、不联网、不向调用方抛异常。

/**
 * 创建一个按房间 + 序号幂等的回放缓冲。
 *
 * 设计要点：
 * - 「待回放缓冲」与「已见幂等键集合」分离：条目被 drain 回放后，其幂等键仍保留
 *   在已见集合中，直到该键 TTL 过期之前，再次 enqueue 都会被拒绝（不重复回放）。
 * - dropped 只统计因 maxItems 溢出被淘汰的数量；TTL 过期清理不计入 dropped。
 *
 * @param {object}   [opts]
 * @param {number}   [opts.maxItems=64] 缓冲内最多保留的未过期条目数
 * @param {number}   [opts.ttlMs=120000] 条目/幂等键的存活时长（毫秒）
 * @param {Function} [opts.now=Date.now] 可注入的取时函数，便于测试
 */
export function createSuperagentReplayBuffer({ maxItems = 64, ttlMs = 120_000, now = Date.now } = {}) {
  const cap = Math.max(1, Number(maxItems) || 64);
  const ttl = Math.max(1, Number(ttlMs) || 120_000);

  /** 待回放条目队列，按入队先后排序 */
  const queue = [];
  /** 已见幂等键 -> 入队时间戳；drain 后仍保留，直至 TTL 过期 */
  const seen = new Map();

  let dropped = 0;
  let replayed = 0;

  /** 取当前时间，now 注入异常时兜底系统时钟 */
  function currentNow() {
    const t = Number(typeof now === 'function' ? now() : Date.now());
    return Number.isFinite(t) ? t : Date.now();
  }

  /** 清理缓冲内与已见集合中所有超过 TTL 的条目/键；不改动 dropped 计数 */
  function prune(curNow) {
    // 队列按入队时间单调递增，队头最旧；队头未过期则其后也未过期
    while (queue.length > 0 && curNow - queue[0].enqueuedAt > ttl) {
      queue.shift();
    }
    for (const [key, enqueuedAt] of seen) {
      if (curNow - enqueuedAt > ttl) {
        seen.delete(key);
      }
    }
  }

  /**
   * 入队一条事件。
   * @param {object} event 形如 { roomKey, seq, payload }
   * @returns {boolean} true 入队成功；false 因非法输入、幂等重复或溢出被丢弃
   */
  function enqueue(event) {
    if (!event || typeof event !== 'object') return false;

    const roomKey = event.roomKey == null ? '' : String(event.roomKey);
    if (!roomKey.trim()) return false;

    const seq = event.seq == null ? '' : String(event.seq);
    const dedupeKey = `${roomKey}:${seq}`;

    const curNow = currentNow();
    prune(curNow);

    // 已见键在 TTL 内（含已被 drain 回放掉的）一律拒绝重复入队
    if (seen.has(dedupeKey)) return false;

    // 超过容量时淘汰缓冲中最旧的条目；dropped 仅在此处累加
    while (queue.length >= cap) {
      queue.shift();
      dropped += 1;
    }

    queue.push({
      roomKey,
      seq,
      payload: event.payload,
      enqueuedAt: curNow,
    });
    seen.set(dedupeKey, curNow);
    return true;
  }

  /**
   * 取出待回放条目。
   * @param {string} [roomFilter=''] 非空时只取该房间的条目；为空则取全部
   * @returns {Array} 取出条目的 payload 数组，保持入队原序
   */
  function drainForSubscriber(roomFilter = '') {
    const curNow = currentNow();
    prune(curNow);

    const filter = typeof roomFilter === 'string' ? roomFilter : '';
    const out = [];
    const kept = [];

    for (const entry of queue) {
      if (!filter || entry.roomKey === filter) {
        out.push(entry.payload);
      } else {
        kept.push(entry);
      }
    }

    // 用保留列表整体替换队列，被取出的条目从缓冲移除；其已见键仍留在 seen 中
    queue.length = 0;
    queue.push(...kept);

    replayed += out.length;
    return out;
  }

  /**
   * 统计信息。调用时顺手清理过期项。
   * @returns {{ buffered: number, dropped: number, replayed: number }}
   */
  function stats() {
    prune(currentNow());
    return { buffered: queue.length, dropped, replayed };
  }

  return { enqueue, drainForSubscriber, stats };
}

// 不应暴露给 QQ 用户的底层内部报错 / 堆栈标记（大小写不敏感）
const INTERNAL_LEAK_PATTERNS = [
  /agent-token-required/i,
  /reserved2\s*模式发送必须携带/i,
  /\bhostNotRunning\b/i,
  /dsh-superagent\s*没有响应/i,
  /Lock file is already being held/i,
  /\bELOCKED\b/i,
  /proper-lockfile/i,
  /\borchestrator_eval_decide\b/i,
  /\bx-console-token\b/i,
  // Error: 后跟随堆栈帧行（换行 + 可选空白 + at ）
  /\bError:[\s\S]*\n\s+at\s+/,
];

/**
 * 检测文本是否包含不应外泄的内部报错 / 堆栈。
 * @param {unknown} text
 * @returns {string|null} 命中返回 'dsh-internal-error-leak'；否则返回 null
 */
export function detectInternalLeakReason(text) {
  if (typeof text !== 'string') return null;
  if (!text) return null;

  for (const pattern of INTERNAL_LEAK_PATTERNS) {
    if (pattern.test(text)) return 'dsh-internal-error-leak';
  }
  return null;
}
