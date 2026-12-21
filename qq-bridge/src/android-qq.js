// 安卓端发 QQ 消息的**出站队列**（桥侧那一半）。
//
// 为什么需要它：本仓库发 QQ 消息原本只走 SnowLuma（Windows 原生模块），手机装不了。
// 手机端走 AutoX.js 无障碍：桥不直接发，只把「要发的东西」放进队列，手机上的 AutoX
// 脚本轮询取走、在 QQ 界面里打字点发送，再回执（ack / fail）。于是这边只需要保证三件事：
//
// 1. **不丢**：每条在队列里直到被 ack 或被判定放弃（fail 三次进 dead）。
// 2. **重启还在**：状态落 `state/android-qq-outbox.json`，原子写（tmp + rename），
//    进程随时被杀都不会写出半截 JSON。
// 3. **永不把桥拖死**：任何读写/解析失败都只记日志，绝不向调用方抛错。
//
// W35 起本队列从「只发 QQ」升级为**通用通讯出站队列**（qq / wechat / sms / system_notif）：
//   - 旧格式（queueId / kind / targetId / text）100% 向后兼容，读回时缺省 channel='qq'、replyMode='queue'；
//   - 新增可选 channel / targetKey（微信号、会话名、手机号等字符串会标）/ replyMode（queue | remote_input | ui_driver）；
//   - 落盘格式、原子写（.tmp + renameWithRetry）、上限与零抛错铁律均不变。
//
// 队列是有界内存态：pending 上限 50（满了丢最旧的，并留痕），dead 上限 20。
// 上限的存在意义是「AutoX 挂了也不会把磁盘/内存撑爆」，不是省空间。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 排队上限：超过就丢最旧的一条。 */
const MAX_PENDING = 50;
/** dead 保留上限：只用于事后排查，不需要无限长。 */
const MAX_DEAD = 20;
/** 单条文本上限（AutoX 在输入框里逐字输入，过长既慢又容易失败）。 */
const MAX_TEXT = 2000;
/** 同一 queueId 失败到这个次数就放弃，避免一条坏消息无限重试。 */
const MAX_ATTEMPTS = 3;

const KIND_PRIVATE = 'private';
const KIND_GROUP = 'group';

/** 通用通讯渠道（W35）：qq 为默认且向后兼容；其余按通知来源/配置显式指定。 */
export const COMM_CHANNELS_ANDROID = Object.freeze(['qq', 'wechat', 'sms', 'system_notif']);
/** 出站回复模式：queue=排进 AutoX 队列原地打字；remote_input=通知栏 RemoteInput 直回；ui_driver=通用界面操作。 */
export const COMM_REPLY_MODES = Object.freeze(['queue', 'remote_input', 'ui_driver']);
/** targetKey 上限（微信号 / 会话名 / 手机号这类字符串会标，不是 QQ 数字号）。 */
const TARGET_KEY_MAX = 80;

function pickChannel(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return COMM_CHANNELS_ANDROID.includes(s) ? s : '';
}

function pickReplyMode(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return COMM_REPLY_MODES.includes(s) ? s : '';
}

/** rename 在 Windows 上偶发 EPERM/EBUSY（杀软/索引器短暂占用），重试几次再放弃。 */
function renameWithRetry(from, to, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

/** 校验并规范化一条队列项；不合格返回 null（读到脏数据时直接丢弃，而不是带着坏字段跑）。 */
function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const queueId = typeof raw.queueId === 'string' ? raw.queueId.trim() : '';
  if (!queueId) return null;
  const kind = raw.kind === KIND_PRIVATE || raw.kind === KIND_GROUP ? raw.kind : '';
  if (!kind) return null;
  const targetId = Number(raw.targetId);
  if (!Number.isInteger(targetId) || targetId <= 0) return null;
  const text = typeof raw.text === 'string' ? raw.text : '';
  if (!text.trim()) return null;
  const createdAt = Number(raw.createdAt);
  const attempts = Number(raw.attempts);
  const channel = pickChannel(raw.channel) || 'qq';
  const replyMode = pickReplyMode(raw.replyMode) || 'queue';
  const targetKey = typeof raw.targetKey === 'string' ? raw.targetKey.trim().slice(0, TARGET_KEY_MAX) : '';
  return {
    queueId,
    kind,
    targetId,
    name: typeof raw.name === 'string' ? raw.name : '',
    text,
    channel,
    targetKey,
    replyMode,
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    attempts: Number.isInteger(attempts) && attempts > 0 ? attempts : 0
  };
}

/**
 * 创建出站队列。
 * @param {object} options
 * @param {object} options.cfg - 桥的配置对象，读 `cfg.androidQq.enabled`。
 * @param {string} options.stateDir - 状态目录（由调用方给，不由本模块拼接用户输入）。
 * @param {(line: string) => void} [options.log] - 单字符串日志函数。
 */
export function createAndroidQq({ cfg, stateDir, log } = {}) {
  const enabled = cfg?.androidQq?.enabled === true;
  const logLine = typeof log === 'function' ? log : () => {};
  const stateFile = stateDir ? path.join(String(stateDir), 'android-qq-outbox.json') : '';

  /** @type {{queueId:string,kind:string,targetId:number,name:string,text:string,createdAt:number,attempts:number}[]} */
  let pending = [];
  let dead = [];
  let sentCount = 0;

  /** 原子写：先写唯一临时文件再 rename，中途被杀也只会留下垃圾 tmp，不会写坏正本。 */
  function persist() {
    if (!stateFile) return;
    const payload = { version: 1, pending, dead, sentCount };
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      renameWithRetry(tmp, stateFile);
    } catch (error) {
      // 写失败不能打断发送链路：内存里的队列仍然有效，下一次变更会再试。
      try { fs.unlinkSync(tmp); } catch {}
      logLine(`[android-qq] 状态写入失败：${error?.message ?? error}`);
    }
  }

  /** 启动读回。文件缺失/损坏/版本不认识都按空队列处理，只记日志。 */
  function load() {
    if (!stateFile) return;
    let text;
    try {
      text = fs.readFileSync(stateFile, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') logLine(`[android-qq] 读取状态失败，按空队列启动：${error?.message ?? error}`);
      return;
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      logLine(`[android-qq] 状态文件损坏，按空队列启动：${error?.message ?? error}`);
      return;
    }
    if (!raw || typeof raw !== 'object' || raw.version !== 1) {
      logLine('[android-qq] 状态文件版本不认识，按空队列启动');
      return;
    }
    pending = (Array.isArray(raw.pending) ? raw.pending : []).map(normalizeItem).filter(Boolean);
    dead = (Array.isArray(raw.dead) ? raw.dead : []).map(normalizeItem).filter(Boolean);
    const sent = Number(raw.sentCount);
    sentCount = Number.isInteger(sent) && sent > 0 ? sent : 0;
    // 文件可能被手工编辑过，读回时也守住上限。
    if (pending.length > MAX_PENDING) pending = pending.slice(pending.length - MAX_PENDING);
    if (dead.length > MAX_DEAD) dead = dead.slice(dead.length - MAX_DEAD);
  }

  /** 对外只交浅拷贝，避免调用方改到内存态（AutoX 那边拿到的是纯数据）。 */
  function cloneItem(item) {
    return { ...item };
  }

  function findPendingIndex(queueId) {
    const key = typeof queueId === 'string' ? queueId.trim() : '';
    if (!key) return -1;
    return pending.findIndex((item) => item.queueId === key);
  }

  load();

  return {
    enabled,

    /**
     * 入队一条待发消息。
     * @param {{kind:'private'|'group', id:number|string, name?:string, text:string,
     *   channel?:'qq'|'wechat'|'sms'|'system_notif', targetKey?:string,
     *   replyMode?:'queue'|'remote_input'|'ui_driver'}} input
     * @returns {{ok:true, item:object} | {ok:false, error:string}}
     */
    enqueue(input = {}) {
      if (!enabled) return { ok: false, error: 'android-qq 未启用' };

      const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
      if (kind !== KIND_PRIVATE && kind !== KIND_GROUP) {
        return { ok: false, error: "kind 只能是 'private' 或 'group'" };
      }
      const targetId = Number(input.id);
      if (!Number.isInteger(targetId) || targetId <= 0) {
        return { ok: false, error: 'id 必须是正整数' };
      }
      let text = typeof input.text === 'string' ? input.text.trim() : '';
      if (!text) return { ok: false, error: 'text 不能为空' };
      if (text.length > MAX_TEXT) {
        // 按码点截断，别把 emoji 的代理对劈成半个字符。
        const original = text.length;
        text = Array.from(text).slice(0, MAX_TEXT).join('');
        logLine(`[android-qq] 文本超长，已截断到 ${MAX_TEXT} 字符（原 ${original} 字符）`);
      }

      const channelRaw = input.channel;
      const channel = channelRaw === undefined || channelRaw === null || channelRaw === ''
        ? 'qq'
        : pickChannel(channelRaw);
      if (!channel) return { ok: false, error: 'channel 只能是 ' + COMM_CHANNELS_ANDROID.join(' / ') };
      const replyModeRaw = input.replyMode;
      const replyMode = replyModeRaw === undefined || replyModeRaw === null || replyModeRaw === ''
        ? 'queue'
        : pickReplyMode(replyModeRaw);
      if (!replyMode) return { ok: false, error: 'replyMode 只能是 ' + COMM_REPLY_MODES.join(' / ') };
      const targetKey = typeof input.targetKey === 'string' ? input.targetKey.trim().slice(0, TARGET_KEY_MAX) : '';

      const item = {
        queueId: crypto.randomUUID(),
        kind,
        targetId,
        name: typeof input.name === 'string' ? input.name.trim() : '',
        text,
        channel,
        targetKey,
        replyMode,
        createdAt: Date.now(),
        attempts: 0
      };
      pending.push(item);
      if (pending.length > MAX_PENDING) {
        pending.shift();
        logLine('[android-qq] 队列满，丢弃最旧一条');
      }
      persist();
      return { ok: true, item: cloneItem(item) };
    },

    /** 取待发队列（只有 pending；dead 不给 AutoX，免得它去重发已经放弃的消息）。 */
    list() {
      return pending.map(cloneItem);
    },

    /** AutoX 成功发出后的回执。 */
    ack(queueId, info = {}) {
      const index = findPendingIndex(queueId);
      if (index < 0) return { ok: false, error: 'queueId 不存在' };
      const [item] = pending.splice(index, 1);
      sentCount += 1;
      persist();
      const messageId = info?.messageId;
      logLine(
        `[android-qq] 已发送 ${item.kind === KIND_GROUP ? '群' : '私聊'} ${item.name || item.targetId}` +
        (messageId === undefined || messageId === null ? '' : `（messageId=${messageId}）`)
      );
      return { ok: true };
    },

    /**
     * AutoX 发送失败的回执。三次以内只累加 attempts 并挪到队尾（下一轮再试），
     * 到三次转 dead，不再出现在 list() 里。
     */
    fail(queueId, reason) {
      const index = findPendingIndex(queueId);
      if (index < 0) return { ok: false, error: 'queueId 不存在' };
      const [item] = pending.splice(index, 1);
      item.attempts += 1;
      const why = typeof reason === 'string' && reason.trim() ? reason.trim() : '未给原因';

      if (item.attempts < MAX_ATTEMPTS) {
        pending.push(item);
        logLine(`[android-qq] 第 ${item.attempts} 次发送失败，留在队列：${item.queueId}（${why}）`);
        persist();
        return { ok: true, item: cloneItem(item), gaveUp: false };
      }

      dead.push(item);
      if (dead.length > MAX_DEAD) dead.shift();
      logLine(`[android-qq] 发送失败 ${MAX_ATTEMPTS} 次，转入 dead：${item.queueId}`);
      persist();
      return { ok: true, item: cloneItem(item), gaveUp: true };
    },

    stats() {
      return { pending: pending.length, sent: sentCount, dead: dead.length };
    }
  };
}
