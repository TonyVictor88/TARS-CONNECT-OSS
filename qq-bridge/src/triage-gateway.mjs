import { URL } from 'node:url';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MEMORY_CUE_RE = /(还记得|上次|之前说|约定|记一下|忘了吗|去年|上个月)/i;
const FACT_VERIFY_RE = /(最新|官网|真的吗|多少钱|价格|几点|天气|版本|发布了吗|查一下|搜一下)/i;
const SHORT_CHATTER_RE = /^[\p{P}\p{S}\s哈呵嗯哦啊呀呢吧~]+$/u;

export function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return LOOPBACK_HOSTS.has(u.hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}

export function classifyInboundTriage(evt, opts = {}) {
  const text = String(evt?.text || '').trim();
  const isOwnerDirect = Boolean(evt?.isOwner) && (evt?.roomType === 'owner_private' || evt?.roomType === 'owner_console');
  const needsMemory = MEMORY_CUE_RE.test(text);
  const needsWebFact = FACT_VERIFY_RE.test(text);

  if (needsMemory || needsWebFact) {
    return {
      tier: 'VERIFY_FIRST',
      reason: needsMemory && needsWebFact ? 'memory_and_web' : needsMemory ? 'memory_cue' : 'fact_cue',
      needMemoryLookup: needsMemory,
      needWebLookup: needsWebFact,
      debounceMs: 0,
    };
  }
  if (isOwnerDirect) {
    return { tier: 'FAST_DIRECT', reason: 'owner_direct', needMemoryLookup: false, needWebLookup: false, debounceMs: 0 };
  }
  const isGroup = evt?.roomType === 'group';
  const mentioned = Boolean(evt?.mentionedBot);
  if (isGroup && !mentioned && (text.length <= 12 || SHORT_CHATTER_RE.test(text))) {
    return { tier: 'THINK_ONE_MORE', reason: 'group_burst_or_ambient', needMemoryLookup: false, needWebLookup: false, debounceMs: opts.debounceMs ?? 1800 };
  }
  return { tier: 'FAST_DIRECT', reason: mentioned ? 'explicit_mention' : 'direct_query', needMemoryLookup: false, needWebLookup: false, debounceMs: 0 };
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    t.unref?.();
    Promise.resolve(promise).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export async function gatherVerifyFirstContext(evt, decision, deps = {}) {
  const result = { memoryHits: [], webSnippets: [], degraded: false };
  const tasks = [];

  if (decision.needMemoryLookup && typeof deps.queryMemory === 'function') {
    tasks.push(
      withTimeout(
        deps.queryMemory({
          query: evt.text,
          caller: { channel: evt.channel || 'qq', roomType: evt.roomType || 'public', groupId: evt.groupId, isOwner: Boolean(evt.isOwner) },
          topK: 5,
        }),
        deps.memoryTimeoutMs ?? 800,
      ).then((hits) => { if (Array.isArray(hits)) result.memoryHits = hits.slice(0, 5); })
        .catch(() => { result.degraded = true; }),
    );
  }
  if (decision.needWebLookup && typeof deps.readOnlyWebVerify === 'function') {
    tasks.push(
      withTimeout(deps.readOnlyWebVerify(evt.text), deps.webTimeoutMs ?? 2500)
        .then((snippets) => { if (Array.isArray(snippets)) result.webSnippets = snippets.slice(0, 3); })
        .catch(() => { result.degraded = true; }),
    );
  }
  await Promise.all(tasks);
  return result;
}

export function createBurstDebouncer({ windowMs = 1800, maxBatch = 5, onFlush }) {
  const buckets = new Map();
  function flush(roomKey) {
    const bucket = buckets.get(roomKey);
    if (!bucket) return;
    if (bucket.timer) clearTimeout(bucket.timer);
    buckets.delete(roomKey);
    if (bucket.items.length > 0) onFlush(roomKey, bucket.items);
  }
  function push(roomKey, evt) {
    let bucket = buckets.get(roomKey);
    if (!bucket) { bucket = { items: [], timer: null }; buckets.set(roomKey, bucket); }
    bucket.items.push(evt);
    if (bucket.items.length >= maxBatch) { flush(roomKey); return; }
    if (bucket.timer) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => flush(roomKey), windowMs);
    bucket.timer.unref?.();
  }
  return { push, flush, pendingCount: () => buckets.size };
}
