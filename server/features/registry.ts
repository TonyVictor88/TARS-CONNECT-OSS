/**
 * 功能注册表（P0 地基 · 纯数据；enabled 由 store override 叠加默认值算出）
 *
 * 约束：
 *  - 模块顶层只定义常量与类型；不发网络请求、不起定时器、不读文件、
 *    不读环境变量、不 console 输出。
 *  - routes 里只放纯描述对象（method/path/readOnly/stage），不放任何函数引用。
 *  - 实际 enabled = 落盘 override ?? defaultEnabled；override 读写见 features/store.ts。
 */
import { formatLocalTime } from '../config.ts';

export type RouteRef = {
  method: string;
  path: string;
  readOnly: boolean;
  stage?: string;
};

export type FeatureRisk = 'low' | 'medium' | 'high' | 'max';

export type FeatureDef = {
  id: string;
  title: string;
  risk: FeatureRisk;
  defaultEnabled: boolean;
  routes: RouteRef[];
  todo: string;
};

export const FEATURES: FeatureDef[] = [
  {
    id: 'bridgeSwitch',
    title: '桥接切换',
    risk: 'high',
    defaultEnabled: false,
    routes: [
      { method: 'POST', path: '/api/bridge/switch', readOnly: false, stage: 'P2' },
    ],
    todo: 'P2 才接 POST /api/bridge/switch（需 token + 单飞）',
  },
  {
    id: 'snowlumaMirror',
    title: 'SnowLuma 镜像',
    risk: 'medium',
    defaultEnabled: true,
    routes: [
      { method: 'GET', path: '/api/mirror/snowluma', readOnly: true, stage: 'P4' },
    ],
    todo: '旧 M1（3111）→ 新独立端口 3221，P4 接',
  },
  {
    id: 'monitorMirror',
    title: '监看镜像',
    risk: 'medium',
    defaultEnabled: true,
    routes: [
      { method: 'GET', path: '/api/mirror/monitor', readOnly: true, stage: 'P4' },
    ],
    todo: '旧 M2（3151）→ 新独立端口 3251，P4 接',
  },
  {
    id: 'continuityBackup',
    title: '持续备份',
    risk: 'medium',
    defaultEnabled: false,
    routes: [
      { method: 'POST', path: '/api/continuity/backup', readOnly: false, stage: 'P3' },
    ],
    todo: '存档 4 子动作，P3 接',
  },
];

/** 默认开启的功能 id 清单（启动期迁移用：落盘残留 false 按新默认 true 走）。 */
export const DEFAULT_TRUE_IDS: string[] = FEATURES.filter((f) => f.defaultEnabled).map((f) => f.id);

export type FeatureItem = {
  id: string;
  title: string;
  risk: FeatureRisk;
  defaultEnabled: boolean;
  enabled: boolean;
  routes: RouteRef[];
  todo: string;
};

/**
 * 映射成响应条目：enabled = override ?? defaultEnabled。
 */
export function featureItems(overrides?: Record<string, boolean>): FeatureItem[] {
  return FEATURES.map((f) => {
    const override = overrides && Object.prototype.hasOwnProperty.call(overrides, f.id) ? overrides[f.id] : undefined;
    return {
      id: f.id,
      title: f.title,
      risk: f.risk,
      defaultEnabled: f.defaultEnabled,
      enabled: override === undefined ? f.defaultEnabled : override,
      routes: f.routes,
      todo: f.todo,
    };
  });
}

/** 汇总：按实际 enabled 计数。 */
export function featureSummary(overrides?: Record<string, boolean>): { total: number; enabled: number } {
  const items = featureItems(overrides);
  const enabled = items.filter((i) => i.enabled).length;
  return { total: items.length, enabled };
}

/**
 * GET /api/features 响应体。time 统一走 config.ts 的 formatLocalTime()，
 * 不自己 new Date().toISOString()，避免与其它接口时区口径不一致。
 */
export function featurePayload(overrides?: Record<string, boolean>): {
  ok: true;
  time: string;
  items: FeatureItem[];
  summary: { total: number; enabled: number };
} {
  const items = featureItems(overrides);
  const summary = featureSummary(overrides);
  return { ok: true, time: formatLocalTime(), items, summary };
}
