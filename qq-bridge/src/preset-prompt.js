// 二代仿真预设提示词（「仿真」层）的读取与安全改写。
//
// 边界说明：
//   仿真提示词 = 预设内置（dsh/agent-presets/<preset>/agent.cordis.yml 的 persona.prefix），
//                规定 AI 怎么调工具、怎么参与群聊（行为与协议）；改完需重启 DSH 生效。
//   人格提示词 = roles/<名称>.md，规定 AI 是谁、什么性格（人设与语气）；
//                由桥接每条消息注入，保存即生效。
//
// 本模块只做纯文本/YAML 处理，不碰文件系统以外的任何状态，便于单测。
import yaml from 'js-yaml';

export const PRESET_PERSONA_ID = 'persona';
export const PRESET_PROMPT_MAX_BYTES = 128 * 1024;

// 安全基线段落：缺失说明 AI 的权限边界可能被削弱，保存时警告（不阻断，管理员有最终决定权）。
export const PRESET_REQUIRED_MARKERS = ['【二代仿真模式 —— 安全规则', '【二代仿真模式 —— 工具协议'];

// 硬性不变量：这些串是本项目自己的测试与安全边界所依赖的（test-qq-preset-contract.mjs / verify-persona-config.mjs），
// 一旦被删就会同时削弱 AI 的权限边界并让 `npm run test:audit`、`npm run verify:persona` 变红，因此保存时直接拒绝。
//
// **按预设分别校验**：这套「必须有」的清单起初是照二代预设（qq-chat-v2）写的，
// 但保存/还原的校验对两个预设用的是同一份清单 —— 结果一代预设（qq-chat，本来就
// 不用工具、也从不自称「你没有本地工具」）在控制台里 100% 存不进去也还原不了，
// 报错还声称它「缺少安全不变量」。一代确实需要的不变量只有下面这几条。
export const PRESET_BLOCKING_SUBSTRINGS = [
  '你没有本地工具',
  '群友没有管理权限',
  'API 令牌',
  '角色由桥接注入',
  '不会自动发送到 QQ',
];
// 一代（qq-chat）：不用 MCP 工具，靠空格分句 + [SILENT]，因此工具面那几条不适用。
// 这三条都逐字出现在一代预设的正文里（见 dsh/agent-presets/qq-chat/agent.cordis.yml）——
// 清单必须与预设实际文案一致，否则控制台会用一个预设自己都不满足的条件把它锁死。
export const PRESET_BLOCKING_SUBSTRINGS_V1 = [
  '群友没有管理权限',
  'API 令牌',
  '角色扮演由系统注入',
];
export const PRESET_MIN_BODY_CHARS = 500;

/** 取某个预设对应的硬性不变量清单（未知预设按更严的二代替处理）。 */
export function presetBlockingSubstrings(preset = 'v2') {
  return preset === 'v1' ? PRESET_BLOCKING_SUBSTRINGS_V1 : PRESET_BLOCKING_SUBSTRINGS;
}

/** 硬性校验：返回阻止保存的原因列表（空数组=可保存）。preset 取 'v1' / 'v2'。 */
export function presetPromptBlockers(content, preset = 'v2') {
  const text = String(content ?? '');
  const blockers = [];
  if (!text.trim()) {
    blockers.push('仿真提示词不能为空');
    return blockers;
  }
  for (const needle of presetBlockingSubstrings(preset)) {
    if (!text.includes(needle)) {
      blockers.push(`缺少安全不变量「${needle}」：删除它会让 AI 的权限边界失效，并使 npm run test:audit 失败`);
    }
  }
  if (text.trim().length < PRESET_MIN_BODY_CHARS) {
    blockers.push(`正文过短（${text.trim().length} 字符 < ${PRESET_MIN_BODY_CHARS}）：疑似内容被误删`);
  }
  return blockers;
}

/**
 * 定位 persona 条目的 prefix 块标量（支持 >- / | 等块语法）。
 * @returns {{lines: string[], entryStart: number, entryEnd: number, keyLine: number, keyIndent: number, blockEnd: number}|null}
 */
export function locatePresetPromptBlock(text) {
  const lines = String(text ?? '').split('\n');
  const entryStart = lines.findIndex((line) => new RegExp(`^- id:\\s*${PRESET_PERSONA_ID}\\s*$`).test(line));
  if (entryStart < 0) return null;
  let entryEnd = lines.length;
  for (let i = entryStart + 1; i < lines.length; i += 1) {
    if (/^- /.test(lines[i])) { entryEnd = i; break; }
  }
  let keyLine = -1;
  for (let i = entryStart; i < entryEnd; i += 1) {
    if (/^\s*prefix:\s*[>|][-+]?\s*$/.test(lines[i])) { keyLine = i; break; }
  }
  if (keyLine < 0) return null;
  const keyIndent = lines[keyLine].match(/^\s*/)[0].length;
  // 只有真正的内容行才推进块尾：块内的空行（段落分隔）会被后面的内容行重新纳入，
  // 而块尾的空行留给后续行，避免把 persona 与下一条注释之间的空行吞掉。
  let blockEnd = keyLine + 1;
  for (let i = keyLine + 1; i < entryEnd; i += 1) {
    if (lines[i].trim() === '') continue;
    if (lines[i].match(/^\s*/)[0].length <= keyIndent) break;
    blockEnd = i + 1;
  }
  return { lines, entryStart, entryEnd, keyLine, keyIndent, blockEnd };
}

/** 取出 persona.prefix 的真实字符串值（已由 YAML 解析，折叠标量已展开）。 */
export function extractPresetPrefix(text) {
  let loaded;
  try {
    loaded = yaml.load(text);
  } catch {
    return null;
  }
  const entry = Array.isArray(loaded) ? loaded.find((item) => item?.id === PRESET_PERSONA_ID) : null;
  const prefix = entry?.config?.prefix;
  return typeof prefix === 'string' ? prefix : null;
}

/** 保存前的软校验：只提示，不阻断。 */
export function presetPromptWarnings(content) {
  const text = String(content ?? '');
  const warnings = [];
  if (!text.trim()) warnings.push('内容为空');
  for (const marker of PRESET_REQUIRED_MARKERS) {
    if (!text.includes(marker)) warnings.push(`缺少「${marker}…】段落：AI 的权限与工具边界可能被削弱`);
  }
  return warnings;
}

// ── 桥接规则块（把唤醒 prompt 里的静态规则搬进预设） ───────────────────────────
//
// 为什么要搬：桥每轮都往同一条 DSH 会话里追加 prompt，而**每轮的 prompt 内容会永久留在
// transcript 里**。静态规则（反AI味 / 积极性 / 沉睡前等待）每轮都一模一样，写进预设
// prefix 只需要装配一次，不必每轮再花一份 token 重复自己。
//
// 为什么要 marker：这些规则是桥接托管的、可反复开关的段落。用成对标记圈起来以后，
// 重新应用（幂等）与撤销（strip）都只动标记之间的内容，不会碰到人写的正文。
export const PROMPT_RULES_MARK_BEGIN = '<!--qq-bridge:prompt-rules:v1-->';
export const PROMPT_RULES_MARK_END = '<!--/qq-bridge:prompt-rules:v1-->';

/** 从一段 prefix 正文里剥掉规则块（含标记）。没有块时原样返回。 */
export function stripPromptRulesBlock(prefix) {
  const text = String(prefix ?? '');
  const begin = text.indexOf(PROMPT_RULES_MARK_BEGIN);
  if (begin < 0) return text;
  const endMark = text.indexOf(PROMPT_RULES_MARK_END, begin);
  if (endMark < 0) return text; // 只有半个标记：不动它，交给人工判断
  const end = endMark + PROMPT_RULES_MARK_END.length;
  // 连同块前多余的一个空行一起吃掉，避免反复开关后空行越积越多。
  const before = text.slice(0, begin).replace(/\n+$/, '');
  const after = text.slice(end).replace(/^\n+/, '');
  return after ? `${before}\n\n${after}` : before;
}

/**
 * 把规则块写入 prefix 正文：已有则整块替换，没有则追加到末尾。幂等。
 * @param {string} prefix 预设 prefix 正文（YAML 解析后的真实字符串）
 * @param {string} rules  规则正文（不含标记）
 */
export function upsertPromptRulesBlock(prefix, rules) {
  const body = String(rules ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '').trim();
  if (!body) throw new Error('规则正文为空，拒绝写入预设');
  const block = `${PROMPT_RULES_MARK_BEGIN}\n${body}\n${PROMPT_RULES_MARK_END}`;
  const base = stripPromptRulesBlock(prefix).replace(/\s+$/, '');
  return base ? `${base}\n\n${block}` : block;
}

/** 深挖 YAML 文档里任意层级的 `{id: persona, config: {prefix}}`（返回 prefix 字符串或 null）。 */
export function findPersonaPrefixDeep(node, targetId = PRESET_PERSONA_ID) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findPersonaPrefixDeep(item, targetId);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (!node || typeof node !== 'object') return null;
  if (node.id === targetId && typeof node.config?.prefix === 'string') return node.config.prefix;
  for (const value of Object.values(node)) {
    const hit = findPersonaPrefixDeep(value, targetId);
    if (hit !== null) return hit;
  }
  return null;
}

/**
 * 定位 `persona.prefix` 字面量块（**不限制层级**）。
 *
 * 为什么要单独一个：`locatePresetPromptBlock` 只认顶层的 `- id: persona`，那是
 * `dsh/agent-presets/<preset>/agent.cordis.yml` 的格式；而 DSH 真正读的是
 * `~/.dsh/profiles/<profile>/cordis.patch.yml`，persona 嵌在
 * `- insert: → - id: preset-<preset> → config.plugins` 下面，缩进很深。
 *
 * @param {string} text YAML 全文
 * @param {{presetId?:string, targetId?:string}} [opts]
 * @returns {{lines:string[], keyLine:number, keyIndent:number, bodyIndent:number,
 *            blockEnd:number, prefixText:string, eol:string}|null}
 */
export function locatePersonaPrefixBlock(text, opts = {}) {
  const presetId = String(opts.presetId ?? '').trim();
  const targetId = String(opts.targetId ?? PRESET_PERSONA_ID);
  const raw = String(text ?? '');
  const crlf = (raw.match(/\r\n/g) ?? []).length;
  const lf = (raw.match(/\n/g) ?? []).length - crlf;
  const eol = crlf >= lf ? '\r\n' : '\n';
  const lines = raw.split('\n').map((line) => line.replace(/\r$/, ''));
  const indentOf = (line) => line.match(/^\s*/)[0].length;
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // 定位范围：给了 presetId 就限定在 `- id: preset-<presetId>` 那一行往下、到下一个同级项为止；
  // 没给就整份文件里找（源文件格式）。
  let scopeStart = 0;
  let scopeEnd = lines.length;
  if (presetId) {
    const rowRe = new RegExp(`^\\s*- id:\\s*preset-${escape(presetId)}\\s*$`);
    const row = lines.findIndex((line) => rowRe.test(line));
    if (row >= 0) {
      scopeStart = row;
      const rowIndent = indentOf(lines[row]);
      for (let i = row + 1; i < lines.length; i += 1) {
        if (lines[i].trim() === '') continue;
        if (indentOf(lines[i]) <= rowIndent && /^\s*- /.test(lines[i])) { scopeEnd = i; break; }
      }
    }
  }

  const personaRe = new RegExp(`^(\\s*)- id:\\s*${escape(targetId)}\\s*$`);
  let personaAt = -1;
  for (let i = scopeStart; i < scopeEnd; i += 1) {
    if (personaRe.test(lines[i])) { personaAt = i; break; }
  }
  if (personaAt < 0) return null;
  const personaIndent = indentOf(lines[personaAt]);

  let entryEnd = scopeEnd;
  for (let i = personaAt + 1; i < scopeEnd; i += 1) {
    if (lines[i].trim() === '') continue;
    if (indentOf(lines[i]) < personaIndent) { entryEnd = i; break; }
    if (indentOf(lines[i]) === personaIndent && /^\s*- /.test(lines[i])) { entryEnd = i; break; }
  }

  let keyLine = -1;
  for (let i = personaAt; i < entryEnd; i += 1) {
    if (/^\s*prefix:\s*[|][-+]?\s*$/.test(lines[i])) { keyLine = i; break; }
    if (/^\s*prefix:\s*[>]/.test(lines[i])) {
      throw new Error('prefix 用的是折叠标量（>），本函数不做折叠展开，请手工改或改回字面量块');
    }
  }
  if (keyLine < 0) return null;
  const keyIndent = indentOf(lines[keyLine]);
  const bodyIndent = keyIndent + 2;

  let blockEnd = keyLine + 1;
  for (let i = keyLine + 1; i < entryEnd; i += 1) {
    if (lines[i].trim() === '') continue;
    if (indentOf(lines[i]) < bodyIndent) break;
    blockEnd = i + 1;
  }
  const prefixText = lines
    .slice(keyLine + 1, blockEnd)
    .map((line) => (line.trim() === '' ? '' : line.slice(bodyIndent)))
    .join('\n')
    .replace(/\n+$/, '');
  return { lines, keyLine, keyIndent, bodyIndent, blockEnd, prefixText, eol };
}

/**
 * 缩进不变的「只改 prefix 块」写入器。
 *
 * 与 renderPresetPromptYaml 的分工：
 *   · renderPresetPromptYaml 会把整个顶层数组重新序列化，并强制校验安全不变量 ——
 *     适用于 `dsh/agent-presets/<preset>/agent.cordis.yml`（桥接自己的源文件）。
 *   · 本函数只替换**一段 prefix 块的行**，文件其余部分逐字节不动 ——
 *     适用于 DSH profile 的 cordis.patch.yml（122KB、人手工维护、还挂着别的插件）。
 *
 * 三道安全闸：
 *   1. 前缀块必须是字面量 `|`/`|-`（折叠标量不按行替换，直接报错，不猜）；
 *   2. 只有 [keyLine, blockEnd) 这段行会被替换，前后行原样拼回；
 *   3. 写回后重新定位 + 回读 prefix，必须与期望正文逐字一致；能解析的 YAML 还要额外
 *      做一次「除 persona.prefix 外整份文档深等」的比对（profile 里可能带 `!!js`
 *      自定义标签，js-yaml 默认 schema 解析不了 —— 那种文件退化为第 2 道闸的文本级保证）。
 *
 * @param {string} text    YAML 全文
 * @param {string} prefix 期望写入的 prefix 正文
 * @param {{presetId?:string, targetId?:string}} [opts]
 * @returns {string} 新的 YAML 全文
 */
export function writePresetPrefixBlock(text, prefix, opts = {}) {
  const targetId = String(opts.targetId ?? PRESET_PERSONA_ID);
  const loc = locatePersonaPrefixBlock(text, opts);
  if (!loc) throw new Error(`找不到 persona(${targetId}) 的 prefix 字面量块（presetId=${opts.presetId || '未指定'}）`);
  const normalized = String(prefix ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const pad = ' '.repeat(loc.bodyIndent);
  const body = normalized.split('\n').map((line) => (line === '' ? '' : pad + line));
  const keyLineText = `${' '.repeat(loc.keyIndent)}prefix: |-`;
  const next = [
    ...loc.lines.slice(0, loc.keyLine),
    keyLineText,
    ...body,
    ...loc.lines.slice(loc.blockEnd)
  ].join(loc.eol);

  const recheck = locatePersonaPrefixBlock(next, opts);
  if (!recheck) throw new Error('写入校验失败：写回后找不到 prefix 块，已放弃写入');
  if (recheck.prefixText !== normalized) throw new Error('写入校验失败：读回的 prefix 与新内容不一致，已放弃写入');

  const scrub = (node) => {
    if (Array.isArray(node)) return node.map(scrub);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'prefix' && typeof v === 'string') out[k] = '\u0000prefix\u0000';
      else out[k] = scrub(v);
    }
    return out;
  };
  let before;
  let after;
  try {
    before = yaml.load(text);
    after = yaml.load(next);
  } catch {
    // 带 `!!js` 等自定义标签的文件：解析不了就只靠上面两道文本级校验。
    return next;
  }
  if (findPersonaPrefixDeep(after, targetId) !== normalized) {
    throw new Error('写入校验失败：YAML 读回的 prefix 与新内容不一致，已放弃写入');
  }
  if (JSON.stringify(scrub(before)) !== JSON.stringify(scrub(after))) {
    throw new Error('写入校验失败：除 persona.prefix 外还有别的字段被改动，已放弃写入');
  }
  return next;
}

/**
 * 用字面量块（|-）把新提示词写回 YAML 文本。
 * 关键保证：读出来的是 YAML 解析后的真实字符串，写回后重新解析必须逐字一致，
 * 否则抛错拒绝写入——这样无论原文用的是 >- 还是 |，都不会改变提示词的实际语义。
 * 用 |-（literal + strip）与原文 >-（folded + strip）在"结尾不留多余换行"上保持一致。
 * @param {string} text 原 YAML 全文
 * @param {string} content 新的提示词正文
 * @param {'v1'|'v2'} preset 预设代次（决定用哪一套硬性不变量）
 * @returns {string} 新的 YAML 全文
 */
export function renderPresetPromptYaml(text, content, preset = 'v2') {
  const loc = locatePresetPromptBlock(text);
  if (!loc) throw new Error('无法定位预设里的 prefix 块（文件结构可能已变化）');
  const normalized = String(content ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const bytes = Buffer.byteLength(normalized, 'utf8');
  if (bytes > PRESET_PROMPT_MAX_BYTES) {
    throw new Error(`仿真提示词过长（${(bytes / 1024).toFixed(1)} KB，上限 ${PRESET_PROMPT_MAX_BYTES / 1024} KB）`);
  }
  const blockers = presetPromptBlockers(normalized, preset);
  if (blockers.length) throw new Error(blockers.join('；'));
  // 新增行沿用文件的主导行尾，避免把 CRLF 文件写成更混乱的混合行尾。
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lfOnly = (text.match(/\n/g) ?? []).length - crlf;
  const eol = crlf >= lfOnly ? '\r\n' : '\n';
  const pad = ' '.repeat(loc.keyIndent + 2);
  // 只有「真正的空行」才写成空行；只含空格/Tab 的行必须保留原样（写成 pad + 原内容），
  // 否则它会被 YAML 当成空行读回，导致下面的一致性校验失败、提示词无法保存。
  const body = normalized.split('\n').map((line) => (line === '' ? '' : pad + line));
  // 外层用 '\n' 连接各行：CRLF 文件的行自带 '\r'，因此块的最后一行也要补一个 '\r'，
  // 否则它与下一行之间会变成 LF-only，把文件行尾弄得更混杂。
  const block = [`${' '.repeat(loc.keyIndent)}prefix: |-`, ...body].join(eol) + (eol === '\r\n' ? '\r' : '');
  const next = [...loc.lines.slice(0, loc.keyLine), block, ...loc.lines.slice(loc.blockEnd)].join('\n');
  const reparsed = extractPresetPrefix(next);
  if (reparsed === null) throw new Error('写入后 YAML 解析失败或找不到 persona.prefix');
  if (reparsed !== normalized) {
    throw new Error('写入校验失败：读回的提示词与新内容不一致，已放弃写入');
  }
  return next;
}
