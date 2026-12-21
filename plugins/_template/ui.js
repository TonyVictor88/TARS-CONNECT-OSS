'use strict';

// 前端页（契约 v1.6 §6 / §15）：default export { stage, render(ctx), update(ctx, host) }。
// - 骨架只走 _shared/blocks.js 的 makeBlock；服务控制只走 _shared/service-control.js，禁止复制整屏。
// - 视觉硬红线（§15.3）：禁 linear/radial-gradient；禁外部 box-shadow（仅 none / var(--rule-glow-*) / inset）；
//   border-radius 每角 ≤2px（原则 0）；颜色只取 ui/styles.css :root token，不自造色值。
//   实心纯底用 var(--bg) / var(--surface)，线用 var(--line) / var(--line-strong)，状态色用 var(--ok)/var(--warn)/var(--bad)。
// - DOM 只用 textContent 与 ui.el；禁用 innerHTML；按钮走 span[role=button]，不写 el('button') 字面量。
// - 列表刷新必须 upsert，不整块重建；页面状态挂在 render 返回的 root 上，不持模块级节点引用。
// - 选中态（契约 v1.6 §15.6 / W30-5）：切换 / 筛选 / tab 的「选中」一律复用壳层控件 —— 主按钮型用
//   .opt-btn + is-active（动态 classList.toggle），筛选片用 .filter-chip + is-active，或用 aria 的
//   aria-checked="true" / aria-pressed="true" 表达选中；选中态必须实心不透明底 + 高对比前景（≥4.5:1），
//   不许靠 is-ghost 描边冒充，也不许用 hover 底色顶替。静态徽章 / 计数 / 版本号禁挂 is-active；
//   空 / 不可用动作走 aria-disabled="true"，不拿 aria-checked 冒充；破坏性动作二次确认走壳层 .is-armed。
//   选中配色只取 :root token，插件目录内不自写渐变 / 外部阴影 / 大圆角。计算样式层由
//   tools/verify/k14-judge.mjs 的 judgeActiveStates() 复核（离线静态项见 plugin-check 选中态两项）。

import { makeBlock } from '../_shared/blocks.js';

export default {
  stage: 'P1',

  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'page-section');

    // 页面骨架唯一来源：_shared/blocks.js → makeBlock（标题 / 副标 / 操作位 / 块体）。
    const { block, body } = makeBlock(ui, '示例插件', { sub: '一句话副标题' });
    body.appendChild(ui.el('div', 'leader', '替换为本页内容'));
    root.appendChild(block);

    root.__templateState = { lastSig: '' };
    return root;
  },

  async update(ctx, host) {
    // 轮询增量更新：签名未变则零 DOM 变化；按需实现。
    const st = host && host.__templateState;
    if (!host || !st) return;
  },
};
