// SPDX-License-Identifier: MIT
// Pure adapter core for pluggable mature upstream Computer-Use backends:
//   - builtin-som     : Built-in warm PMv2 DPI + UIA Set-of-Mark + SendInput daemon
//   - omniparser-http : microsoft/OmniParser V2 icon/button detection server (/parse/)
//   - ufo-sidecar     : microsoft/UFO Windows AgentOS HTTP sidecar (/task)
//   - ui-tars-http    : bytedance/UI-TARS OpenAI-compatible GUI grounding endpoint (/v1/chat/completions)
// Zero global singletons, zero child_process imports, 100% unit-testable.

export type CuaBackendId = 'builtin-som' | 'omniparser-http' | 'ufo-sidecar' | 'ui-tars-http';

export interface CuaBackendSpec {
  readonly id: CuaBackendId;
  readonly label: string;
  readonly repo: string | null;
  readonly license: string;
  readonly defaultEndpoint: string | null;
  readonly healthPath: string;
  readonly role: string;
}

export const CUA_BACKENDS: readonly CuaBackendSpec[] = [
  {
    id: 'builtin-som',
    label: '内置 SoM + UIA 守护',
    repo: null,
    license: 'MIT',
    defaultEndpoint: null,
    healthPath: '',
    role: '零外部依赖：常驻 PMv2 DPI + UIA 编号框 + SendInput + InvokePattern + diff 复核（~0.6s）',
  },
  {
    id: 'omniparser-http',
    label: 'OmniParser V2 图标检测',
    repo: 'https://github.com/microsoft/OmniParser',
    license: 'MIT',
    defaultEndpoint: 'http://127.0.0.1:8000',
    healthPath: '/probe/',
    role: '补充识别视频播放器/游戏/自定义按钮（UIA 无节点的区域），并入编号列表供大脑点选',
  },
  {
    id: 'ufo-sidecar',
    label: 'Microsoft UFO 桌面代理',
    repo: 'https://github.com/microsoft/UFO',
    license: 'MIT',
    defaultEndpoint: 'http://127.0.0.1:8008',
    healthPath: '/health',
    role: '微软官方 Windows AgentOS：复杂跨应用流程委托给 UFO（支持 PiP 虚拟桌面隔离）',
  },
  {
    id: 'ui-tars-http',
    label: 'UI-TARS 视觉定位',
    repo: 'https://github.com/bytedance/UI-TARS-desktop',
    license: 'Apache-2.0',
    defaultEndpoint: 'http://127.0.0.1:8010/v1',
    healthPath: '/models',
    role: '专精 GUI 像素定位的视觉模型（0–1000 归一化坐标），精准命中播放器与图标',
  },
];

export const VALID_CUA_BACKENDS = new Set<CuaBackendId>(CUA_BACKENDS.map((b) => b.id));

export interface BoundingBoxMark {
  readonly id: number;
  readonly name: string;
  readonly type: string;
  readonly isPassword: boolean;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly cx: number;
  readonly cy: number;
  readonly vsX: number;
  readonly vsY: number;
  readonly px: number;
  readonly py: number;
}

export interface ExternalParsedElement {
  readonly bbox?: readonly number[]; // [x1, y1, x2, y2] normalized 0..1
  readonly content?: string;
  readonly type?: string;
  readonly interactivity?: boolean;
}

/**
 * Pure parser for official UI-TARS action/grounding strings such as:
 *   click(start_box='(412,680)')
 *   click(point='<point>412 680</point>')
 *   (0.412, 0.680)
 * Returns normalized 0..1 local coordinates or null if unparseable.
 */
export function parseUiTarsPoint(rawText: string): { x: number; y: number } | null {
  const s = String(rawText || '');
  const patterns: RegExp[] = [
    /start_box\s*=\s*['"]?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)['"]?/i,
    /<point>\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*<\/point>/i,
    /\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)/,
  ];
  for (const re of patterns) {
    const m = re.exec(s);
    if (!m) continue;
    let x = Number(m[1]);
    let y = Number(m[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    // UI-TARS uses 0..1000 space; handle 0..1 gracefully too
    if (x > 1.5 || y > 1.5) {
      x /= 1000;
      y /= 1000;
    }
    return {
      x: Math.max(0, Math.min(1, Math.round(x * 10000) / 10000)),
      y: Math.max(0, Math.min(1, Math.round(y * 10000) / 10000)),
    };
  }
  return null;
}

/**
 * Pure merger appending OmniParser V2 detected icon/button boxes onto existing UIA marks
 * while deduplicating entries whose centers sit within 2.2% of an existing mark.
 */
export function mergeExternalMarks(
  existing: readonly BoundingBoxMark[],
  external: readonly ExternalParsedElement[],
  rect: { left: number; top: number; width: number; height: number } | null | undefined,
  vs: { left: number; top: number; width: number; height: number } | null | undefined,
  maxTotal = 60,
): BoundingBoxMark[] {
  const out: BoundingBoxMark[] = [...existing];
  let nextId = out.reduce((m, it) => Math.max(m, it.id), 0) + 1;
  for (const el of external) {
    if (out.length >= maxTotal) break;
    if (!el || !Array.isArray(el.bbox) || el.bbox.length < 4) continue;
    if (el.interactivity === false) continue;
    const x1 = Math.max(0, Math.min(1, Number(el.bbox[0]) || 0));
    const y1 = Math.max(0, Math.min(1, Number(el.bbox[1]) || 0));
    const x2 = Math.max(x1, Math.min(1, Number(el.bbox[2]) || 0));
    const y2 = Math.max(y1, Math.min(1, Number(el.bbox[3]) || 0));
    const w = x2 - x1;
    const h = y2 - y1;
    if (w < 0.008 || h < 0.008) continue;
    const cx = x1 + w / 2;
    const cy = y1 + h / 2;
    const dup = out.some((m) => Math.abs(m.cx - cx) < 0.022 && Math.abs(m.cy - cy) < 0.022);
    if (dup) continue;
    const px = rect ? Math.round(rect.left + cx * rect.width) : Math.round(cx * 1920);
    const py = rect ? Math.round(rect.top + cy * rect.height) : Math.round(cy * 1080);
    const vsX = rect && vs && vs.width > 0 ? Math.max(0, Math.min(1, (px - vs.left) / vs.width)) : cx;
    const vsY = rect && vs && vs.height > 0 ? Math.max(0, Math.min(1, (py - vs.top) / vs.height)) : cy;
    out.push({
      id: nextId++,
      name: String(el.content || el.type || 'icon').trim().slice(0, 48) || 'icon',
      type: `Omni:${String(el.type || 'icon')}`,
      isPassword: false,
      x: Math.round(x1 * 10000) / 10000,
      y: Math.round(y1 * 10000) / 10000,
      w: Math.round(w * 10000) / 10000,
      h: Math.round(h * 10000) / 10000,
      cx: Math.round(cx * 10000) / 10000,
      cy: Math.round(cy * 10000) / 10000,
      vsX: Math.round(vsX * 100000) / 100000,
      vsY: Math.round(vsY * 100000) / 100000,
      px,
      py,
    });
  }
  return out;
}

export interface GroundedTargetResult {
  readonly source: 'uia-exact' | 'uia-fuzzy' | 'ocr' | 'external-grounding';
  readonly x: number;
  readonly y: number;
  readonly markId?: number;
  readonly label?: string;
}

/**
 * Deterministic grounding cascade:
 *   1. Exact UIA/OmniParser mark label match
 *   2. Fuzzy substring mark match
 *   3. Optional OCR word-box callback
 *   4. Optional specialized GUI grounding model callback (e.g. UI-TARS / OmniParser V2)
 */
export async function resolveGroundedTarget(
  intent: string,
  marks: readonly BoundingBoxMark[],
  deps: {
    ocrLookup?: (intent: string) => Promise<{ x: number; y: number; label?: string } | null>;
    externalGround?: (intent: string) => Promise<{ x: number; y: number; label?: string } | null>;
  } = {},
): Promise<GroundedTargetResult | null> {
  const q = String(intent ?? '').trim().toLowerCase();
  if (!q) return null;

  const exact = marks.find((m) => m.name.trim().toLowerCase() === q);
  if (exact) {
    return { source: 'uia-exact', x: exact.cx, y: exact.cy, markId: exact.id, label: exact.name };
  }

  const fuzzy = marks.find((m) => {
    const n = m.name.trim().toLowerCase();
    return n.length >= 2 && (n.includes(q) || q.includes(n));
  });
  if (fuzzy) {
    return { source: 'uia-fuzzy', x: fuzzy.cx, y: fuzzy.cy, markId: fuzzy.id, label: fuzzy.name };
  }

  if (deps.ocrLookup) {
    const ocr = await deps.ocrLookup(intent);
    if (ocr && Number.isFinite(ocr.x) && Number.isFinite(ocr.y)) {
      return { source: 'ocr', x: ocr.x, y: ocr.y, label: ocr.label ?? intent };
    }
  }

  if (deps.externalGround) {
    const ext = await deps.externalGround(intent);
    if (ext && Number.isFinite(ext.x) && Number.isFinite(ext.y)) {
      return { source: 'external-grounding', x: ext.x, y: ext.y, label: ext.label ?? intent };
    }
  }

  return null;
}
