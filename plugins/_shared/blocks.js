/**
 * 区块构造器（P0-3 渲染内核）：.block/.block-head/.block-title/.block-sub/.block-actions/.block-body/.block-grid 的唯一来源。
 * 插件不得再手写这套骨架；本模块只做 createElement + textContent，无 innerHTML。
 */

'use strict';

/** 栅格列数 → CSS 类（只允许 2/3/4，其余值容错忽略）。 */
const GRID_CLASS = { 2: 'c2', 3: 'c3', 4: 'c4' };

/**
 * 构造一个标准区块。
 * @param {object} ui 壳层 helper（ui.el(tag, className, text)）
 * @param {string} title 区块小标题（反相灯块由 CSS 按 .block-title 渲染）
 * @param {object} [opts]
 * @param {boolean} [opts.bare] 去掉底板与内边距（追加 .is-bare）
 * @param {string} [opts.sub] 标题下副标文案（.block-sub，挂在 head 内 title 之后）
 * @param {HTMLElement[]} [opts.actions] 块头右侧操作节点（.block-actions，逐个 append）
 * @param {2|3|4} [opts.grid] 块内栅格列数；grid 作为内容容器挂在 body 内（body 仍是 .block-body）
 * @returns {{ block: HTMLElement, head: HTMLElement, titleEl: HTMLElement,
 *             subEl: (HTMLElement|undefined), actionsEl: (HTMLElement|undefined),
 *             body: HTMLElement, grid: (HTMLElement|undefined) }}
 */
export function makeBlock(ui, title, opts) {
  const block = ui.el('div', 'block');
  const head = ui.el('div', 'block-head');
  const titleEl = ui.el('div', 'block-title', title);
  head.appendChild(titleEl);

  let subEl;
  let actionsEl;
  if (opts) {
    if (opts.bare === true) block.classList.add('is-bare');

    if (typeof opts.sub === 'string' && opts.sub !== '') {
      subEl = ui.el('div', 'block-sub');
      subEl.textContent = opts.sub;
      head.appendChild(subEl);
    }

    if (Array.isArray(opts.actions) && opts.actions.length > 0) {
      actionsEl = ui.el('div', 'block-actions');
      opts.actions.forEach((node) => {
        if (node instanceof Node) actionsEl.appendChild(node);
      });
      head.appendChild(actionsEl);
    }
  }

  const body = ui.el('div', 'block-body');
  let grid;
  if (opts && opts.grid != null && GRID_CLASS[opts.grid]) {
    grid = ui.el('div', 'block-grid ' + GRID_CLASS[opts.grid]);
    body.appendChild(grid);
  }

  block.appendChild(head);
  block.appendChild(body);

  return { block, head, titleEl, subEl, actionsEl, body, grid };
}
