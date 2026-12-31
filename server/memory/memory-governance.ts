// SPDX-License-Identifier: MIT
// Pure memory governance core:
//   1. Anti-pollution distinctive tokenization (strips conversational filler bigrams).
//   2. Calibrated absolute relevance scoring + hard minimum score gate (never normalizes noise to 1.0).
//   3. Fact superseding (explicit factKey / supersedeIds + automatic subject-transition detection).
//   4. MMR-style near-duplicate suppression so recalled context stays crisp and non-repetitive.
// Zero external dependencies, zero global singletons, zero I/O.

export const STOP_MEMORY_TOKENS: ReadonlySet<string> = new Set([
  '时候', '可以', '觉得', '一个', '现在', '知道', '没有', '怎么', '什么',
  '这个', '那个', '不是', '就是', '还是', '应该', '已经', '有点', '感觉',
  '今天', '明天', '昨天', '这样', '那样', '一下', '自己', '我们', '你们',
  '他们', '因为', '所以', '如果', '但是', '虽然', '然后', '或者', '比较',
  '真的', '其实', '大概', '可能', '出来', '进去', '起来', '下来', '这么',
  '那么', '不会', '不能', '不要', '东西', '问题', '地方', '开始', '一直',
  '哪些', '有哪', '觉现', '在有', '些地', '方要', '你是', '我是', '他的',
  '她的', '我的', '你的', '咱们', '大家', '这里', '那里', '哪里', '怎么回事',
  '怎么样', '什么样', '为什么', '能不能', '要不要', '好不好', '是不是', '有没有',
  '顺便', '看看', '告诉', '帮忙', '帮我', '请问', '刚才', '之前', '以后', '之后',
  'the', 'and', 'for', 'that', 'this', 'with', 'have', 'from', 'what',
  'when', 'where', 'which', 'about', 'would', 'could', 'should', 'there',
  'their', 'your', 'just', 'like', 'some', 'more', 'into', 'than', 'then',
]);

const FUNCTIONAL_SINGLE_CHARS: ReadonlySet<string> = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嘛', '哈', '嗯', '唉',
  '是', '在', '有', '要', '把', '被', '让', '给', '和', '与', '跟', '或',
  '你', '我', '他', '她', '它', '们', '这', '那', '哪', '都', '也', '还',
  '就', '才', '又', '再', '很', '太', '更', '最', '不', '没', '别', '去',
  '来', '到', '从', '向', '往', '对', '于', '上', '下', '里', '外', '个',
  'a', 'i', 's', 't',
]);

const LEADING_SUBJECT_NOISE_RE = /^(?:请问|那个|这个|其实|顺便说下|顺便|记住|记一下|更新一下|注意|目前|现在|最近|当前|今天|昨天|本周|这周|今年|主人|我|咱们|我们|公司的|家里的)+/u;

const SUPERSEDE_CUE_RE = /(?:改成|改做|换成|改用|搬到|移到|换到|更新为|调整为|切到|切换为|改为|重定为|不再是|不再用|不再做|不用了|取消了|switched\s+to|changed\s+to|moved\s+to|updated\s+to|no\s+longer)/iu;

const STATE_STATEMENT_PATTERNS: readonly RegExp[] = [
  /^(.{2,22}?)(?:目前|现在|最近|当前|已经|已)?(?:改成|改做|换成|改用|搬到|移到|换到|更新为|调整为|切到|切换为|改为|定在|设为|不再是|不再用|不再做)(.+)$/u,
  /^(.{2,22}?)(?:目前|现在|最近|当前)(?:在忙|在做|在用|主用|使用|住在|放在|部署在|运行在|定在|是)(.+)$/u,
  /^([a-z0-9][a-z0-9 _.-]{1,28}?)\s+(?:is\s+now|switched\s+to|changed\s+to|moved\s+to|updated\s+to|currently\s+uses)\s+(.+)$/iu,
];

export interface DistinctiveTokens {
  /** Primary non-stop tokens (multi-char words, non-stop CJK bigrams, or meaningful single nouns like "猫"/"茶"). */
  readonly distinctive: string[];
  /** Multi-char whole segments (>= 2 chars) not in stop list — higher specificity than sliding bigrams. */
  readonly anchorTerms: string[];
}

export function normalizeFactKey(raw?: string | null): string | null {
  const clean = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{L}\p{N}:.-]+/gu, '')
    .slice(0, 64);
  return clean.length >= 2 ? clean : null;
}

export function extractTagFactKey(tags?: readonly string[]): string | null {
  if (!Array.isArray(tags)) return null;
  for (const raw of tags) {
    const t = String(raw ?? '').trim();
    const m = /^(?:fact|key|slot|topic)[:=](.+)$/i.exec(t);
    if (m && m[1]) {
      const norm = normalizeFactKey(m[1]);
      if (norm) return norm;
    }
  }
  return null;
}

function cleanSubjectKey(rawSubject: string): string | null {
  const stripped = String(rawSubject ?? '')
    .trim()
    .replace(/^[\s,.;:!?，。；：！？、\-—]+/, '')
    .replace(LEADING_SUBJECT_NOISE_RE, '')
    .replace(/(?:的|已经|目前|现在|最近|当前)+$/u, '')
    .trim();
  if (!stripped) return null;
  const chars = Array.from(stripped);
  if (chars.length < 2 || chars.length > 18) return null;
  if (STOP_MEMORY_TOKENS.has(stripped.toLowerCase())) return null;
  const norm = normalizeFactKey(stripped);
  return norm ? `auto:${norm}` : null;
}

/**
 * Resolve explicit factKey, tag-declared fact:<key>, or deterministic subject key
 * from state-bearing / state-updating sentences.
 */
export function resolveEntryFactKey(input: {
  factKey?: string | null;
  tags?: readonly string[];
  content: string;
}): string | null {
  const explicit = normalizeFactKey(input.factKey);
  if (explicit) return explicit;
  const fromTag = extractTagFactKey(input.tags);
  if (fromTag) return fromTag;

  const firstClause = String(input.content ?? '')
    .trim()
    .split(/[。！？!?\n；;]/)[0]
    ?.trim() ?? '';
  if (!firstClause) return null;

  for (const re of STATE_STATEMENT_PATTERNS) {
    const m = re.exec(firstClause);
    if (m && m[1]) {
      const key = cleanSubjectKey(m[1]);
      if (key) return key;
    }
  }
  return null;
}

export function hasFactSupersedeCue(content: string): boolean {
  return SUPERSEDE_CUE_RE.test(String(content ?? ''));
}

/**
 * Extract distinctive tokens while stripping conversational filler bigrams.
 * Preserves meaningful single-character nouns (e.g. "猫", "茶") while dropping particles ("的", "了").
 */
export function tokenizeDistinctive(text: string): DistinctiveTokens {
  const norm = String(text ?? '').toLowerCase().trim();
  if (!norm) return { distinctive: [], anchorTerms: [] };

  const distinctiveSet = new Set<string>();
  const anchorSet = new Set<string>();

  const segments = norm.split(/[\s,.;:!?，。；：！？、()（）[\]【】{}"'“”‘’<>《》/\\|+-]+/).filter(Boolean);
  for (const seg of segments) {
    const chars = Array.from(seg);
    if (chars.length === 1) {
      if (!FUNCTIONAL_SINGLE_CHARS.has(seg)) {
        distinctiveSet.add(seg);
      }
      continue;
    }

    const isPureCjk = /^[\u4e00-\u9fff]+$/u.test(seg);
    if (!isPureCjk) {
      if (!STOP_MEMORY_TOKENS.has(seg)) {
        distinctiveSet.add(seg);
        if (chars.length >= 2) anchorSet.add(seg);
      }
      // Mixed CJK+ASCII segments: also extract non-stop CJK runs and ASCII identifiers
      const subParts = seg.match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fff]+/gu) ?? [];
      for (const sp of subParts) {
        if (/^[a-z0-9_.-]{2,}$/i.test(sp) && !STOP_MEMORY_TOKENS.has(sp)) {
          distinctiveSet.add(sp);
          anchorSet.add(sp);
        } else if (/^[\u4e00-\u9fff]{2,}$/u.test(sp)) {
          extractCjkTokens(sp, distinctiveSet, anchorSet);
        }
      }
      continue;
    }

    extractCjkTokens(seg, distinctiveSet, anchorSet);
  }

  return {
    distinctive: Array.from(distinctiveSet),
    anchorTerms: Array.from(anchorSet),
  };
}

function extractCjkTokens(seg: string, distinctiveSet: Set<string>, anchorSet: Set<string>): void {
  // Trim leading/trailing conversational particles on long natural-language clauses
  const chars = Array.from(seg);
  if (chars.length <= 4 && !STOP_MEMORY_TOKENS.has(seg)) {
    distinctiveSet.add(seg);
    anchorSet.add(seg);
  }
  if (chars.length >= 2) {
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bg = chars[i]! + chars[i + 1]!;
      if (STOP_MEMORY_TOKENS.has(bg)) continue;
      if (FUNCTIONAL_SINGLE_CHARS.has(chars[i]!) || FUNCTIONAL_SINGLE_CHARS.has(chars[i + 1]!)) continue;
      distinctiveSet.add(bg);
    }
  }
  // If stripping particles left nothing on a 2-3 char segment that itself isn't a stopword (e.g. "我的猫" -> "猫")
  if (distinctiveSet.size === 0) {
    for (const ch of chars) {
      if (!FUNCTIONAL_SINGLE_CHARS.has(ch)) distinctiveSet.add(ch);
    }
  }
}

/**
 * Compute distinctive lexical relevance in [0, 1] with length normalization and anchor bonus.
 * Returns 0 when zero distinctive query tokens match (preventing filler-bigram false recalls).
 */
export function scoreDistinctiveLexical(
  qTokens: DistinctiveTokens,
  docContent: string,
  docTags: readonly string[] = [],
  avgDocLen = 60,
): { rawBm25: number; calibrated: number; matchedCount: number; coverage: number } {
  if (qTokens.distinctive.length === 0) {
    return { rawBm25: 0, calibrated: 0, matchedCount: 0, coverage: 0 };
  }
  const lowerContent = String(docContent ?? '').toLowerCase();
  const lowerTags = docTags.map((t) => String(t ?? '').toLowerCase()).filter(Boolean);
  const fullLower = lowerTags.length > 0 ? `${lowerContent} ${lowerTags.join(' ')}` : lowerContent;
  if (!fullLower.trim()) {
    return { rawBm25: 0, calibrated: 0, matchedCount: 0, coverage: 0 };
  }

  const docLen = Math.max(8, Array.from(lowerContent).length);
  const refLen = Math.max(16, avgDocLen);
  const k1 = 1.2;
  const b = 0.65;
  const normFactor = k1 * (1 - b + b * (docLen / refLen));

  let weightedSum = 0;
  let totalWeight = 0;
  let matchedCount = 0;

  for (const tok of qTokens.distinctive) {
    const isAnchor = qTokens.anchorTerms.includes(tok) || Array.from(tok).length >= 3;
    const weight = isAnchor ? 1.8 : 1.0;
    totalWeight += weight;

    let tf = 0;
    let idx = lowerContent.indexOf(tok);
    while (idx !== -1) {
      tf += 1;
      idx = lowerContent.indexOf(tok, idx + tok.length);
    }
    const tagHit = lowerTags.some((t) => t === tok || (tok.length >= 2 && t.includes(tok)));
    if (tagHit) tf += 1.5;

    if (tf > 0) {
      matchedCount += 1;
      const tfSat = (tf * (k1 + 1)) / (tf + normFactor);
      weightedSum += weight * tfSat;
    }
  }

  if (matchedCount === 0 || totalWeight <= 0) {
    return { rawBm25: 0, calibrated: 0, matchedCount: 0, coverage: 0 };
  }

  const coverage = matchedCount / qTokens.distinctive.length;
  const rawBm25 = weightedSum / totalWeight;
  // Smooth absolute saturation: weak 1-bigram hit in long unrelated text stays < 0.18,
  // while genuine keyword/tag hit scores ~0.45..0.90.
  const baseCalibrated = rawBm25 / (rawBm25 + 0.35);
  const coverageBonus = matchedCount >= 2 ? Math.min(0.15, (coverage - 0.25) * 0.2) : 0;
  const calibrated = Math.max(0, Math.min(1, baseCalibrated + Math.max(0, coverageBonus)));

  return { rawBm25, calibrated, matchedCount, coverage };
}

export interface SupersedeCandidate {
  readonly id: string;
  readonly scope: string;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly factKey?: string | null;
  readonly locked?: boolean;
  readonly supersededBy?: string | null;
}

/**
 * Identify older active entries in the same scope that are superseded by a new fact.
 * Never touches locked entries or entries from a different scope.
 */
export function findSupersededEntryIds(
  newEntry: {
    id: string;
    scope: string;
    content: string;
    tags?: readonly string[];
    factKey?: string | null;
    supersedeIds?: readonly string[];
    autoSupersede?: boolean;
  },
  existing: readonly SupersedeCandidate[],
): string[] {
  const explicitIds = new Set(
    Array.isArray(newEntry.supersedeIds)
      ? newEntry.supersedeIds.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [],
  );
  const resolvedKey = resolveEntryFactKey({
    factKey: newEntry.factKey,
    tags: newEntry.tags,
    content: newEntry.content,
  });
  const isExplicitFactKey = Boolean(normalizeFactKey(newEntry.factKey) || extractTagFactKey(newEntry.tags));
  const autoEnabled = newEntry.autoSupersede !== false;
  const hasCue = hasFactSupersedeCue(newEntry.content);
  const newTokens = hasCue ? tokenizeDistinctive(newEntry.content) : null;

  const out: string[] = [];
  for (const item of existing) {
    if (!item || item.id === newEntry.id) continue;
    if (item.scope !== newEntry.scope) continue;
    if (item.locked) continue;
    if (item.supersededBy) continue;

    if (explicitIds.has(item.id)) {
      out.push(item.id);
      continue;
    }

    const oldKey = resolveEntryFactKey({
      factKey: item.factKey,
      tags: item.tags,
      content: item.content,
    });

    // 1. Explicit factKey match always supersedes previous active value of that key
    if (resolvedKey && oldKey && resolvedKey === oldKey) {
      if (isExplicitFactKey || autoEnabled) {
        if (String(item.content).trim() !== String(newEntry.content).trim()) {
          out.push(item.id);
          continue;
        }
      }
    }

    // 2. When new content carries an explicit replacement cue ("改成/换成/不再...") and shares
    //    high anchor overlap with an older shorter fact in the same scope
    if (autoEnabled && hasCue && newTokens && newTokens.anchorTerms.length > 0) {
      const oldTokens = tokenizeDistinctive(item.content);
      if (oldTokens.anchorTerms.length > 0) {
        const oldAnchors = new Set(oldTokens.anchorTerms);
        let shared = 0;
        for (const a of newTokens.anchorTerms) {
          if (oldAnchors.has(a)) shared += 1;
        }
        const overlap = shared / Math.min(oldTokens.anchorTerms.length, newTokens.anchorTerms.length);
        if (shared >= 1 && overlap >= 0.6 && String(item.content).trim() !== String(newEntry.content).trim()) {
          out.push(item.id);
        }
      }
    }
  }
  return out;
}

function bigramSet(text: string): Set<string> {
  const clean = String(text ?? '').toLowerCase().replace(/\s+/g, '');
  const chars = Array.from(clean);
  const out = new Set<string>();
  for (let i = 0; i < chars.length - 1; i += 1) {
    out.add(chars[i]! + chars[i + 1]!);
  }
  return out;
}

export function textJaccardSimilarity(a: string, b: string): number {
  const sa = bigramSet(a);
  const sb = bigramSet(b);
  if (sa.size === 0 || sb.size === 0) return a.trim() === b.trim() ? 1 : 0;
  let inter = 0;
  for (const bg of sa) {
    if (sb.has(bg)) inter += 1;
  }
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * MMR-style near-duplicate filter: suppresses redundant hits whose content is
 * >= maxSimilarity identical to an already-accepted higher-scoring memory.
 */
export function suppressNearDuplicateHits<T extends { score: number }>(
  sortedHits: readonly T[],
  getContent: (hit: T) => string,
  topK: number,
  maxSimilarity = 0.82,
): T[] {
  const picked: T[] = [];
  const pickedTexts: string[] = [];
  for (const hit of sortedHits) {
    if (picked.length >= topK) break;
    const text = getContent(hit);
    const isDup = pickedTexts.some((prev) => textJaccardSimilarity(prev, text) >= maxSimilarity);
    if (isDup) continue;
    picked.push(hit);
    pickedTexts.push(text);
  }
  return picked;
}
