// SPDX-License-Identifier: MIT
// Visual doctor cards API:
//  - GET  /api/doctor/report        Offline-only structured report grouped into 4 UI cards + sanitized handoff payload.
//  - POST /api/doctor/init-missing  Copy .example template ONLY when target file does not already exist (never overwrites).
//
// Security boundaries:
//  - Never probes external APIs, paid endpoints, or local LLM ports (strictly offline: true).
//  - Never modifies actionGate permissions or executes shell commands.
//  - Never echoes absolute host paths, API keys, tokens, or persona body text.

import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildHandoff, runDoctor } from '../../scripts/doctor.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export type DoctorGroupId = 'runtime' | 'bridge_security' | 'persona_brain' | 'optional';

export interface DoctorCardRemediation {
  action: 'none' | 'navigate' | 'init_template' | 'manual' | 'copy_cmd';
  label: string;
  targetHash?: string;
  template?: 'persona' | 'bridge_config';
  commandHint?: string;
}

export interface DoctorCardItem {
  id: string;
  group: DoctorGroupId;
  required: boolean;
  status: 'ok' | 'warn' | 'fail';
  title: string;
  detail: string;
  fix: string;
  remediation: DoctorCardRemediation;
}

const CHECK_META: Record<string, { group: DoctorGroupId; title: string }> = {
  node_version: { group: 'runtime', title: 'Node.js 版本' },
  package: { group: 'runtime', title: '版本清单（package.json）' },
  console_files: { group: 'runtime', title: '控制台核心文件' },
  plugin_rules: { group: 'runtime', title: '插件校验规则' },
  plugin_scan: { group: 'runtime', title: '插件加载扫描' },
  plugin_duplicates: { group: 'runtime', title: '插件能力查重' },
  plugin_verifier: { group: 'runtime', title: '独立插件校验器' },
  bridge_files: { group: 'bridge_security', title: 'QQ 桥核心源码' },
  bridge_scripts: { group: 'bridge_security', title: 'QQ 桥脚本完整性' },
  bridge_dependencies: { group: 'bridge_security', title: 'QQ 桥依赖包' },
  config_json: { group: 'bridge_security', title: 'QQ 桥配置（config.json）' },
  safety_defaults: { group: 'bridge_security', title: '安全动作闸默认值' },
  bridge_fields: { group: 'bridge_security', title: '桥接字段冲突核对' },
  persona: { group: 'persona_brain', title: '人设模板与排版卫生' },
  persona_runtime: { group: 'persona_brain', title: '运行时人设装载' },
  chat_path: { group: 'persona_brain', title: '对话链路与主脑确认' },
  subtitle_ocr: { group: 'optional', title: '字幕 OCR 工作程序' },
  image_ocr: { group: 'optional', title: '独立图片 OCR 预读' },
  tool_ffmpeg: { group: 'optional', title: 'ffmpeg 音视频工具' },
  tool_python: { group: 'optional', title: 'Python 运行环境' },
  tool_git: { group: 'optional', title: 'Git 版本工具' },
  android_files: { group: 'optional', title: 'Android 延伸组件' },
};

const TEMPLATE_SPECS = {
  persona: {
    exampleRel: 'user-data/persona/instructions.example.md',
    targetRel: 'user-data/persona/instructions.md',
  },
  bridge_config: {
    exampleRel: 'qq-bridge/config.example.json',
    targetRel: 'qq-bridge/config.json',
  },
} as const;

export const DOCTOR_GROUPS: Array<{ id: DoctorGroupId; title: string; desc: string }> = [
  { id: 'runtime', title: '基础运行与插件', desc: 'Node 版本、核心文件、规则与插件能力查重' },
  { id: 'bridge_security', title: '桥接与安全配置', desc: 'QQ 桥配置完整性、动作闸默认关闭与字段冲突' },
  { id: 'persona_brain', title: '人设与主脑状态', desc: '人设卫生校验与手动主脑确认（不自动探测计费 API）' },
  { id: 'optional', title: '可选增强组件', desc: '缺省不影响基础对话，按需手动安装' },
];

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-cache',
  });
  res.end(payload);
}

function sanitizeText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[A-Za-z]:\\[^\s'"<>|]+/g, '<local-path>')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9_-]{12,})\b/g, '<redacted>')
    .slice(0, 320);
}

function fileExists(root: string, rel: string): boolean {
  try {
    return fs.statSync(join(root, rel)).isFile();
  } catch {
    return false;
  }
}

function remediationFor(
  check: { id: string; status: string },
  root: string,
  hasRuntimePersona = false,
): DoctorCardRemediation {
  if (check.status === 'ok') return { action: 'none', label: '正常' };
  switch (check.id) {
    case 'safety_defaults':
      return { action: 'navigate', label: '前往安全与动作闸核对', targetHash: '#gate' };
    case 'plugin_scan':
    case 'plugin_duplicates':
    case 'plugin_verifier':
      return { action: 'navigate', label: '前往插件市场排查', targetHash: '#marketplace' };
    case 'config_json':
      if (!fileExists(root, TEMPLATE_SPECS.bridge_config.targetRel) && fileExists(root, TEMPLATE_SPECS.bridge_config.exampleRel)) {
        return { action: 'init_template', label: '谨慎：新建缺失 config.json 草稿', template: 'bridge_config' };
      }
      return { action: 'navigate', label: '前往设置核对', targetHash: '#settings' };
    case 'persona':
      if (hasRuntimePersona) {
        return { action: 'manual', label: '交给 AI 协助核对人设' };
      }
      if (!fileExists(root, TEMPLATE_SPECS.persona.targetRel) && fileExists(root, TEMPLATE_SPECS.persona.exampleRel)) {
        return { action: 'init_template', label: '谨慎：新建模板草稿', template: 'persona' };
      }
      return { action: 'navigate', label: '前往引导与契约查看规范', targetHash: '#help/quick' };
    case 'bridge_fields':
      return { action: 'navigate', label: '前往设置核对', targetHash: '#settings' };
    case 'chat_path':
      return { action: 'navigate', label: '前往对话手动配置主脑', targetHash: '#chat' };
    case 'tool_ffmpeg':
      return { action: 'copy_cmd', label: '复制安装提示命令', commandHint: 'winget install Gyan.FFmpeg' };
    case 'tool_python':
      return { action: 'copy_cmd', label: '复制安装提示命令', commandHint: 'winget install Python.Python.3.12' };
    case 'tool_git':
      return { action: 'copy_cmd', label: '复制安装提示命令', commandHint: 'winget install Git.Git' };
    default:
      return { action: 'manual', label: '复制脱敏交接给 AI' };
  }
}

const STATUS_RANK: Record<string, number> = { fail: 0, warn: 1, ok: 2 };

export function formatDoctorCardsReport(rawReport: {
  ok?: boolean;
  version?: string | null;
  runtime?: string;
  summary?: { total?: number; ok?: number; warn?: number; fail?: number };
  checks?: Array<{ id: string; required?: boolean; status: string; detail?: string; fix?: string }>;
}, root = REPO_ROOT) {
  const checks = Array.isArray(rawReport?.checks) ? rawReport.checks : [];
  const hasRuntimePersona = checks.some(
    (c) => c.id === 'persona_runtime' && /存在\s+Vivian\s+人设/.test(String(c.detail ?? '')),
  ) || fileExists(root, 'vivian/persona/instructions.md');
  const items: DoctorCardItem[] = checks.map((c) => {
    const meta = CHECK_META[c.id] ?? { group: 'optional' as DoctorGroupId, title: c.id };
    let status: 'ok' | 'warn' | 'fail' = c.status === 'fail' ? 'fail' : c.status === 'warn' ? 'warn' : 'ok';
    let detail = sanitizeText(c.detail);
    let fix = sanitizeText(c.fix);
    if (c.id === 'persona' && status === 'fail' && hasRuntimePersona) {
      status = 'warn';
      detail = '检测到已有运行时人设（vivian/persona/instructions.md），开源编辑模板路径未建立';
      fix = '请勿随意另建第二份模板草稿；如需整理或核对实际生效人设，建议复制脱敏交接交给 AI Agent 协助。';
    }
    return {
      id: c.id,
      group: meta.group,
      required: c.id === 'persona' && hasRuntimePersona ? false : Boolean(c.required),
      status,
      title: meta.title,
      detail,
      fix,
      remediation: remediationFor({ id: c.id, status }, root, hasRuntimePersona),
    };
  });

  const groups = DOCTOR_GROUPS.map((g) => {
    const gItems = items
      .filter((it) => it.group === g.id)
      .sort((a, b) => (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9));
    return {
      ...g,
      counts: {
        fail: gItems.filter((x) => x.status === 'fail').length,
        warn: gItems.filter((x) => x.status === 'warn').length,
        ok: gItems.filter((x) => x.status === 'ok').length,
      },
      items: gItems,
    };
  }).filter((g) => g.items.length > 0);

  return {
    ok: true,
    doctorOk: Boolean(rawReport?.ok),
    mode: 'offline',
    version: rawReport?.version ?? null,
    summary: {
      total: items.length,
      ok: items.filter((x) => x.status === 'ok').length,
      warn: items.filter((x) => x.status === 'warn').length,
      fail: items.filter((x) => x.status === 'fail').length,
    },
    groups,
    handoff: buildHandoff(rawReport, { offline: true }),
    note: '体检默认纯离线静态核对，不自动探测外部 API 或本地推理端口，也不自动放开任何权限。',
  };
}

export function initMissingTemplate(templateId: unknown, root = REPO_ROOT): {
  status: number;
  body: Record<string, unknown>;
} {
  if (templateId !== 'persona' && templateId !== 'bridge_config') {
    return { status: 400, body: { ok: false, error: 'invalid_template' } };
  }
  const spec = TEMPLATE_SPECS[templateId];
  const src = join(root, spec.exampleRel);
  const dst = join(root, spec.targetRel);
  if (!fileExists(root, spec.exampleRel)) {
    return { status: 404, body: { ok: false, error: 'template_missing', template: templateId } };
  }
  if (fileExists(root, spec.targetRel)) {
    return { status: 409, body: { ok: false, error: 'already_exists', template: templateId, target: spec.targetRel } };
  }
  try {
    fs.mkdirSync(dirname(dst), { recursive: true });
    // COPYFILE_EXCL guarantees OS-level fail-if-exists protection against races.
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    return {
      status: 200,
      body: { ok: true, template: templateId, created: spec.targetRel, note: '已从安全默认模板创建草稿（未覆盖任何已有文件，未放开任何权限）。' },
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      return { status: 409, body: { ok: false, error: 'already_exists', template: templateId, target: spec.targetRel } };
    }
    return { status: 500, body: { ok: false, error: 'init_failed' } };
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > 8 * 1024) {
        req.resume();
        return null;
      }
      chunks.push(buf);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createDoctorApiHandler(options?: {
  root?: string;
  runDoctorImpl?: typeof runDoctor;
}) {
  const root = options?.root ?? REPO_ROOT;
  const runDoctorFn = options?.runDoctorImpl ?? runDoctor;

  return async function handleDoctorApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (!pathname.startsWith('/api/doctor/')) return false;

    if (req.method === 'GET' && pathname === '/api/doctor/report') {
      try {
        // Always strictly offline: zero probing of local or external LLM/API ports.
        const raw = await runDoctorFn({ root, offline: true });
        sendJson(res, 200, formatDoctorCardsReport(raw, root));
      } catch (err) {
        sendJson(res, 500, { ok: false, error: 'doctor_failed', detail: sanitizeText(err instanceof Error ? err.message : err) });
      }
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/doctor/init-missing') {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      const host = typeof req.headers.host === 'string' ? req.headers.host : '';
      if (origin && host) {
        try {
          if (new URL(origin).host !== host) {
            sendJson(res, 403, { ok: false, error: 'origin_mismatch' });
            return true;
          }
        } catch {
          sendJson(res, 403, { ok: false, error: 'origin_mismatch' });
          return true;
        }
      }
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid_json_object' });
        return true;
      }
      const result = initMissingTemplate(body.template, root);
      sendJson(res, result.status, result.body);
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'doctor_route_not_found' });
    return true;
  };
}
