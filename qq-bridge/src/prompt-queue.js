// Limit retained prompt text and media, without copying buffers or serializing base64.
// This is a payload budget, not a measurement of V8 heap usage.
function payloadBytes(value, seen = new Set()) {
  if (typeof value === 'string') return Buffer.byteLength(value);
  if (!value || typeof value !== 'object' || seen.has(value)) return 0;
  seen.add(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value.byteLength;
  let n = 0;
  for (const v of Object.values(value)) n += payloadBytes(v, seen);
  return n;
}

export function createPromptQueue({
  deliver, priority, now = Date.now, perKey = 50, total = 500, maxBytes = 64 * 1024 * 1024,
}) {
  const queues = new Map();
  const retained = new Set(); // includes running deliveries detached by reset until they settle
  let bytes = 0, rejected = 0, nextId = 0;

  function release(item) {
    if (retained.delete(item)) bytes -= item.bytes;
  }

  async function processQueue(key, entry) {
    if (entry.running) return;
    entry.running = true;
    try {
      while (queues.get(key) === entry && entry.queue.length) {
        const item = entry.queue.shift();
        item.running = true;
        entry.activeOriginKey = String(item.opts.originKey || key);
        entry.activeWakeReason = String(item.opts.wakeReason || '');
        try {
          item.resolve(await deliver(item.opts.originKey || key, item.promptText, item.opts));
        } catch (error) {
          item.reject(error);
        } finally {
          release(item);
        }
      }
    } finally {
      entry.running = false;
      entry.activeOriginKey = '';
      entry.activeWakeReason = '';
      if (queues.get(key) === entry) queues.delete(key);
    }
  }

  // Synchronous admission lets HTTP callers distinguish a refusal from a later DSH failure.
  function enqueue(key, promptText, opts = {}) {
    let entry = queues.get(key);
    const size = payloadBytes(promptText) + payloadBytes(opts.media);
    if (retained.size >= total || bytes + size > maxBytes ||
        (entry && entry.queue.length + Number(entry.running) >= perKey)) {
      rejected++;
      throw Object.assign(new Error('提示队列已满，未接收本次投递，请稍后重试'), {
        code: 'PROMPT_QUEUE_FULL', statusCode: 429, retryable: true,
      });
    }
    if (!entry) {
      entry = { id: ++nextId, queue: [], running: false, activeOriginKey: '', activeWakeReason: '' };
      queues.set(key, entry);
    }
    return new Promise((resolve, reject) => {
      const item = { id: entry.id, promptText, opts, resolve, reject, bytes: size, at: now(), running: false };
      const idx = priority(opts) ? entry.queue.findIndex(other => !priority(other.opts)) : -1;
      if (idx < 0) entry.queue.push(item);
      else entry.queue.splice(idx, 0, item);
      bytes += size;
      retained.add(item);
      void processQueue(key, entry);
    });
  }

  function drain(key, reason) {
    const entry = queues.get(key);
    if (!entry) return;
    queues.delete(key);
    for (const item of entry.queue.splice(0)) {
      release(item);
      item.reject(new Error(reason));
    }
  }

  function snapshot() {
    const groups = new Map();
    const timestamp = now();
    const counts = { waiting: 0, running: 0, bytes: 0, oldestWaitMs: 0 };
    const result = { ...counts, rejected, perKey, total, maxBytes };
    for (const item of retained) {
      if (!groups.has(item.id)) groups.set(item.id, { ...counts, id: item.id });
      for (const record of [result, groups.get(item.id)]) {
        record.bytes += item.bytes;
        if (item.running) record.running++;
        else {
          record.waiting++;
          record.oldestWaitMs = Math.max(record.oldestWaitMs, timestamp - item.at);
        }
      }
    }
    return { ...result, byQueue: [...groups.values()] };
  }
  return {
    get: key => queues.get(key), enqueue, drain, snapshot,
    drainAll(reason) { for (const key of queues.keys()) drain(key, reason); },
  };
}
