// 群聊「说人话」纯逻辑检测器与会话配置漂移检测（无 I/O、零依赖）

const URL_RE = /https?:\/\/\S+/gi;

const SINGLE_VERB_COLON_RE = /^\s*(?:[\u4e00-\u9fa5]{1,2}|关键是|核心是|重点是|总结|结论|毛病|原因|做法|改法|要点|现状|问题)\s*[：:]/;
const EQUALS_FORMULA_RE = /[\p{L}\p{N}]{1,12}\s*=\s*[\p{L}\p{N}]{1,12}/u;
const SEMICOLON_RE = /；/;
const EM_DASH_RE = /——/;

/**
 * 检查一条待发往群聊的消息是否命中典型的「鱼八股 / 压缩电报腔」结构特征。
 * 纯函数，返回 { ok, hits }；命中时仅做提示/告警，不篡改用户正文或 URL。
 */
export function lintGroupStyle(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: true, hits: [] };

  const withoutUrls = raw.replace(URL_RE, ' ');
  const hits = [];

  const mColon = withoutUrls.match(SINGLE_VERB_COLON_RE);
  if (mColon) {
    hits.push({ rule: 'single_word_colon', sample: mColon[0].trim() });
  }

  const mEq = withoutUrls.match(EQUALS_FORMULA_RE);
  if (mEq) {
    hits.push({ rule: 'equals_formula', sample: mEq[0].trim() });
  }

  if (SEMICOLON_RE.test(withoutUrls)) {
    hits.push({ rule: 'semicolon_parallel', sample: '；' });
  }

  if (EM_DASH_RE.test(withoutUrls)) {
    hits.push({ rule: 'em_dash_summary', sample: '——' });
  }

  return { ok: hits.length === 0, hits };
}

/**
 * 检查多个群聊气泡组成的数组，汇总所有命中项。
 */
export function lintGroupMessages(messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  const warnings = [];
  for (let i = 0; i < list.length; i += 1) {
    const res = lintGroupStyle(list[i]);
    if (!res.ok) {
      warnings.push({ index: i, hits: res.hits });
    }
  }
  return { ok: warnings.length === 0, warnings };
}

// 常见小模型在中文语境下意外滑出的英文实词/虚词/衔接词（仅当紧贴中文字符无空格时硬拦）。
const ENGLISH_PROSE_LEAK_WORDS = new Set([
  'earlier', 'later', 'before', 'after', 'actually', 'probably', 'really', 'maybe',
  'because', 'though', 'although', 'however', 'whereas', 'whether', 'instead',
  'already', 'still', 'always', 'never', 'just', 'only', 'very', 'quite', 'pretty',
  'sorry', 'wait', 'well', 'yeah', 'nope', 'here', 'there', 'where', 'when', 'what',
  'which', 'that', 'this', 'these', 'those', 'with', 'from', 'into', 'about', 'around',
  'through', 'during', 'since', 'while', 'until', 'unless', 'between', 'without',
  'against', 'toward', 'should', 'would', 'could', 'might', 'must', 'have', 'been',
  'being', 'doing', 'going', 'getting', 'making', 'saying', 'thinking', 'trying',
  'wrong', 'right', 'clean', 'dirty', 'weird', 'funny', 'thing', 'stuff', 'part',
  'point', 'sense', 'turn', 'step', 'send', 'sent', 'reply', 'recall', 'forgot',
  'remember', 'understand', 'understood', 'misunderstood', 'literally', 'basically',
  'obviously', 'apparently', 'honestly', 'seriously', 'definitely', 'totally',
  'completely', 'especially', 'anyway', 'anyways', 'meanwhile', 'otherwise',
  'therefore', 'whatever', 'whenever', 'someone', 'anyone', 'everyone', 'something',
  'anything', 'nothing', 'everything', 'myself', 'yourself', 'itself', 'minute',
  'second', 'reason', 'problem', 'message', 'context', 'session', 'system', 'notice',
  'actually', 'again', 'also', 'maybe', 'either', 'neither', 'enough', 'almost',
  'suddenly', 'finally', 'quickly', 'slowly', 'carefully', 'directly', 'properly',
  'mostly', 'usually', 'nearly', 'simply', 'surely', 'truly', 'fairly', 'clearly',
  'likely', 'unlikely', 'certainly', 'actually', 'honest', 'exact', 'exactly',
]);

// 紧贴中文字符且无空格的小写英文词（使用零宽前后断言，避免连续混排时共享汉字被消费导致漏检，如「这局steam比earlier顺」）。
const CJK_GLUED_LOWER_WORD_RE = /(?<=[\u4e00-\u9fa5])([a-z]{4,})(?=[\u4e00-\u9fa5])/g;

/**
 * 检测中文句子里紧贴汉字、明显属于模型语码滑移泄漏的小写英文散文词（如「我earlier缝到」）。
 * 自动跳过 URL、行内代码与 @ 提及；常见游戏/科技缩写与带空格的外文词不会被误伤。
 */
export function findMixedEnglishLeaks(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  const cleaned = raw
    .replace(URL_RE, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/@[^\s]+/g, ' ');
  const leaks = [];
  const seen = new Set();
  for (const m of cleaned.matchAll(CJK_GLUED_LOWER_WORD_RE)) {
    const word = m[1];
    if (!ENGLISH_PROSE_LEAK_WORDS.has(word) || seen.has(word)) continue;
    seen.add(word);
    leaks.push(word);
  }
  return leaks;
}

/**
 * 批量检测多条群聊气泡是否存在夹杂英文漏译词。
 */
export function lintGroupEnglishLeaks(messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  const leaks = [];
  const seen = new Set();
  for (const item of list) {
    for (const word of findMixedEnglishLeaks(item)) {
      if (seen.has(word)) continue;
      seen.add(word);
      leaks.push(word);
    }
  }
  return { ok: leaks.length === 0, leaks };
}

/**
 * 检测活跃会话实际使用的 provider / model / reasoningEffort 是否与配置期望发生漂移。
 */
export function detectSessionConfigDrift({
  sessions = [],
  expectedProvider = '',
  expectedModel = '',
  expectedGroupEffort = '',
  expectedPrivateEffort = '',
} = {}) {
  const drifted = [];
  for (const s of (Array.isArray(sessions) ? sessions : [])) {
    if (!s || typeof s !== 'object') continue;
    const id = String(s.id || s.file || 'unknown');
    const provider = String(s.provider || '').trim();
    const model = String(s.model || '').trim();
    const effort = String(s.reasoningEffort || '').trim().toLowerCase();
    const isGroup = id.startsWith('room-') || String(s.kind || '') === 'group';
    const expectedEffort = String(isGroup ? expectedGroupEffort : expectedPrivateEffort).trim().toLowerCase();

    const reasons = [];
    if (expectedProvider && provider && provider !== expectedProvider) {
      reasons.push(`provider=${provider}（期望 ${expectedProvider}）`);
    }
    if (expectedModel && model && model !== expectedModel) {
      reasons.push(`model=${model}（期望 ${expectedModel}）`);
    }
    if (expectedEffort && effort && effort !== expectedEffort) {
      reasons.push(`reasoningEffort=${effort}（期望 ${expectedEffort}）`);
    }
    if (reasons.length > 0) {
      drifted.push({ id, provider, model, reasoningEffort: effort, reasons });
    }
  }
  return { ok: drifted.length === 0, drifted };
}

/**
 * 审计人格/系统提示词本身的排版污染（破折号、全角等号、过量冒号/否定堆砌）。
 * 小参数量化模型会直接镜像系统提示词的文风，因此必须把源头也纳入自检。
 */
export function auditPromptHygiene(text) {
  const raw = String(text ?? '');
  const emDashCount = (raw.match(/——/g) || []).length;
  const fullWidthEqCount = (raw.match(/＝/g) || []).length;
  const colonCount = (raw.match(/：/g) || []).length;
  const semicolonCount = (raw.match(/；/g) || []).length;
  const negativeRuleCount = (raw.match(/不要|不许|严禁|禁止|别用|别写|不能/g) || []).length;

  const issues = [];
  if (emDashCount > 0) issues.push(`破折号「——」${emDashCount} 处`);
  if (fullWidthEqCount > 0) issues.push(`全角等号「＝」${fullWidthEqCount} 处`);

  return {
    ok: issues.length === 0,
    issues,
    stats: {
      length: raw.length,
      emDashCount,
      fullWidthEqCount,
      colonCount,
      semicolonCount,
      negativeRuleCount,
    },
  };
}

/**
 * 安全净化提示词排版（仅改标点，不删任何规则语义或工具名）。
 * - 「——」→「，」并清理相邻重复标点
 * - 「＝」→「就是」
 */
export function sanitizePromptTypography(text) {
  const raw = String(text ?? '');
  let next = raw;
  const emMatches = (raw.match(/——/g) || []).length;
  const eqMatches = (raw.match(/＝/g) || []).length;

  if (emMatches > 0) {
    next = next.replace(/\s*——\s*/g, '，');
    next = next.replace(/([，。！？；：])，/g, '$1');
    next = next.replace(/，([。！？；：])/g, '$1');
  }
  if (eqMatches > 0) {
    next = next.replace(/\s*＝\s*/g, '就是');
  }

  return {
    text: next,
    changed: next !== raw,
    replacements: { emDash: emMatches, fullWidthEq: eqMatches },
  };
}
