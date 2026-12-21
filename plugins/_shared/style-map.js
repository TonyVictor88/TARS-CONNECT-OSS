'use strict';

/**
 * theme.style 设置值 → <html data-style> DOM 属性值 的唯一映射真源。
 *
 * 设置枚举（落盘 / server/config.ts SETTINGS_SCHEMA）：'tui' | 'm3'。
 * DOM 属性值：'tui' | 'oled'（设置档 'm3' 映射到 'oled'）。
 *
 * 面板与壳层（ui/app.js boot / settings-changed 回读）都必须从本模块导入
 * applyStyle()，禁止在各自文件里再定义一份映射表；未知 / 缺失值回落 'tui'。
 */

/** 设置值 → dataset.style 值（冻结，运行期不可改）。 */
export const STYLE_TO_DATASET = Object.freeze({
  tui: 'tui',
  m3: 'oled',
});

/** 未知 / 缺失 / 非法值回落默认档 'tui'（保持现有 TUI 外观）。 */
export function datasetForStyle(style) {
  return STYLE_TO_DATASET[style] ?? 'tui';
}

/** 把设置值映射后写到 <html> 的 data-style；本模块是该属性的唯一写入口。 */
export function applyStyle(style) {
  document.documentElement.dataset.style = datasetForStyle(style);
}

/** TUI 字号允许值（px，与 server/config.ts SETTINGS_SCHEMA['theme.tuiFontSize'] 对齐）。 */
export const TUI_FONT_SIZES = Object.freeze([11, 12, 13, 14, 15, 16]);
export const DEFAULT_TUI_FONT_SIZE = 12;

/** 非法 / 缺失值回落默认 12px。 */
export function normalizeTuiFontSize(size) {
  const n = Number(size);
  return TUI_FONT_SIZES.includes(n) ? n : DEFAULT_TUI_FONT_SIZE;
}

/** 将 TUI 字号写入 <html> dataset 与 CSS 变量 --tui-font-size（供 .tui-scope 消费）。 */
export function applyTuiFontSize(size) {
  const px = normalizeTuiFontSize(size);
  document.documentElement.dataset.tuiFontSize = String(px);
  document.documentElement.style.setProperty('--tui-font-size', `${px}px`);
}
