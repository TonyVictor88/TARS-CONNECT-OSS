// 来源：whalelife (https://github.com/iinukami/whalelife) @ 5b762f2
//        whalelife-plugin-autonomy (https://github.com/iinukami/whalelife-plugin-autonomy) @ 3618867
//        whalelife-plugin-bilibili (https://github.com/iinukami/whalelife-plugin-bilibili)
// 原作者：Copyright (c) 2026 iinukami and contributors
// 许可：AGPL-3.0-only（另受 LICENSE-ADDITIONAL 第 7(b)/7(c) 条约束：保留署名/项目名/仓库地址，
//       不得歪曲来源或冒认原创，修改版须标明区别）
// 上游逐字片段与逐条改动记录：
//   ./core/document-store.mjs 为本项目净室重写的 MIT 实现（无 AGPL 源码来源）。
//   plugin-autonomy-3618867（以下 Intents / 校验函数仍保留 AGPL-3.0-only 归属说明）。
//   whalelife-plugin-bilibili 未随附 vendor 源码：本文件只按其公开只读接口语义
//   自行实现 fetchBilibiliContext（B 站公开 view/reply/player-v2），未复制上游代码。
//
// 本文件是 TARS/VIVIAN 侧的**适配层**（非上游原文）：把文档存储与意图子集接成
// 按需 MCP 工具组。只接当前能用的部分，逐项说明见下：
//   ✅ ./core/document-store.mjs —— MIT 净室实现（read/save 带 revision 乐观并发）。
//   ✅ plugin-autonomy 的 Intents 意图 CRUD + requestId 幂等回执 —— 接入可行子集。
//   ❌ plugin-autonomy 的调度节拍/优先级/自唤醒（runtime.ts）—— 依赖宿主
//      enqueueTransient/planCheck，桥无对应契约，不接。
//   ❌ plugin-autonomy 的 web.ts UI —— 上游悬空 import，本就未随附，不接。
//   ⚠️ 上游 recordExperience 经历落盘 outbox —— 桥无此接口；适配为把经历 append
//      到同一份会话文档的 experiences 数组（本地持久化 outbox），语义等价、无宿主依赖。
// 本文件仅本地自用；若对外提供服务或把含本文件的仓库公开/交付他人，须按 AGPL
// 提供 Corresponding Source 并保留上述署名（当前未触发 §13 远程源码义务）。

import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DocumentStore } from './core/document-store.mjs'
import { validateMemoryWrite, createSnapshotManager } from './memory-write-gate.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const OWNER = 'vivian-whalelife'

const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const safeSessionId = (raw) => 's_' + createHash('sha256').update(String(raw ?? 'default')).digest('hex').slice(0, 24)

/**
 * 决定「这次要读写哪个会话的中断文档」——**唯一**一处口径，MCP 与桥都调它。
 *
 * 为什么需要（2026-11-22 W-WL-A 实测的 bug）：桥写入中断记录时用 `session = key`
 * （= `private:<ownerQQ>`），而 MCP 旧默认是 `'default'` ⇒ 存进 s_<hash(default)> 的
 * 文档、读也从 default 读 ⇒ 主人问「你刚才没说完」时永远 `found:false`。
 * 优先级：显式 key > 显式 session > 当前活跃 watchKey（陪看用的就是它） > ownerKey > default。
 */
export function resolveInterruptionKey({ session, key, activeWatchKey, ownerKey } = {}) {
  const first = (value) => (typeof value === 'string' ? value.trim() : '')
  return first(key) || first(session) || first(activeWatchKey) || first(ownerKey) || 'default'
}


// 以下三个校验函数移植自 plugin-autonomy/src/storage.ts（L13-22），仅去 TS 类型标注。
function text(value, name, max = 300) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > max)
    throw Error(`${name}须为1–${max}字`)
  return value.trim()
}
function iso(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value)))
    throw Error('时间必须是带时区的 ISO 日期时间')
  return new Date(value).toISOString()
}

const REQUIRED = {
  list: [],
  remember: ['requestId', 'kind', 'text', 'source', 'evidence'],
  revise: ['requestId', 'intentId', 'version', 'kind', 'text', 'source', 'evidence'],
  complete: ['requestId', 'intentId', 'version', 'reason', 'evidence'],
  abandon: ['requestId', 'intentId', 'version', 'reason', 'evidence'],
}

function validateArguments(args) {
  const input = args && typeof args === 'object' ? args : {}
  const action = String(input.action)
  if (!Object.hasOwn(REQUIRED, action))
    throw Error('action 必须为 list / remember / revise / complete / abandon')
  const missing = REQUIRED[action].filter(
    (k) => input[k] === undefined || input[k] === null || (typeof input[k] === 'string' && !input[k].trim())
  )
  if (missing.length) throw Error(`${action} 缺少必填参数：${missing.join(', ')}；本次操作未写入。`)
  const ending = action === 'complete' || action === 'abandon'
  for (const [key, max] of Object.entries({
    requestId: 100, intentId: 100, text: 300, evidence: ending ? 140 : 200, reason: 140,
  })) {
    if (!REQUIRED[action].includes(key)) continue
    try { text(input[key], key, max) }
    catch { throw Error(`${key} 必须是 1–${max} 字的非空字符串；请修改 ${key} 字段。`) }
  }
  if (REQUIRED[action].includes('version') &&
      (!Number.isSafeInteger(input.version) || Number(input.version) < 1))
    throw Error('version 必须是 list 返回的正整数版本号')
  if (action === 'remember' || action === 'revise') {
    if (!['thought', 'agreement'].includes(String(input.kind)))
      throw Error('kind 必须为 thought 或 agreement')
    if (!['self', 'conversation'].includes(String(input.source)))
      throw Error('source 必须为 self 或 conversation')
  }
  return action
}

const emptyDoc = () => ({ schema: 1, items: [], pending: [], receipts: [], experiences: [] })

function validate(d) {
  if (!d || d.schema !== 1 || !Array.isArray(d.items) || !Array.isArray(d.pending) ||
      !Array.isArray(d.receipts) || (d.experiences && !Array.isArray(d.experiences)))
    throw Error('意图文档版本或结构不受支持；原数据保留')
  for (const i of d.items) {
    if (!i.id || !Number.isSafeInteger(i.version) || !['thought', 'agreement'].includes(i.kind) ||
        !['open', 'settling'].includes(i.state))
      throw Error('意图文档损坏；原数据保留')
    text(i.text, '意图'); iso(i.createdAt); iso(i.updatedAt); iso(i.preferredAt); iso(i.dueAt)
    if (i.kind === 'thought' && i.dueAt) throw Error('普通念头不能带强制唤起时间')
  }
  return d
}

// 发送中断「还没结单」判定：未下决定，或下了 defer（暂缓，仍算待处理）。
const interruptionOpen = (i) => i.decision === null || i.decision === 'defer'

function find(data, args) {
  const item = data.items.find((i) => i.id === args.intentId)
  if (!item || item.state !== 'open') throw Error('意图不存在或正在记录结束结果，请重新读取')
  if (args.version !== item.version) throw Error('意图已经变更，请重新读取后再决定')
  return item
}

export function resolveDataRoot() {
  const fromConfig = (() => {
    try {
      const text0 = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')
      const cfg = JSON.parse(text0.charCodeAt(0) === 0xFEFF ? text0.slice(1) : text0)
      const value = cfg?.socialV2?.whalelife?.dataRoot
      return typeof value === 'string' && value.trim() ? path.resolve(ROOT, value) : null
    } catch { return null }
  })()
  return fromConfig ?? path.join(ROOT, 'state', 'whalelife')
}

let adapter = null
export function getWhalelifeAdapter() {
  if (!adapter) adapter = new WhalelifeAdapter(resolveDataRoot())
  return adapter
}

export class WhalelifeAdapter {
  constructor(root) {
    this.root = root
    this.stores = new Map()
    // 与上游 Documents.serial 同口径的**独立**串行队列：必须与 DocumentStore 内部的
    // serial 分开，否则「在 serial 回调里再调 store.save（内部又排进同一条队列）」会
    // 自锁死（2026-11-18 冒烟测试实测撞到，已按上游双队列结构修正）。
    this.queues = new Map()
    this.snapshots = createSnapshotManager(path.join(root, '_snapshots'), { maxKeep: 20 })
  }

  #intentDocPath(session, key = 'intents') {
    const id = safeSessionId(session)
    return path.join(this.root, 'sessions', id, 'extensions', createHash('sha256').update(OWNER).digest('hex').slice(0, 20), 'documents', `${key}.json`)
  }

  listSnapshots(label = '') {
    return this.snapshots.listSnapshots(label)
  }

  restoreSnapshot(session, key, snapshotName) {
    const target = this.#intentDocPath(session, text(key, '文档 key', 64))
    return this.snapshots.restoreSnapshot(target, snapshotName)
  }

  #serial(session, work) {
    const prev = this.queues.get(session) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(work)
    this.queues.set(session, next)
    void next.finally(() => { if (this.queues.get(session) === next) this.queues.delete(session) }).catch(() => {})
    return next
  }

  #store(session) {
    const id = safeSessionId(session)
    let store = this.stores.get(id)
    if (!store) {
      store = new DocumentStore(this.root, OWNER)
      this.stores.set(id, store)
    }
    return { store, id }
  }

  // ── core/document-store（MIT 净室实现）：透明的带版本号 JSON 读-改-写 ──────
  async docRead(session, key) {
    const { store, id } = this.#store(session)
    const safeKey = text(key, '文档 key', 64)
    const snap = await store.read(id, safeKey)
    return { revision: snap.revision, data: snap.data, found: snap.revision !== null }
  }

  async docSave(session, key, revision, data) {
    const { store, id } = this.#store(session)
    text(key, '文档 key', 64)
    if (revision !== null && (typeof revision !== 'string' || revision.length === 0))
      throw Error('保存文档必须携带读取时的 revision，新文档使用 null')
    return store.save(id, { key, revision, data })
  }

  // ── plugin-autonomy 可行子集：意图 CRUD + 幂等回执 ────────────────────────
  async #readIntents(store, id) {
    const snap = await store.read(id, 'intents')
    return { revision: snap.revision, data: validate(snap.data ?? emptyDoc()) }
  }

  // 本地 outbox：把 pending 经历落到同一份文档的 experiences 里（替代宿主 recordExperience）
  async #settle(store, id) {
    let snap = await this.#readIntents(store, id)
    while (snap.data.pending.length) {
      const pending = snap.data.pending[0]
      snap.data.experiences = snap.data.experiences ?? []
      snap.data.experiences.push(pending.experience)
      if (snap.data.experiences.length > 500) snap.data.experiences.splice(0, snap.data.experiences.length - 500)
      snap.data.items = snap.data.items.filter((i) => i.id !== pending.intentId)
      snap.data.pending.shift()
      snap = { revision: (await store.save(id, { key: 'intents', revision: snap.revision, data: snap.data })).revision, data: snap.data }
    }
  }

  async intentChange(session, args) {
    const action = validateArguments(args)
    const { store, id } = this.#store(session)
    if (action === 'list') {
      const { data } = await this.#readIntents(store, id)
      return { items: structuredClone(data.items), experiences: data.experiences ?? [] }
    }

    const input = args
    const key = text(input.requestId, '本次操作ID', 100)
    const hash = digest(input)

    const result = await this.#serial(session, async () => {
      // 先落地上一轮结束记录的 outbox，再接受本次变更（避免 pending 无限堆积）。
      await this.#settle(store, id)
      let snap = await this.#readIntents(store, id)
      const data = snap.data
      const receipt = data.receipts.find((r) => r.key === key)
      if (receipt) {
        if (receipt.hash !== hash) throw Error('同一操作ID不能用于不同内容')
        return receipt.result
      }
      const at = new Date().toISOString()
      let result
      if (action === 'remember' || action === 'revise') {
        const kind = input.kind, source = input.source
        if (kind !== 'thought' && kind !== 'agreement') throw Error('意图类型须为 thought 或 agreement')
        if (source !== 'self' && source !== 'conversation') throw Error('请注明意图来自自身还是交流')
        const evidence = text(input.evidence, '形成依据', 200)
        if (kind === 'agreement' && source !== 'conversation')
          throw Error('与他人的约定须有交流依据，普通念头不能自动变成约定')
        const dueAt = iso(input.dueAt), preferredAt = iso(input.preferredAt)
        if (dueAt && kind !== 'agreement') throw Error('只有明确时间约定才能设置强制唤起时间，普通打算请用 preferredAt')
        const content = text(input.text, '意图')
        const check = validateMemoryWrite({
          kind: kind === 'agreement' ? 'agreement' : 'experience',
          text: content,
          source,
          evidence,
          existingTexts: action === 'remember' ? data.items.map((i) => i.text) : [],
          maxChars: 300,
        })
        if (!check.ok) {
          throw Error(`记忆写入被拒（${check.layer}/${check.error}）：${check.reason}`)
        }
        let item
        if (action === 'remember') {
          item = { id: randomUUID(), version: 1, createdAt: at, updatedAt: at, state: 'open',
                   text: content, kind, source, evidence, preferredAt, dueAt }
          data.items.push(item)
        } else {
          item = find(data, input)
          Object.assign(item, { text: content, kind, source, evidence, preferredAt, dueAt,
                                version: item.version + 1, updatedAt: at })
        }
        result = { intent: structuredClone(item) }
      } else {
        const item = find(data, input)
        const reason = text(input.reason, '结果及原因', 140)
        const evidence = text(input.evidence, action === 'complete' ? '实际结果依据' : '放弃依据', 140)
        item.state = 'settling'; item.updatedAt = at; item.version++
        const label = action === 'complete' ? '完成意图' : '明确放弃意图'
        const summary = `${label}：${item.text}\n结果及原因：${reason}\n依据：${evidence}`
        data.pending.push({ intentId: item.id, experience: {
          event_id: `intent:${item.id}:${key}`, outcome: 'succeeded',
          text: [...summary].slice(0, 500).join(''), occurred_at: at,
          origin: { platform: '自主性', action: label },
        } })
        result = { id: item.id, result: action, pendingRecord: true,
          ...(item.kind === 'agreement' && action === 'abandon'
            ? { informCounterparty: '还须通过实际交流向对方解释原因；记录此决定不代表已经告知。' } : {}) }
      }
      // 回执在落盘前统一归一为「已落定」态：#settle() 紧接着就会把本次结束记录写进
      // outbox，对外（含同一 requestId 重试时读回的回执）恒为 pendingRecord:false。
      // 旧逻辑把 pendingRecord:true 存进回执、只在返回时改 false，重试会读到过期值。
      const settledResult = result && typeof result === 'object' && 'pendingRecord' in result
        ? { ...result, pendingRecord: false } : result
      data.receipts.push({ key, hash, result: settledResult })
      if (data.receipts.length > 200) data.receipts.splice(0, data.receipts.length - 200)
      if (Buffer.byteLength(JSON.stringify(data), 'utf8') > 245000)
        throw Error('会话文档接近容量上限，请先处理已有事项；原数据已保留')
      try { this.snapshots.snapshotFile(this.#intentDocPath(session, 'intents'), 'intents') } catch {}
      await store.save(id, { key: 'intents', revision: snap.revision, data })
      return settledResult
    })
    // 本次结束记录紧接着落 outbox（回执已按已落定态归一，见上）。
    await this.#settle(store, id)
    return result
  }

  // ── QQ 分段发送中断（qq-interruptions 会话文档，保留最近 10 条）───────────
  // 桥侧只在「主人私聊多段发送中途失败」时记一笔；读改写走本类独立串行队列，
  // 与 intentChange 共用同一条 session 队列，天然互斥，不会与 DocumentStore 自锁。
  async #editInterruptions(session, work) {
    const { store, id } = this.#store(session)
    return this.#serial(session, async () => {
      const maxAttempts = 6
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const snap = await store.read(id, 'qq-interruptions')
        const data = snap.data && snap.data.schema === 1 && Array.isArray(snap.data.items)
          ? snap.data
          : { schema: 1, items: [] }
        const out = await work(data)
        if (!out || !out.changed) return out ? out.value : undefined
        if (data.items.length > 10) data.items = data.items.slice(-10)
        try {
          await store.save(id, { key: 'qq-interruptions', revision: snap.revision, data })
          return out.value
        } catch (err) {
          const isConflict = err instanceof Error && err.message.includes('版本冲突')
          if (!isConflict || attempt === maxAttempts) throw err
        }
      }
    })
  }

  /** 记一笔发送中断。key 是会话 key（private:QQ号 / group:群号）。 */
  async recordInterruption(session, args = {}) {
    const key = text(args.key, '会话 key', 200)
    const totalSegments = Number(args.totalSegments)
    const sentSegments = Number(args.sentSegments)
    if (!Number.isSafeInteger(totalSegments) || totalSegments < 1)
      throw Error('totalSegments 必须是正整数（这一轮一共要发几段）')
    if (!Number.isSafeInteger(sentSegments) || sentSegments < 0 || sentSegments > totalSegments)
      throw Error('sentSegments 必须是 0 到 totalSegments 之间的整数')
    const unsentText = String(args.unsentText ?? '').slice(0, 500)
    const at = new Date().toISOString()
    const item = {
      id: randomUUID(), key, totalSegments, sentSegments, unsentText,
      recordedAt: at, checkedAt: null, decision: null, reason: '',
    }
    const newId = await this.#editInterruptions(session, (data) => {
      data.items.push(item)
      return { changed: true, value: item.id }
    })
    return { ok: true, id: newId, interruption: structuredClone(item) }
  }

  /** 读最近一条未结单（decision 为 null 或 defer）的中断，并把 checkedAt 写回。 */
  async getInterruption(session, args = {}) {
    const key = text(args.key, '会话 key', 200)
    return this.#editInterruptions(session, (data) => {
      const item = [...data.items].reverse().find((i) => i.key === key && interruptionOpen(i))
      if (!item) return { changed: false, value: { ok: true, found: false, interruption: null } }
      item.checkedAt = new Date().toISOString()
      return { changed: true, value: { ok: true, found: true, interruption: structuredClone(item) } }
    })
  }

  /**
   * 只读窥视：与 getInterruption 读同一份文档，但**绝不写回 checkedAt**。
   * 用途：桥在唤醒/注入摘要时要把「还没说完」告诉她，这是纯读——写 checkedAt 会让
   * 「已查」状态被系统动作污染，主人之后再 get 就看不出她到底知不知道。
   * key 支持 (session, 'private:xxx') 或 (session, { key }) 两种调用形态。
   */
  async peekInterruption(session, args = {}) {
    const rawKey = typeof args === 'string' ? args : args?.key
    const key = text(rawKey, '会话 key', 200)
    return this.#editInterruptions(session, (data) => {
      const item = [...data.items].reverse().find((i) => i.key === key && interruptionOpen(i))
      return {
        changed: false,
        value: { ok: true, found: Boolean(item), interruption: item ? structuredClone(item) : null }
      }
    })
  }

  /**
   * 对最近一条未结单中断下决定：continue 继续发剩余 / defer 暂缓 / abandon 放弃。
   * 两种寻址都认：{ id, action }（按记录 id，MCP 回传用）或 { key, decision }（按会话取最近一条）。
   * continue 时必须把**剩余的原文**一起返回（unsentText / partIndex / totalParts）——
   * 只改标记而不给原文，调用方就"续发"不出任何东西（2026-11-22 实测 bug）。
   */
  async decideInterruption(session, args = {}) {
    const byId = String(args.id ?? '').trim()
    const key = byId ? '' : text(args.key, '会话 key', 200)
    const decision = String(args.action ?? args.decision ?? '')
    if (!['continue', 'defer', 'abandon'].includes(decision))
      throw Error('decision 必须是 continue / defer / abandon')
    const reason = String(args.reason ?? '').slice(0, 140)
    return this.#editInterruptions(session, (data) => {
      const item = byId
        ? data.items.find((i) => i.id === byId)
        : [...data.items].reverse().find((i) => i.key === key && interruptionOpen(i))
      if (!item) throw Error('没有找到这条会话里待处理的发送中断记录')
      if (!byId && !interruptionOpen(item)) throw Error('这条中断已经结单（continue/abandon），不能再决定')
      item.decision = decision
      item.reason = reason
      item.checkedAt = new Date().toISOString()
      const interruption = structuredClone(item)
      const continued = decision === 'continue'
      return {
        changed: true,
        value: {
          ok: true,
          interruption,
          // 续发所需的最小事实：只在 continue 时给出，且原文为空就明说没得续。
          ...(continued ? {
            unsentText: String(interruption.unsentText ?? ''),
            partIndex: Number(interruption.sentSegments) + 1,
            totalParts: Number(interruption.totalSegments),
            canResend: Boolean(String(interruption.unsentText ?? '').trim())
          } : {})
        }
      }
    })
  }

  // ── B 站视频上下文（whalelife-plugin-bilibili 语义的只读子集）─────────────
  // 只打三个公开只读接口，8 秒超时，任一失败降级为对应字段空值，绝不抛给调用方。
  async fetchBilibiliContext(args = {}) {
    const raw = String(args.bvidOrUrl ?? '').trim()
    const m = raw.match(/BV[0-9A-Za-z]{8,14}/)
    if (!m) return { ok: false, bvid: null, error: '无效的 BV 号或 B 站链接' }
    const bvid = m[0]
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) WhaleLife-TARS-Adapter/1.0'
    const getData = async (url) => {
      try {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(8000),
          headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
        })
        if (!res.ok) return null
        const body = await res.json()
        return body && body.code === 0 ? body.data ?? null : null
      } catch { return null }
    }
    const view = await getData(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`)
    if (!view) return { ok: false, bvid, error: 'B 站公开接口没有返回可用数据（视频不存在或被限流）' }
    const aid = Number(view.aid) || 0
    const pages = Array.isArray(view.pages)
      ? view.pages.map((p) => ({ cid: p.cid, page: p.page, part: String(p.part ?? ''), durationSec: Number(p.duration) || 0 }))
      : []
    const cid = pages.length ? pages[0].cid : null
    let topReplies = []
    if (aid) {
      const reply = await getData(`https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=2&ps=5`)
      const list = Array.isArray(reply?.replies) ? reply.replies : []
      topReplies = list.slice(0, 5).map((r) => ({
        uname: String(r?.member?.uname ?? ''),
        like: Number(r?.like) || 0,
        text: String(r?.content?.message ?? '').slice(0, 120),
      }))
    }
    let subtitles = []
    if (aid && cid) {
      const player = await getData(`https://api.bilibili.com/x/player/v2?aid=${aid}&cid=${cid}`)
      const subs = Array.isArray(player?.subtitle?.subtitles) ? player.subtitle.subtitles : []
      subtitles = subs.map((s) => ({
        lan: String(s?.lan ?? ''),
        lanDoc: String(s?.lan_doc ?? ''),
        url: String(s?.subtitle_url ?? ''),
      }))
    }
    return {
      ok: true, bvid,
      title: String(view.title ?? ''),
      owner: String(view.owner?.name ?? ''),
      desc: String(view.desc ?? '').slice(0, 500),
      durationSec: Number(view.duration) || 0,
      pages, subtitles, topReplies,
      note: '只读公开接口；字幕仅返回元信息清单，正文需按 url 另行获取（需带 Referer）',
    }
  }
}
