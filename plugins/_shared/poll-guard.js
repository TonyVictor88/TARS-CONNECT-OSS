/**
 * poll-guard · 统一受控轮询守卫（_shared 共享层）
 *
 * 解决后台标签页空转拉接口、异步轮询重入、页面卸载定时器泄漏三类问题：
 *  1) document.hidden === true 时跳过执行（零后台请求）；
 *  2) root 挂载到的宿主 DOM 被移除（isConnected === false）后自动 stop()；
 *  3) inflight 互斥锁：上一轮异步未返回时绝不重叠发下一轮；
 *  4) visibilitychange 切回前台，且距上次成功执行 >= minResumeGapMs 时补刷一次。
 *
 * 零依赖：不 import 宿主内核；document 未定义（Node 测试环境）时自动降级为纯定时器语义。
 * 安全口径：不碰 innerHTML / outerHTML / insertAdjacentHTML / document.write；不写任何颜色值，
 * 样式一律交给 CSS。
 */

'use strict';

/**
 * 创建一个受控轮询器。
 *
 * @param {object}   opts
 * @param {object}  [opts.root]          宿主 DOM 节点；isConnected === false 时自动 stop。
 * @param {number}   opts.intervalMs     轮询周期（下限 500ms）。
 * @param {Function} opts.task           每轮执行的异步任务；抛错走 onError，不中断轮询。
 * @param {number}  [opts.minResumeGapMs=1500] 切回前台补刷的最小间隔（ms）。
 * @param {Function}[opts.onError]       task 抛错回调。
 * @returns {{ start: Function, stop: Function, trigger: Function }}
 */
export function createPollGuard({ root, intervalMs, task, minResumeGapMs = 1500, onError } = {}) {
  let timer = null;
  let inflight = false;
  let lastRunAt = 0;
  let stopped = false;

  const hasDoc = () => typeof document !== 'undefined' && document !== null;

  async function runOnce(force = false) {
    if (stopped || inflight) return;
    if (root && root.isConnected === false) {
      stop();
      return;
    }
    if (!force && hasDoc() && document.hidden) return;
    inflight = true;
    try {
      await task();
      lastRunAt = Date.now();
    } catch (err) {
      if (typeof onError === 'function') onError(err);
    } finally {
      inflight = false;
    }
  }

  function onVisibility() {
    if (stopped) return;
    if (hasDoc() && document.hidden) return;
    if (Date.now() - lastRunAt >= minResumeGapMs) void runOnce(true);
  }

  function start() {
    if (timer || stopped) return;
    const period = Math.max(500, Number(intervalMs) || 3000);
    timer = setInterval(() => {
      void runOnce(false);
    }, period);
    if (hasDoc()) document.addEventListener('visibilitychange', onVisibility);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (hasDoc()) document.removeEventListener('visibilitychange', onVisibility);
  }

  return {
    start,
    stop,
    trigger: () => runOnce(true),
  };
}
