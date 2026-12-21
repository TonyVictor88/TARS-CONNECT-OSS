'use strict';

/*
 * alert-group · 告警分组 / 导航分组共享映射（纯常量 + 纯函数）
 *
 * 不做 DOM、不发请求、无顶层副作用；外壳 ui/app.js 与设置面板 settings-panel.js
 * 共用同一份，禁止两处各抄一份映射字面量。本模块不 import 任何面板内核。
 */

export const ALERT_GROUPS = [
  { id: 'bridge', label: '桥切换', targets: ['bridge'] },
  { id: 'snowluma', label: 'SnowLuma', targets: ['snowluma', 'snowluma-ws'] },
  { id: 'tts', label: '语音合成', targets: ['tts', 'vivian-voice'] },
  { id: 'vivian', label: 'DSH', targets: ['vivian'] },
  { id: 'other', label: '其它服务', targets: [] }, // 兜底组：收未归属任何具名组的 id
];

/* 侧栏模块 id → 告警组 id（侧栏条目与告警目标分属两套 id，在此一处收口映射）。 */
export const NAV_GROUP_OF = { bridge: 'bridge', snowluma: 'snowluma', tts: 'tts', vivian: 'vivian' };

function ownedTargetIds() {
  return ALERT_GROUPS.filter((g) => g.id !== 'other').flatMap((g) => g.targets);
}

/* 目标 id 归属组；未知 / 空 id → 'other' 兜底组。 */
export function groupOfTarget(targetId) {
  if (typeof targetId !== 'string' || targetId === '') return 'other';
  const hit = ALERT_GROUPS.find((g) => g.targets.includes(targetId));
  return hit ? hit.id : 'other';
}

/* 按组取目标 id：other 组返回 services 里未归属任何具名组的全部 id；
   具名组只取其 targets 中当前 services 实际出现的 id。 */
export function groupTargets(groupId, services) {
  const svcs = Array.isArray(services) ? services : [];
  const present = new Set(svcs.map((s) => s && s.id).filter(Boolean));
  if (groupId === 'other') {
    const owned = new Set(ownedTargetIds());
    return [...present].filter((id) => !owned.has(id));
  }
  const g = ALERT_GROUPS.find((x) => x.id === groupId);
  return (g ? g.targets : []).filter((id) => present.has(id));
}

/* 目标状态口径：down→bad、degraded→warn、其余（含未知）→ok。 */
export function toneOfTarget(item) {
  const state = item && item.state;
  if (state === 'down') return 'bad';
  if (state === 'degraded') return 'warn';
  return 'ok';
}

function parseAlertWhitelist(raw) {
  if (typeof raw !== 'string' || raw === '') return [];
  return raw.split(',').map((s) => s.trim()).filter((s) => /^[a-z0-9-]{1,32}$/.test(s));
}

/* 组告警汇总：alertIds 空串 = 全部目标参与；非空 = 仅白名单内参与。
   返回 { tone, ok, warn, bad }；tone 取组内最差（bad > warn > ok）。 */
export function groupSummary(groupId, services, alertIds) {
  const svcs = Array.isArray(services) ? services : [];
  const ids = new Set(groupTargets(groupId, svcs));
  const whitelist = parseAlertWhitelist(alertIds);
  const active = svcs.filter((s) => s && ids.has(s.id) && (whitelist.length === 0 || whitelist.includes(s.id)));
  let ok = 0, warn = 0, bad = 0;
  active.forEach((s) => {
    const t = toneOfTarget(s);
    if (t === 'bad') bad++; else if (t === 'warn') warn++; else ok++;
  });
  const tone = bad > 0 ? 'bad' : warn > 0 ? 'warn' : 'ok';
  return { tone, ok, warn, bad };
}
