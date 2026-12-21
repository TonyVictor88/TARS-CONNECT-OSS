// 动作闸（TASS 三期）——「断手，不断脑」。
//
// 语义（用户原话）：TASS 类似《少女前线》里「人形与心智核心分离」：人形可以坏、可以换，
// 心智核心照转。TASS 是「控制边界」的程序。所以这个闸只掐**动作能力**：
//   · 掐掉发送（allowSend=false）   ⇒ 她读得到消息、想得出回复，但发不出去；
//   · 掐掉语音（allowVoice=false）  ⇒ 文字照发，只是「不出声」。与发送是两条独立的腿，
//     因为「不想让她在群里说话」和「不想让她出声」是两种管理意图。
//   · 掐掉写文件（allowFileWrite=false）⇒ 能读工作区，写不进去；
//   · 掐掉写记忆（allowMemoryWrite=false）⇒ 能查记忆，改不了；
//   · 掐掉手机（allowPhone=false）  ⇒ 她能想「去手机上做点什么」，但点不动、打不了字、开不了 App。
//     手机是**外部世界的手**（点错了会碰到别人真实的账号/付款页），所以它与「发消息」同级，
//     是独立的第四条腿，不跟其它开关联动。
// 读取面（get_prompt / unread / recent / memory_query / wait / workspace list|read）
// **永不经过这个闸** —— 这是本模块唯一的硬判据，判错就等于「把脑子也关了」。
//
// 两条默认值原则：
//   1. `enabled` 缺省/非法 ⇒ false。闸是**新增的**能力，默认必须完全不改变现状：
//      老 config.json 里没有 actionGate 这一段的机器，行为与加闸之前一模一样。
//   2. 细分开关缺省/非法 ⇒ 按 true（放行）。宁可不拦，也不要因为少写一个字段，
//      把她正在做的事突然封死（缺字段误封的代价远大于多放一次）。
// 只有**显式 false** 才算关。字符串 "false" / 0 / null 一律按「没关」处理：
// 这个闸的价值在于「按下去就一定生效」，而不是「猜配置作者想写什么」——
// 反过来（把 "no" 当关）会让一次手抖的配置变成静默封口，那更难排查。
//
// 纯函数、零依赖、不碰 fs/网络：bridge.js 从执行处调用它，测试直接用 node 跑，
// 不用起任何服务。

/** 闸的六条腿：kind → 配置字段名。 */
export const GATE_KINDS = Object.freeze({
  send: 'allowSend',
  voice: 'allowVoice',
  fileWrite: 'allowFileWrite',
  externalFile: 'allowExternalFile',
  memoryWrite: 'allowMemoryWrite',
  phone: 'allowPhone',
  desktop: 'allowDesktop',
});

/** 拒绝时给模型看的人话。模型看不懂「403」但看得懂「你现在能看能想，但发不出去」。 */
const GATE_REASONS = Object.freeze({
  send: '动作闸已关闭发送（allowSend=false）：你现在能看能想，但发不出去。管理员可在 TARS 面板开启。',
  // voice 与 send 是两条独立的腿：关语音只掐「出声」，文字照发。文案必须点明这一点，
  // 否则模型会误判成整体被封而停止回话。
  voice: '动作闸已关闭语音（allowVoice=false）：你现在能看能想、能发文字，但发不了语音。管理员可在 TARS 面板开启。',
  fileWrite: '动作闸已关闭写文件（allowFileWrite=false）：你现在能看能想，但写不了工作区。管理员可在 TARS 面板开启。',
  externalFile: '动作闸已关闭外部文件（allowExternalFile=false）：你现在能看能想，但不能查看或搜索外部文件。管理员可在 TARS 面板开启。',
  memoryWrite: '动作闸已关闭记忆写入（allowMemoryWrite=false）：你现在能看能想，但改不了记忆。管理员可在 TARS 面板开启。',
  phone: '动作闸已关闭手机操作（allowPhone=false）：你现在能看能想，但动不了手机。管理员可在 TARS 面板开启。',
  desktop: '动作闸已关闭桌面操控（allowDesktop=false）：你现在能看能想，但动不了电脑键鼠。管理员可在 TARS 面板开启。',
});

/**
 * 一键完全限制（lockAll=true）时的统一拒绝文案。
 * 它压过五条腿的细分开关，所以话术不能提某一个 allowXxx：五条腿一起封，原因只有一条。
 */
const LOCK_ALL_REASON = '动作闸已完全限制（lockAll）：你现在能看能想、能对话，但所有动作都被封住（发消息、语音、写文件、外部文件、写记忆、手机）。管理员可在 TARS 面板解除。';

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 只有显式 false 才算关；其余（缺字段 / "false" / 0 / null）一律按 true 放行。 */
const flagOf = (v) => v !== false;

/**
 * 把 config.json 里 `socialV2.actionGate` 的原始值归一成一个干净的对象。
 * 供 gateCheck 与 TASS 侧回显共用（两边看到的永远是同一套语义）。
 *
 * lockAll（一键完全限制）的默认值原则与 `enabled` 同类：**只有严格 true 才算真**，
 * 字符串 "true" / 1 / null 一律按 false —— 一键全封是破坏性最大的一档，
 * 绝不能因为配置里写了个 "true" 字符串就静默生效（也无法因为 "false" 字符串就静默失效）。
 *
 * `mode` 是给面板看的归一结论（面板不该自己重算一遍五条腿，否则两边迟早对不上）：
 *   · 'off'     —— 闸没开（enabled !== true），此时 lockAll 即使为 true 也不生效；
 *   · 'all'     —— 完全限制：lockAll=true，五条腿全封；
 *   · 'partial' —— 逐项限制：至少一条腿是显式 false，其余放行；
 *   · 'open'    —— 闸开着但一条腿都没关（等于没限制，面板可提示「闸开着但全放行」）。
 * 面板用 `mode === 'all'` 显示「完全限制」，用 `blocked`（被关掉的腿名数组）显示「逐项限制」。
 */
export function normalizeGate(raw) {
  const o = isPlainObject(raw) ? raw : {};
  const enabled = o.enabled === true;
  const gate = {
    enabled,
    lockAll: o.lockAll === true,
    allowSend: flagOf(o.allowSend),
    allowVoice: flagOf(o.allowVoice),
    allowFileWrite: flagOf(o.allowFileWrite),
    allowExternalFile: flagOf(o.allowExternalFile),
    allowMemoryWrite: flagOf(o.allowMemoryWrite),
    allowPhone: flagOf(o.allowPhone),
    allowDesktop: flagOf(o.allowDesktop),
  };
  // blocked 是**配置字段名**（allowSend…，与 gateCheck().flag 同一套词），不是 kind 名，
  // 面板拿它直接对着四个开关勾选，不必再做一次 kind↔flag 映射。
  const blocked = !enabled
    ? []
    : (gate.lockAll ? Object.values(GATE_KINDS) : Object.values(GATE_KINDS).filter((f) => !gate[f]));
  return {
    ...gate,
    blocked,
    mode: !enabled ? 'off' : (gate.lockAll ? 'all' : (blocked.length ? 'partial' : 'open')),
  };
}

/**
 * 闸判定。**纯函数**：同样入参永远同样出参，不读配置、不写日志、不碰 IO。
 *
 * 判定顺序（顺序本身就是语义，别调换）：
 *   1. 未知 kind ⇒ 放行（未来新增动作不该被静默拦死）；
 *   2. `enabled !== true` ⇒ 放行。**闸的总开关优先于 lockAll**：闸没开时
 *      「完全限制」不该起效 —— 那会变成「配置里留了个 lockAll:true 的残值，
 *      某天有人打开 enabled 试一下，五条腿瞬间全黑」。总开关是唯一的总闸。
 *   3. `lockAll === true` ⇒ 拒绝，flag='lockAll'。压过五条腿的细分开关：
 *      截图里「完全限制却还能发语音」那种例外比全封本身更危险。
 *   4. 该腿的细分开关为 false ⇒ 拒绝；否则放行。
 *
 * @param {'send'|'voice'|'fileWrite'|'memoryWrite'|'phone'} kind 动作种类
 * @param {unknown} raw `cfg.socialV2.actionGate` 的原始值（可以是 undefined）
 * @returns {{ allowed: boolean, flag: string|null, reason: string }}
 *   allowed=false 时 flag 是 allowSend/allowVoice/allowFileWrite/allowMemoryWrite/allowPhone 之一，
 *   **或者是 'lockAll'**（完全限制）；reason 是可以直接回给模型的一句话。
 */
export function gateCheck(kind, raw) {
  const flag = GATE_KINDS[kind];
  // 未知 kind：不认识的动作不放行也不拦（拦了等于给未来新增动作埋一个静默失效）。
  if (!flag) return { allowed: true, flag: null, reason: '' };
  const gate = normalizeGate(raw);
  if (!gate.enabled) return { allowed: true, flag, reason: '' };
  if (gate.lockAll) return { allowed: false, flag: 'lockAll', reason: LOCK_ALL_REASON };
  if (gate[flag]) return { allowed: true, flag, reason: '' };
  return { allowed: false, flag, reason: GATE_REASONS[kind] };
}

/**
 * 拒绝日志只此一处格式，二期时间线按 `[gate]` 前缀归类即可。
 *
 * key（`private:123` / `group:456`）是可选的：带上它，时间线能把这条拒绝**精确**挂到
 * 那一轮对话上；不带也能归类（`[gate]` 前缀够用），只是归属要按时间就近推断。
 */
export function gateLogLine(toolName, flag, key) {
  const scope = typeof key === 'string' && key.trim() ? `${key.trim()}, ` : '';
  // lockAll 是「开着的」一档，写 `lockAll=false` 会是一句假话（也会让事后 grep 的人
  // 以为它是某条腿的开关值）。完全限制单独一个写法，其余腿维持 `allowXxx=false`。
  const cond = flag === 'lockAll' ? 'lockAll=true' : `${flag}=false`;
  return `[gate] 拒绝 ${toolName}（${scope}${cond}）`;
}
