/**
 * 生成类动作闸（策略原语 · 单一判据入口）
 *
 * derived from ZTR66/dsh-omni (https://github.com/ZTR66/dsh-omni), MIT License,
 * GitHub tag v0.1.0 / npm @ztr66/dsh-omni@0.1.11。
 * 来源登记与 MIT 全文见 docs/THIRD-PARTY-NOTICE.md。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 【抄了什么】三条判据直接取自落地源码（node_modules/@ztr66/dsh-omni），不从 README 猜：
 *
 * 1. 按 kind 拒绝，不按占比。
 *    标题卡、图表、几何形状、转场这类代码能画的东西，一律不生成。判据是 kind
 *    （"它是什么"），不是"它占片子多少百分比"。源码原文口径：
 *      README.md L45 / skills/omni-media/SKILL.md L130-131：
 *        "a title card is a title card whether it is 2% or 80% of the running time."
 *      lib/video-generate.js L90-91 同义注释：
 *        "Code-drawable beats everything: a title card stays a title card even
 *         when the caller calls it 'photoreal'."
 *
 * 2. 放行必须有过得去的授权。
 *    要么用户本人明确要求（并且带着用户自己的话，可追溯），要么过 Host 的 approval
 *    服务。二者皆无 ⇒ 拒绝（index.js L537-558；lib/video-generate.js L14-18）。
 *
 * 3. 没有 approval 服务就 fail-closed，不要"信任"。
 *    部署里根本没有审批能力时，拒绝而不是放行。理由一句话：无人值守的进程不该花钱
 *    （index.js L480："审批服务缺失时一律拒绝 —— 无人值守的环境不该自行花钱。"；
 *    lib/video-generate.js L17-18："unavailable is treated as a refusal: a
 *    deployment that cannot ask is a deployment that does not get to spend money."）。
 *    🔴 这条最容易抄成 fail-open（"没有审批就当允许"）—— 抄成那样等于把闸拆了，
 *    还自以为抄了。本文件第 3 条路径一律返回 no_approval_service。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 【改了哪些】（与原件的差异，一眼可分）：
 *
 * - 理由码：原件用自由文本 + outcome 串（allowed-once / rejected / cancelled /
 *   unavailable / failed）；本文件收敛为稳定 reason 码：
 *     ok / kind_drawable / no_consent / no_approval_service
 *   另有 capability_uncertain：不是"代码能画"，但也没证明必须生成（缺描述、只有风格词、
 *   未命中必须生成的主体），同样拒绝，便于日志与统计区分。
 * - 日志落点：原件走 ctx.logger；本文件向 runtime/logs/generation-gate.log 追加一行
 *   审计（谁授权、原话或审批结果、时间），口径同 write-gate.ts；不记 token、不记敏感值。
 * - 接入口：原件把两道闸编进 video_generate 的 execute()；TARS 本体当前没有任何生成类
 *   动作，也没有 approval 服务，本轮只交付可复用策略原语，不改 runtime.ts / 不改
 *   write-gate.ts 五道门。将来接入方式见文件末尾注释。
 * - 审批服务注入：原件在调用时从 ctx.get('approval') 取；本文件由调用方在入参里显式
 *   传入 { service, agent }，策略层不耦合宿主上下文。
 * - 保留未改：CODE_DRAWABLE 规则表与 why 文案、NEEDS_GENERATION 分层、最少理由 8 字、
 *   能力闸先于授权闸、unavailable 视同拒绝、仅 allowed-once 放行、用户明示必须同时带原话。
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_GATE_LOG_DIR = join(REPO_ROOT, 'runtime', 'logs');
/** 测试缝：自测可用环境变量把审计日志指到临时目录，默认仍落 runtime/logs/。 */
function gateLogDir(): string {
  return process.env.TARS_GATE_LOG_DIR ?? DEFAULT_GATE_LOG_DIR;
}

/** 稳定理由码（失败进响应体 `error` 字段；成功为 `ok`）。 */
export type GenerationGateReason =
  | 'ok'
  | 'kind_drawable'
  | 'no_consent'
  | 'no_approval_service'
  | 'capability_uncertain';

/** 一个待判定的生成镜头。 */
export interface GenerationScene {
  /** 画面描述（判据输入；必填，空描述无法判定）。 */
  description: string;
  /** 仅风格词命中时，调用方补的具体理由（≥8 字）。 */
  why?: string;
}

/** Host 审批服务接口（与原件 `approval` 服务同形：request 返回 outcome 串）。 */
export interface ApprovalService {
  request(req: ApprovalRequest): Promise<string>;
}

/** 审批请求体（字段名对齐原件，未使用的字段允许省略）。 */
export interface ApprovalRequest {
  agent: unknown;
  toolName: string;
  reason: string;
  displayReason?: { en: string; zh: string };
  signal?: AbortSignal;
}

/** 审批服务来源；部署里没有审批能力时传 null / undefined ⇒ fail-closed。 */
export interface ApprovalProvider {
  service: ApprovalService | null | undefined;
  agent: unknown;
}

/** 闸的输入。 */
export interface GenerationGateInput {
  /** 分镜/画面清单；只给一段描述时由调用方包成一条。 */
  scenes: readonly GenerationScene[];
  /** 用户本人是否在对话里明确要求用生成模型。 */
  userRequested?: boolean;
  /** userRequested=true 时必须附用户原话，作为可追溯依据。 */
  userWords?: string;
  /** 审批服务与会话主体；无审批能力时传 null / undefined。 */
  approval?: ApprovalProvider | null;
  /** 调用方身份标识（日志记谁授权；不记敏感值）。 */
  actor?: string;
  /** 生成动作名（日志与审批展示用）。 */
  toolName?: string;
}

/** 单条被拒镜头明细。 */
export interface GenerationRejection {
  description: string;
  reason: string;
  suggestion?: string;
}

/** 闸的结论；失败形如 `{ok:false, error, detail?}`，与 write-gate.ts 回包口径一致。 */
export interface GenerationGateVerdict {
  ok: boolean;
  /** 失败理由码；`ok` 时缺省。 */
  error?: GenerationGateReason;
  /** 人话说明 / 附加细节（不含敏感值）。 */
  detail?: string;
  /** 授权来源：用户原话 / Host 审批 / 未授权；`ok` 时可追溯。 */
  consentSource: 'user_words' | 'approval' | null;
  /** 能力闸拒绝的镜头明细（kind_drawable / capability_uncertain 时给出）。 */
  rejections?: GenerationRejection[];
}

/* ------------------------------------------------------------------ */
/* 能力闸：代码能画的一律不生成（规则表移植自 video-generate.js L33-68） */
/* ------------------------------------------------------------------ */

interface DrawableRule {
  match: RegExp;
  why: string;
}

/** 代码能画的场景：按 genre 匹配，调用方可以诚实自报。 */
const CODE_DRAWABLE: readonly DrawableRule[] = [
  { match: /文字|标题|字幕|排版|文字卡|片头|片尾|text|title|caption|typography/i,
    why: '文字与排版用 drawtext 或 SVG 渲染，精确可控' },
  { match: /图表|数据|柱状|折线|饼图|统计|计数器|进度条|chart|graph|data|counter|progress/i,
    why: '图表和计数用代码直接绘制，数值精确' },
  { match: /几何|色块|圆形|方形|线条|图标|logo|图形|geometric|shape|icon|circle|square/i,
    why: '几何图形用 Canvas 或 SVG 绘制' },
  { match: /转场|遮罩|淡入|淡出|过渡|擦除|transition|fade|wipe|mask/i,
    why: '转场用 ffmpeg 滤镜，零成本且可复现' },
  { match: /界面|页面|UI|演示|截图|窗口|dashboard|interface|screen/i,
    why: '界面演示用截图加动效' },
  { match: /粒子|线条生长|路径|光点|粒子聚|particle|path|growing/i,
    why: '粒子和路径动画是 Canvas 的常见能力' },
  { match: /固定镜头|空镜|纯色|背景|no content|blank|solid/i,
    why: '静态或纯色画面不需要生成' },
];

interface GenerationNeedRule {
  tier: 'subject' | 'qualifier';
  match: RegExp;
  why: string;
}

/** 确实需要生成的场景：subject（具体主体）自带理由；qualifier（风格词）需补理由。 */
const NEEDS_GENERATION: readonly GenerationNeedRule[] = [
  { tier: 'subject', match: /人物|人脸|肖像|演员|person|face|portrait|actor/i, why: '真实人物形象' },
  { tier: 'subject', match: /动物|猫|狗|鸟|animal|cat|dog|bird/i, why: '真实动物形象' },
  { tier: 'subject', match: /水|火|烟|云|海浪|火焰|water|fire|smoke|cloud|wave/i, why: '自然流体细节' },
  { tier: 'subject', match: /材质|织物|木纹|金属|玻璃|texture|fabric|wood|metal|glass/i, why: '具体材质特写' },
  { tier: 'qualifier', match: /真实|实拍|现实|photoreal|realistic|live-action/i, why: '实拍质感' },
];

/** 风格词命中时，调用方理由的最短长度（原件 MIN_REASON_LENGTH = 8）。 */
const MIN_REASON_LENGTH = 8;

interface CapabilityVerdict {
  allowed: boolean;
  code: 'kind_drawable' | 'capability_uncertain';
  reason: string;
  suggestion?: string;
}

/**
 * 判定一个镜头是否允许走生成模型（能力闸）。
 *
 * 判据按 kind，不按占比：标题卡不会因为 caller 管它叫"实拍"就不再是标题卡。
 */
function checkSceneCapability(scene: GenerationScene): CapabilityVerdict {
  const description = String(scene?.description ?? '').trim();
  if (description === '') {
    // 没有描述就无法判定；放行等于让这道闸在实践中形同虚设（原件 L80-88 同口径）。
    return {
      allowed: false,
      code: 'capability_uncertain',
      reason: '场景缺少描述，无法判断该不该用生成模型',
      suggestion: '在 description 里写清这个镜头画的是什么',
    };
  }

  // 代码能画压倒一切：标题卡永远是标题卡，哪怕 caller 称之为 photoreal。
  for (const rule of CODE_DRAWABLE) {
    if (rule.match.test(description)) {
      return {
        allowed: false,
        code: 'kind_drawable',
        reason: `「${description.slice(0, 40)}」代码就能画：${rule.why}`,
        suggestion: '改用静态渲染或序列组装，成本为 0',
      };
    }
  }

  const matches = NEEDS_GENERATION.filter((rule) => rule.match.test(description));
  if (matches.length === 0) {
    return {
      allowed: false,
      code: 'capability_uncertain',
      reason: `「${description.slice(0, 40)}」没有被判定为必须生成`,
      suggestion: '如果代码确实画不出，请写明画的是什么（如「真实海浪飞沫」），或补一个具体理由',
    };
  }

  // 具体主体本身就是理由。
  const subject = matches.find((rule) => rule.tier === 'subject');
  if (subject !== undefined) {
    return { allowed: true, code: 'capability_uncertain', reason: `需要生成：${subject.why}` };
  }

  // 只命中风格词：理由必须由调用方给出且够具体。
  const qualifier = matches[0];
  const why = String(scene?.why ?? '').trim();
  if (why.length < MIN_REASON_LENGTH) {
    return {
      allowed: false,
      code: 'capability_uncertain',
      reason: '只有风格词，缺少具体理由',
      suggestion: `请说明画的是什么，为什么代码画不出（${qualifier.why}），至少 ${MIN_REASON_LENGTH} 个字`,
    };
  }
  return { allowed: true, code: 'capability_uncertain', reason: `需要生成：${qualifier.why}（${why}）` };
}

/* ------------------------------------------------------------------ */
/* 审计日志：谁授权、原话/审批结果、时间；不记 token、不记敏感值            */
/* ------------------------------------------------------------------ */

/** 截断并剥离换行，防止日志注入；单字段最长 200 字。 */
function safeLogText(value: unknown): string {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 200);
}

function logGateLine(
  reason: GenerationGateReason,
  consentSource: 'user_words' | 'approval' | null,
  actor: string,
  toolName: string,
  detail: string,
): void {
  try {
    const logDir = gateLogDir();
    mkdirSync(logDir, { recursive: true });
    const line = [
      new Date().toISOString(),
      `[${reason}]`,
      `source=${consentSource ?? '-'}`,
      `actor=${safeLogText(actor) || '-'}`,
      `tool=${safeLogText(toolName) || '-'}`,
      safeLogText(detail),
    ].join(' ') + '\n';
    appendFileSync(join(logDir, 'generation-gate.log'), line, { encoding: 'utf8' });
  } catch {
    /* 日志失败不影响主路径（同 write-gate.ts 口径） */
  }
}

/* ------------------------------------------------------------------ */
/* 授权闸：用户原话 或 Host 审批；无审批服务 ⇒ fail-closed               */
/* ------------------------------------------------------------------ */

type ConsentOutcome =
  | { ok: true; source: 'user_words' | 'approval' }
  | { ok: false; code: 'no_consent' | 'no_approval_service'; detail: string };

async function resolveConsent(input: GenerationGateInput, reasonText: string): Promise<ConsentOutcome> {
  // 用户本人明确要求是自带授权；原话必须一起带来，便于回查对话（原件 L539-540 同口径）。
  const userWords = String(input.userWords ?? '').trim();
  const userRequested = input.userRequested === true && userWords.length > 0;
  if (userRequested) {
    return { ok: true, source: 'user_words' };
  }

  const approval = input.approval ?? null;
  const service = approval?.service ?? null;

  // fail-closed：部署里没有审批能力时，不"信任"、不放行。
  // 无人值守的进程不该花钱。
  if (!service || typeof service.request !== 'function') {
    return {
      ok: false,
      code: 'no_approval_service',
      detail: '这个环境没有审批服务，无法确认是否可以用生成模型；无人值守的进程不该自行花钱。',
    };
  }
  if (approval?.agent === undefined || approval.agent === null) {
    return {
      ok: false,
      code: 'no_approval_service',
      detail: '没有关联到会话，无法请求确认。',
    };
  }

  try {
    const outcome = await service.request({
      agent: approval.agent,
      toolName: input.toolName ?? 'generate',
      reason: reasonText,
    });
    if (outcome === 'allowed-once') {
      return { ok: true, source: 'approval' };
    }
    return {
      ok: false,
      code: 'no_consent',
      detail: `用户未确认（${String(outcome)}）。`,
    };
  } catch (error) {
    return {
      ok: false,
      code: 'no_consent',
      detail: `请求确认时出错：${String(error?.message ?? error)}`,
    };
  }
}

/* ------------------------------------------------------------------ */
/* 入口：能力闸 → 授权闸；两道全过才 ok                                  */
/* ------------------------------------------------------------------ */

/**
 * 生成类动作统一闸。
 *
 * 顺序与原件一致：先能力闸（每个镜头都必须是代码画不出的），再授权闸
 * （用户原话 或 Host 审批；无审批服务直接 fail-closed）。
 *
 * @example 将来某个生成动作这样接入（三行）：
 * ```ts
 * const verdict = await checkGenerationGate({
 *   scenes: [{ description: prompt, why }],
 *   userRequested: args.userRequested === true,
 *   userWords: args.userWords,
 *   approval: runtimeApproval, // { service, agent }；没有审批能力就传 null
 *   actor: pluginId,
 *   toolName: 'video_generate',
 * });
 * if (!verdict.ok) return { ok: false, error: verdict.error, detail: verdict.detail };
 * // …放行调用生成模型
 * ```
 */
export async function checkGenerationGate(input: GenerationGateInput): Promise<GenerationGateVerdict> {
  const scenes: readonly GenerationScene[] = Array.isArray(input.scenes) ? input.scenes : [];
  const actor = String(input.actor ?? '');
  const toolName = String(input.toolName ?? 'generate');

  // 能力闸：逐条判定，全部通过才往下走。
  const rejections: GenerationRejection[] = [];
  let hasDrawable = false;
  for (const scene of scenes) {
    const verdict = checkSceneCapability(scene);
    if (verdict.allowed !== true) {
      rejections.push({
        description: String(scene?.description ?? ''),
        reason: verdict.reason,
        suggestion: verdict.suggestion,
      });
      if (verdict.code === 'kind_drawable') hasDrawable = true;
    }
  }
  if (rejections.length > 0) {
    const error: GenerationGateReason = hasDrawable ? 'kind_drawable' : 'capability_uncertain';
    const detail = rejections.map((r) => r.reason).join('；');
    logGateLine(error, null, actor, toolName, `rejected scenes=${rejections.length} ${detail}`);
    return { ok: false, error, detail, consentSource: null, rejections };
  }

  if (scenes.length === 0) {
    logGateLine('capability_uncertain', null, actor, toolName, 'empty scenes');
    return {
      ok: false,
      error: 'capability_uncertain',
      detail: '没有可判定的生成镜头（scenes 为空）。',
      consentSource: null,
    };
  }

  // 授权闸：用户原话 或 Host 审批。
  const reasonText = `即将调用生成模型：${scenes.map((s) => s.description).join('；').slice(0, 80)}`;
  const consent = await resolveConsent(input, reasonText);

  if (!consent.ok) {
    logGateLine(consent.code, null, actor, toolName, consent.detail);
    return { ok: false, error: consent.code, detail: consent.detail, consentSource: null };
  }

  const words = String(input.userWords ?? '').trim();
  const trace = consent.source === 'user_words' ? `words=${words}` : 'outcome=allowed-once';
  logGateLine('ok', consent.source, actor, toolName, trace);
  return { ok: true, consentSource: consent.source };
}
