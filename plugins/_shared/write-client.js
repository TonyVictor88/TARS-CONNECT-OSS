/**
 * write-client · 统一写闸调用器 + 内联二次确认（_shared 共享层）
 *
 * 消灭各插件手写 /api/tokens 带来的族名大小写漂移、缺 passthroughErrors、连点重放与按钮卡死：
 *  - 按 lockKey 进程内防连点互斥；
 *  - 自动签发一次性 POST /api/tokens（family 小写归一、action 按需透传、passthroughErrors:true），
 *    带 x-tars-token 发起写请求；
 *  - 自动管理触发按钮 disabled 与临时文案，finally 必恢复原状态与原文案；
 *  - 统一把 403(token_invalid/origin_mismatch) / 409(busy) / 400(action_not_allowed) /
 *    超时 / 网络错误译为可读中文 error，返回 { ok, status, data, error }。
 *
 * 通道：优先取 ctx.api.post（宿主受控通道）；离线测试可注入 fake api.post。
 * 令牌只走签发接口，不在本模块持久化、不进 localStorage / sessionStorage。
 *
 * 安全口径：零 innerHTML / outerHTML / insertAdjacentHTML / document.write；零裸 #hex 与数值 rgba()；
 * 样式只改 disabled 与语义类名，颜色一律交给 CSS。全程不调用阻塞式 window.confirm。
 */

'use strict';

/* 进程内防连点锁集合：同一 lockKey 在飞期间重复调用直接判忙。 */
const LOCKS = new Set();

/**
 * 已知业务码 → 人话中文；未知有码回落「操作失败 · <原始码>」；无码兜底通用提示。
 * detail（后端补充说明）非空时追加在后。
 */
function humanizeError(raw, detail) {
  let desc;
  switch (raw) {
    case 'token_invalid':
      desc = '访问令牌已失效，请刷新页面后重试';
      break;
    case 'origin_mismatch':
      desc = '来源校验未通过（非本机同源访问）';
      break;
    case 'content_type':
      desc = '请求格式不正确（非 JSON）';
      break;
    case 'busy':
    case 'lock_busy':
      desc = '操作正在处理中，请稍候再试';
      break;
    case 'action_not_allowed':
      desc = '当前操作未被允许（动作不在白名单）';
      break;
    case 'request_timeout':
      desc = '请求超时，后端未在时限内响应';
      break;
    case 'aborted':
      desc = '请求已被取消';
      break;
    case 'network_unavailable':
      desc = '网络不可用，请检查服务是否在线';
      break;
    default:
      desc = raw ? `操作失败 · ${raw}` : '操作失败（后端未返回错误码）';
  }
  if (detail && typeof detail === 'string' && detail.trim() !== '') {
    desc += ' · ' + detail.trim();
  }
  return desc;
}

/** 解析请求通道：优先宿主 ctx.api.post；离线测试注入 fake api.post。 */
function resolvePost(ctx) {
  if (ctx && ctx.api && typeof ctx.api.post === 'function') return ctx.api.post;
  return null;
}

/** 读取响应 JSON；非 JSON / 空体回落 null，不抛。 */
async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * 走统一五道写闸：现签一次性 token → 带 token 发起写请求 → 翻译错误。
 *
 * @param {object}   ctx              宿主上下文；可含 api.post 受控通道。
 * @param {object}   opts
 * @param {string}   opts.pluginId     令牌绑定插件 id。
 * @param {string}   opts.family       令牌动作族（签发时小写归一）。
 * @param {string}  [opts.action]       按需透传的具体动作；缺省回退 family。
 * @param {string}   opts.url          写请求相对路径（/api/...）。
 * @param {string}  [opts.method='POST']
 * @param {unknown} [opts.body]        写请求 JSON 体。
 * @param {object}  [opts.buttonEl]     触发按钮；自动管理 disabled 与临时文案。
 * @param {string}  [opts.lockKey]     进程内防连点互斥键。
 * @param {number}  [opts.timeoutMs=15000]
 * @param {string}  [opts.busyText='执行中…']
 * @param {boolean} [opts.deliveryReceipt] 失败时仅向调用方透出已记录或回执未知两个标志。
 * @param {AbortSignal}[opts.signal]   外部取消信号。
 * @returns {Promise<{ ok: boolean, status: number, data: unknown, error: string | null }>}
 */
export async function postWithWriteGate(ctx, opts = {}) {
  const {
    pluginId,
    family,
    action,
    url,
    method = 'POST',
    body,
    buttonEl,
    lockKey,
    timeoutMs = 15000,
    busyText = '执行中…',
    signal,
  } = opts;

  const lock = lockKey || null;

  /* 1. 进程内防连点互斥：在飞期间重复调用直接判忙。 */
  if (lock && LOCKS.has(lock)) {
    return { ok: false, status: 409, data: null, error: humanizeError('busy') };
  }

  /* 2. 按钮过渡态：保存原值，finally 必恢复。 */
  const hadButton = !!buttonEl;
  const originalDisabled = hadButton ? !!buttonEl.disabled : false;
  const originalText = hadButton ? buttonEl.textContent : '';
  if (hadButton) {
    buttonEl.disabled = true;
    buttonEl.textContent = busyText;
  }
  if (lock) LOCKS.add(lock);

  const post = resolvePost(ctx);
  let status = 0;
  let data = null;
  let error = null;
  let sent = false;

  try {
    if (!post) {
      error = humanizeError('network_unavailable');
      return { ok: false, status, data: null, error };
    }

    /* 3. 签发一次性 token：family 小写归一，action 按需透传；passthroughErrors 透出业务错误体。 */
    const tokenAction = String(action || family || '').trim().toLowerCase();
    const tokenRes = await post('/api/tokens', { pluginId, action: tokenAction }, { passthroughErrors: true });

    const tokenJson = tokenRes && typeof tokenRes === 'object' ? tokenRes : null;
    status = Number(tokenRes && tokenRes.httpStatus) || (tokenRes && Number.isFinite(Number(tokenRes.status)) ? Number(tokenRes.status) : 0);
    if (!tokenJson || tokenJson.ok !== true || typeof tokenJson.token !== 'string' || tokenJson.token === '') {
      const errorCode = tokenJson && typeof tokenJson.error === 'string' ? tokenJson.error : 'token_failed';
      error = humanizeError(errorCode, tokenJson && tokenJson.detail);
      return { ok: false, status, errorCode, data: null, error };
    }
    const token = tokenJson.token;

    /* 4. 带 x-tars-token 发起写请求。 */
    sent = true;
    const writeRes = await post(url, body == null ? {} : body, {
      token,
      timeoutMs: Number(timeoutMs) || 15000,
      passthroughErrors: true,
      ...(opts.deliveryReceipt === true ? { deliveryReceipt: true } : {}),
      signal,
    });

    const writeJson = writeRes && typeof writeRes === 'object' ? writeRes : null;
    const writeHttpStatus = Number(writeRes && writeRes.httpStatus);
    status = Number.isFinite(writeHttpStatus) && writeHttpStatus > 0
      ? writeHttpStatus
      : (writeRes && Number.isFinite(Number(writeRes.status)) ? Number(writeRes.status) : status);
    if (writeJson && writeJson.ok === false) {
      const errorCode = typeof writeJson.error === 'string' ? writeJson.error : null;
      error = humanizeError(writeJson.error, writeJson.detail);
      const receipt = opts.deliveryReceipt === true
        ? { recorded: writeJson.recorded === true, deliveryUnknown: writeJson.deliveryUnknown === true }
        : null;
      return { ok: false, status, errorCode, data: receipt, error };
    }
    data = writeJson == null ? null : writeJson;
    return { ok: true, status, data, error: null };
  } catch (err) {
    /* 通道抛错：外部主动取消记 aborted，其余按超时 / 网络异常翻译。 */
    if (signal && signal.aborted) {
      error = humanizeError('aborted');
    } else if (err && (err.name === 'AbortError' || /abort|timeout/i.test(String(err.name || '')))) {
      error = humanizeError('request_timeout', err && err.message);
    } else {
      error = humanizeError('network_unavailable', err && err.message);
    }
    status = 0;
    const receipt = sent && opts.deliveryReceipt === true ? { deliveryUnknown: true } : null;
    return { ok: false, status, data: receipt, error };
  } finally {
    /* 5. 锁与按钮必恢复。 */
    if (lock) LOCKS.delete(lock);
    if (hadButton) {
      buttonEl.disabled = originalDisabled;
      buttonEl.textContent = originalText;
    }
  }
}

/**
 * 内联二次确认：首点进入待确认态，ttlMs 内第二点才触发 onConfirm；超时自动复位原文案与样式。
 * 不弹阻塞式 window.confirm；样式只切语义类名 is-confirming，颜色交给 CSS。
 *
 * @param {object}  buttonEl            触发按钮。
 * @param {object}  [opts]
 * @param {string}  [opts.confirmText='再点确认'] 待确认态文案。
 * @param {number}  [opts.ttlMs=3000]   待确认态存活时长（ms），超时自动复位。
 * @returns {{ el: object|null, arm: Function, reset: Function, onClick: Function, armed: boolean }}
 */
export function createInlineConfirm(buttonEl, { confirmText = '再点确认', ttlMs = 3000 } = {}) {
  const el = buttonEl || null;
  const originalText = el ? el.textContent : '';
  const originalDisabled = el ? !!el.disabled : false;
  let armed = false;
  let timer = null;
  let onConfirm = null;

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function reset() {
    armed = false;
    clearTimer();
    if (!el) return;
    el.textContent = originalText;
    el.disabled = originalDisabled;
    el.classList.remove('is-confirming');
  }

  function scheduleReset() {
    clearTimer();
    timer = setTimeout(reset, Math.max(0, Number(ttlMs) || 3000));
  }

  function handleClick(ev) {
    if (!el) return;
    if (!armed) {
      armed = true;
      el.textContent = confirmText;
      el.classList.add('is-confirming');
      scheduleReset();
      return;
    }
    /* ttlMs 内第二次点：确认，复位并触发回调。 */
    reset();
    if (typeof onConfirm === 'function') onConfirm(ev);
  }

  if (el) el.addEventListener('click', handleClick);

  return {
    el,
    arm: () => handleClick(),
    reset,
    onClick(fn) {
      onConfirm = typeof fn === 'function' ? fn : null;
    },
    get armed() {
      return armed;
    },
  };
}
