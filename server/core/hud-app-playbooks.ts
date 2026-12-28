// SPDX-License-Identifier: MIT
// Prefix-Cache-friendly per-app playbooks for TARS Live HUD (inspired by QwenDive v0.2).
// Pure function, zero I/O.

export interface AppPlaybook {
  readonly appId: string;
  readonly hint: string;
}

interface PlaybookEntry {
  readonly appId: string;
  readonly match: RegExp;
  readonly hint: string;
}

const PLAYBOOKS: ReadonlyArray<PlaybookEntry> = [
  {
    appId: 'monument-valley',
    match: /(monument\s*valley|纪念碑谷)/i,
    hint: '【应用剧本: 纪念碑谷】旋转机关优先用 arc 圆弧拖动（半径取窗口高度约 0.06–0.09）；艾达行走或机关转动动画需等待 ≥900ms 再看屏自检，勿连点；小握把可先用 region 做 1:1 放大观察。',
  },
  {
    appId: 'browser',
    match: /(chrome|microsoft\s*edge|\bedge\b|firefox|brave|chromium)/i,
    hint: '【应用剧本: 浏览器】跳转网址优先 ctrl+l 输入；开关标签页用 ctrl+t / ctrl+w；可见文字按钮/链接优先 click_text。',
  },
  {
    appId: 'ide',
    match: /(visual\s*studio\s*code|\bvscode\b|\bcursor\b|antigravity)/i,
    hint: '【应用剧本: IDE】打开文件优先 ctrl+p，命令面板用 ctrl+shift+p；界面明确按钮优先 click_text。',
  },
  {
    appId: 'video',
    match: /(bilibili|哔哩哔哩|youtube|potplayer|\bvlc\b)/i,
    hint: '【应用剧本: 视频播放】播放/暂停用 space，快进/后退用 right / left，全屏切换用 f。',
  },
  {
    appId: 'explorer',
    match: /(文件资源管理器|\bexplorer\b|此电脑)/i,
    hint: '【应用剧本: 资源管理器】返回上一级用 alt+left，聚焦地址栏用 ctrl+l，打开文件/目录用 dclick。',
  },
];

export function resolveAppPlaybook(windowTitle: string, processName?: string): AppPlaybook | null {
  const hay = `${String(windowTitle || '')} ${String(processName || '')}`.trim();
  if (!hay) return null;
  for (const pb of PLAYBOOKS) {
    if (pb.match.test(hay)) {
      return { appId: pb.appId, hint: pb.hint };
    }
  }
  return null;
}
