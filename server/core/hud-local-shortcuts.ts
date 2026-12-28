// SPDX-License-Identifier: MIT
// Pure zero-LLM local deterministic Windows shortcut matcher for TARS Live HUD.
// Strictly whitelisted safe actions only (zero arbitrary commands/paths/shell metacharacters).

export type LocalShortcutAction =
  | { readonly kind: 'hotkey'; readonly combo: string }
  | { readonly kind: 'key'; readonly key: string }
  | { readonly kind: 'scroll'; readonly delta: number }
  | { readonly kind: 'open_app'; readonly app: 'calc.exe' | 'notepad.exe' | 'explorer.exe' }
  | { readonly kind: 'open_uri'; readonly uri: 'ms-settings:' | 'ms-settings:sound' | 'ms-settings:display' | 'ms-settings:network' };

export type LocalShortcutMatch =
  | {
      readonly matched: true;
      readonly id: string;
      readonly label: string;
      readonly reply: string;
      readonly action: LocalShortcutAction;
    }
  | { readonly matched: false };

interface ShortcutRule {
  readonly id: string;
  readonly label: string;
  readonly reply: string;
  readonly pattern: RegExp;
  readonly action: LocalShortcutAction;
}

const COMPOUND_RE = /(然后|接着|再帮我|再点|并|并且|顺便|之后|同时|帮我找|帮我搜|搜一下|写一段)/;

const RULES: ReadonlyArray<ShortcutRule> = [
  // Volume
  {
    id: 'volume_up',
    label: '调大音量',
    reply: '好，音量调大一点。',
    pattern: /^(?:帮我)?(?:调大音量|音量调大|音量大一点|声音大一点|大声一点|volume\s*up)$/i,
    action: { kind: 'key', key: 'volume_up' },
  },
  {
    id: 'volume_down',
    label: '调小音量',
    reply: '好，音量调小一点。',
    pattern: /^(?:帮我)?(?:调小音量|音量调小|音量小一点|声音小一点|小声一点|volume\s*down)$/i,
    action: { kind: 'key', key: 'volume_down' },
  },
  {
    id: 'volume_mute',
    label: '切换静音',
    reply: '好，已切换静音。',
    pattern: /^(?:帮我)?(?:静音|取消静音|解除静音|mute|unmute)$/i,
    action: { kind: 'key', key: 'volume_mute' },
  },

  // Scroll
  {
    id: 'scroll_down',
    label: '向下滚动',
    reply: '往下滚一点。',
    pattern: /^(?:帮我)?(?:往下滚(?:一点|一下)?|向下滚动?|下翻|scroll\s*down)$/i,
    action: { kind: 'scroll', delta: -600 },
  },
  {
    id: 'scroll_up',
    label: '向上滚动',
    reply: '往上滚一点。',
    pattern: /^(?:帮我)?(?:往上滚(?:一点|一下)?|向上滚动?|上翻|scroll\s*up)$/i,
    action: { kind: 'scroll', delta: 600 },
  },

  // Editing / Browser / Window Hotkeys
  {
    id: 'copy',
    label: '复制',
    reply: '已复制。',
    pattern: /^(?:帮我)?(?:复制(?:一下)?|copy)$/i,
    action: { kind: 'hotkey', combo: 'ctrl+c' },
  },
  {
    id: 'paste',
    label: '粘贴',
    reply: '已粘贴。',
    pattern: /^(?:帮我)?(?:粘贴(?:一下)?|paste)$/i,
    action: { kind: 'hotkey', combo: 'ctrl+v' },
  },
  {
    id: 'undo',
    label: '撤销',
    reply: '已撤销。',
    pattern: /^(?:帮我)?(?:撤销(?:一下)?|撤回(?:一下)?|undo)$/i,
    action: { kind: 'hotkey', combo: 'ctrl+z' },
  },
  {
    id: 'redo',
    label: '重做',
    reply: '已重做。',
    pattern: /^(?:帮我)?(?:重做(?:一下)?|恢复刚才的|redo)$/i,
    action: { kind: 'hotkey', combo: 'ctrl+y' },
  },
  {
    id: 'save',
    label: '保存',
    reply: '已保存。',
    pattern: /^(?:帮我)?(?:保存(?:一下)?|save)$/i,
    action: { kind: 'hotkey', combo: 'ctrl+s' },
  },
  {
    id: 'select_all',
    label: '全选',
    reply: '已全选。',
    pattern: /^(?:帮我)?(?:全选(?:一下)?|select\s*all)$/i,
    action: { kind: 'hotkey', combo: 'ctrl+a' },
  },
  {
    id: 'refresh',
    label: '刷新',
    reply: '已刷新。',
    pattern: /^(?:帮我)?(?:刷新(?:一下|页面)?|refresh|reload)$/i,
    action: { kind: 'hotkey', combo: 'ctrl+r' },
  },
  {
    id: 'close_tab',
    label: '关闭标签页',
    reply: '已关闭当前标签页。',
    pattern: /^(?:帮我)?(?:关闭?(?:这个|当前)?标签页|close\s*tab)$/i,
    action: { kind: 'hotkey', combo: 'ctrl+w' },
  },
  {
    id: 'new_tab',
    label: '新建标签页',
    reply: '已新建标签页。',
    pattern: /^(?:帮我)?(?:新建|打开)(?:一个)?标签页$|^new\s*tab$/i,
    action: { kind: 'hotkey', combo: 'ctrl+t' },
  },
  {
    id: 'switch_window',
    label: '切换窗口',
    reply: '已切换窗口。',
    pattern: /^(?:帮我)?(?:切换?窗口|换个窗口|alt\s*tab)$/i,
    action: { kind: 'hotkey', combo: 'alt+tab' },
  },
  {
    id: 'show_desktop',
    label: '显示桌面',
    reply: '已回到桌面。',
    pattern: /^(?:帮我)?(?:回到桌面|返回桌面|显示桌面|回桌面|show\s*desktop)$/i,
    action: { kind: 'hotkey', combo: 'win+d' },
  },
  {
    id: 'minimize_all',
    label: '最小化所有',
    reply: '已最小化所有窗口。',
    pattern: /^(?:帮我)?(?:最小化所有(?:窗口)?|全部最小化|minimize\s*all)$/i,
    action: { kind: 'hotkey', combo: 'win+m' },
  },

  // Strictly whitelisted safe Windows apps & ms-settings URIs
  {
    id: 'open_calc',
    label: '打开计算器',
    reply: '已打开计算器。',
    pattern: /^(?:帮我)?(?:打开|启动|开个?)?计算器$/i,
    action: { kind: 'open_app', app: 'calc.exe' },
  },
  {
    id: 'open_notepad',
    label: '打开记事本',
    reply: '已打开记事本。',
    pattern: /^(?:帮我)?(?:打开|启动|开个?)?记事本$/i,
    action: { kind: 'open_app', app: 'notepad.exe' },
  },
  {
    id: 'open_explorer',
    label: '打开文件管理器',
    reply: '已打开资源管理器。',
    pattern: /^(?:帮我)?(?:打开|启动)?(?:资源管理器|文件管理器|我的电脑|此电脑)$/i,
    action: { kind: 'open_app', app: 'explorer.exe' },
  },
  {
    id: 'open_settings',
    label: '打开系统设置',
    reply: '已打开系统设置。',
    pattern: /^(?:帮我)?打开(?:系统|Windows\s*)?设置$/i,
    action: { kind: 'open_uri', uri: 'ms-settings:' },
  },
  {
    id: 'open_sound_settings',
    label: '打开声音设置',
    reply: '已打开声音设置。',
    pattern: /^(?:帮我)?打开(?:声音|音频)设置$/i,
    action: { kind: 'open_uri', uri: 'ms-settings:sound' },
  },
  {
    id: 'open_display_settings',
    label: '打开显示设置',
    reply: '已打开显示设置。',
    pattern: /^(?:帮我)?打开(?:显示|屏幕|分辨率)设置$/i,
    action: { kind: 'open_uri', uri: 'ms-settings:display' },
  },
  {
    id: 'open_network_settings',
    label: '打开网络设置',
    reply: '已打开网络设置。',
    pattern: /^(?:帮我)?打开(?:网络|Wi-?Fi)设置$/i,
    action: { kind: 'open_uri', uri: 'ms-settings:network' },
  },
];

/**
 * Matches strictly whitelisted, single-step deterministic Windows shortcuts so they
 * execute in <20ms locally without waking the LLM/DSH.
 */
export function matchLocalShortcut(text: string): LocalShortcutMatch {
  const cleaned = String(text || '')
    .trim()
    .replace(/[。！!？?，,、；;：:\s]+$/g, '')
    .replace(/^[嗯啊哦呀唉好行]+[,，\s]*/g, '')
    .trim();
  if (!cleaned || cleaned.length > 24) return { matched: false };
  if (COMPOUND_RE.test(cleaned)) return { matched: false };

  for (const rule of RULES) {
    if (rule.pattern.test(cleaned)) {
      return {
        matched: true,
        id: rule.id,
        label: rule.label,
        reply: rule.reply,
        action: rule.action,
      };
    }
  }
  return { matched: false };
}
