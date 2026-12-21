/**
 * phone-evolve · QQ 首批种子过程库（W45-AT3）
 *
 * 定位：
 *   · 这 6 条是「初版种子」，给 VIVIAN 一个能直接回放的起点，而不是空白库；
 *   · 全部只使用**语义锚点**（resId / desc / text / className）与白名单动作
 *     （open / click / type / press / wait / check / extract / brief / back），
 *     **不携带任何像素坐标 x/y**；
 *   · 真机第一次失败后，走既有的 repairHint → 自愈存 v2 流程（library.saveProcedure 自动升版），
 *     种子本身不会被覆盖（ensureSeedProcedures 只在磁盘上不存在该 id 时才写 v1）。
 *
 * 注意：过程引擎当前没有独立的 longPress / swipe 动作词，长按/滑动这类手势在种子 v1 里
 *   先以 click + `gestureHint` 标注意图；VIVIAN 首次失败后按 repairHint 升版时再改成实际可用的步法。
 *
 * 本文件纯数据，不 import 任何模块（避免与 format/library 形成环）。
 */

/** QQ 安卓包名：唯一真源，避免 6 条种子各写一遍。 */
const QQ_PKG = 'com.tencent.mobileqq';

/** 种子统一的来源标记与版本。 */
const SEED_META = Object.freeze({
  appPkg: QQ_PKG,
  origin: 'seed',
  version: 1,
  seedBatch: 'w45-qq-v1',
});

/** 建一条种子（浅冻结，防止调用方误改静态数据）。 */
function seed(part) {
  return Object.freeze({
    ...SEED_META,
    ...part,
    steps: Object.freeze(part.steps.map((s) => Object.freeze({ ...s }))),
    keywords: Object.freeze([...(part.keywords || [])]),
    tags: Object.freeze([...(part.tags || [])]),
  });
}

export const QQ_SEED_PROCEDURES = Object.freeze([
  /* 1. 只读：读当前聊天最新界面 */
  seed({
    id: 'qq.read_current_chat',
    title: '读当前 QQ 聊天界面',
    description:
      '打开 QQ 后回到聊天列表，读取当前会话/群的最新一屏文字（只读，不发任何消息）。' +
      '首次失败由 VIVIAN 按 repairHint 换锚点升级 v2。',
    keywords: ['读聊天', '看消息', '最新消息', '聊天记录'],
    tags: ['qq', 'read', 'chat'],
    safetyLevel: 'readonly',
    repairHint: 'QQ 各版本聊天列表的 TextView 结构不同；失败时先用 brief 看一屏，再把 extract 锚点换成实际命中的 resId/text。',
    steps: [
      { action: 'open' },
      { action: 'wait', anchor: { text: '消息' }, timeoutMs: 8000 },
      { action: 'brief' },
      { action: 'check', anchor: { className: 'android.widget.ListView' } },
      { action: 'extract', anchor: { className: 'android.widget.TextView' }, allowEmpty: true },
    ],
  }),

  /* 2. 交互：搜索并打开会话 */
  seed({
    id: 'qq.search_and_open_chat',
    title: '搜索并打开 QQ 会话',
    description:
      '在 QQ 顶部搜索框输入会话名（占位符 {{会话名}}，回放前由调用方替换）并点开命中项。' +
      '只做导航，不发消息。',
    keywords: ['搜索会话', '打开群', '找聊天', '搜索好友'],
    tags: ['qq', 'interactive', 'search'],
    safetyLevel: 'interactive',
    repairHint: '搜索入口的 desc 在不同版本可能是「搜索」或 resId 形式；失败时先用 brief 取一屏再换锚点。',
    steps: [
      { action: 'open' },
      { action: 'click', anchor: { desc: '搜索' } },
      { action: 'wait', anchor: { className: 'android.widget.EditText' }, timeoutMs: 6000 },
      { action: 'type', anchor: { className: 'android.widget.EditText' }, text: '{{会话名}}' },
      { action: 'wait', anchor: { className: 'android.widget.ListView' }, timeoutMs: 8000 },
      { action: 'click', anchor: { text: '{{会话名}}' } },
    ],
  }),

  /* 3. 外发：回复最新消息 */
  seed({
    id: 'qq.reply_latest',
    title: '回复 QQ 最新一条消息',
    description:
      '在当前会话里对最新一条消息执行「回复」：唤起消息菜单 → 点「回复」→ 输入 {{回复内容}} → 点「发送」。' +
      '外发类，必须 authorizedChannel 才允许回放。',
    keywords: ['回复消息', '回消息', '答复'],
    tags: ['qq', 'outward', 'reply'],
    safetyLevel: 'outward',
    authorizedChannel: true,
    repairHint:
      '消息菜单靠长按唤起；本引擎 v1 无 longPress 动作，先用 click 试。失败时按 repairHint 改成实际可用的菜单入口锚点再升 v2。',
    steps: [
      { action: 'open' },
      { action: 'check', anchor: { text: '消息' } },
      { action: 'click', anchor: { className: 'android.widget.TextView', desc: '最新一条消息' }, gestureHint: 'longPress' },
      { action: 'wait', anchor: { text: '回复' }, timeoutMs: 4000 },
      { action: 'click', anchor: { text: '回复' } },
      { action: 'type', anchor: { className: 'android.widget.EditText' }, text: '{{回复内容}}' },
      { action: 'click', anchor: { text: '发送' } },
    ],
  }),

  /* 4. 外发：发相册最近一张图 */
  seed({
    id: 'qq.send_album_image',
    title: 'QQ 发送相册最近一张图片',
    description:
      '当前会话点「图片」入口 → 打开相册 → 选最近一张图 → 点「发送」。外发类，需 authorizedChannel。',
    keywords: ['发图片', '发照片', '相册'],
    tags: ['qq', 'outward', 'image'],
    safetyLevel: 'outward',
    authorizedChannel: true,
    repairHint: '相册入口的 desc 可能是「图片」/「相册」；选图网格因版本而异，失败时用 brief 看一屏换锚点。',
    steps: [
      { action: 'open' },
      { action: 'click', anchor: { desc: '图片' } },
      { action: 'wait', anchor: { className: 'android.widget.GridView' }, timeoutMs: 8000 },
      { action: 'click', anchor: { desc: '最近一张图片' } },
      { action: 'click', anchor: { text: '发送' } },
    ],
  }),

  /* 5. 外发：发表情 */
  seed({
    id: 'qq.send_sticker',
    title: 'QQ 发送收藏表情',
    description:
      '当前会话点表情入口 → 切「收藏」 → 选第一枚收藏表情 → 点「发送」。外发类，需 authorizedChannel。',
    keywords: ['发情', '表情包', '收藏表情'],
    tags: ['qq', 'outward', 'sticker'],
    safetyLevel: 'outward',
    authorizedChannel: true,
    repairHint: '表情面板的分页签可能叫「收藏」/「我的」；失败时按 brief 看一屏，把锚点换到实际 tab 文案。',
    steps: [
      { action: 'open' },
      { action: 'click', anchor: { desc: '表情' } },
      { action: 'wait', anchor: { text: '收藏' }, timeoutMs: 5000 },
      { action: 'click', anchor: { text: '收藏' } },
      { action: 'click', anchor: { className: 'android.widget.GridView' } },
      { action: 'click', anchor: { text: '发送' } },
    ],
  }),

  /* 6. 外发：戳一戳成员 */
  seed({
    id: 'qq.poke_member',
    title: 'QQ 戳一戳聊天成员',
    description:
      '在群聊/私聊里长按成员头像（或点「戳一戳」入口）完成一次互动。外发类，需 authorizedChannel。',
    keywords: ['戳一戳', '拍一拍', '互动'],
    tags: ['qq', 'outward', 'poke'],
    safetyLevel: 'outward',
    authorizedChannel: true,
    repairHint: '「戳一戳」菜单项在部分版本叫「拍一拍」；失败时先 brief 看菜单实际文案再升 v2。',
    steps: [
      { action: 'open' },
      { action: 'click', anchor: { desc: '聊天成员头像' }, gestureHint: 'longPress' },
      { action: 'wait', anchor: { text: '戳一戳' }, timeoutMs: 4000 },
      { action: 'click', anchor: { text: '戳一戳' } },
    ],
  }),
]);

/** 种子 id 列表（给自检/日志用；顺序与数组一致）。 */
export const QQ_SEED_IDS = Object.freeze(QQ_SEED_PROCEDURES.map((p) => p.id));
