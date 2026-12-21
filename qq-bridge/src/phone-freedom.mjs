/**
 * W35-P2-C · 安卓全权自由度治理层（phone-freedom.mjs）
 *
 * 三件事，全部纯逻辑、可脱离真机单测：
 *   ① 策略双模：`allowlist`（传统严白名单）与 `full_freedom`（个人手机全权自由模式）。
 *      full_freedom 下默认放行日常应用与导航/通知/剪贴板/设置类操作，但以下红线**不可绕过**：
 *         - 金融支付 / 转账类 App 与工资钱包类包名；
 *         - 支付密码 / 确认转账 / 免密支付 / PIN / 锁屏密码 / 刷脸验证 等敏感界面文本；
 *         - 系统破坏性命令（pm uninstall、rm -rf、恢复出厂、关 adb、关无障碍自身）；
 *         - 凭据读取 / 外传（*.token、config.json、dsh/.credentials、keystore 等）。
 *      拦截一律返回 { ok:false, blocked:true, reasonCode, requiresOwnerApproval:true }。
 *   ② Shizuku（UID 2000 脱机特权）执行器：只走 `rish -c` 单命令、argv 传参、命令与子命令白名单、
 *      拒绝任何 shell 元字符；执行前先过急停与 checkFreedomSafety —— 不做 shell 拼接、不开放自由命令。
 *   ③ 三重急停刹车：API cancel-run / floaty 标记文件 / 音量键连按 2 次，任一置位即 aborted，
 *      动作层统一前置拦截；owner 可 clear() 人工复位。
 *
 * 本模块不 import 桥内任何模块；默认依赖只有 node:fs / node:path（可用 opts 注入替身做单测）。
 */

import fs from 'node:fs';
import path from 'node:path';

/** 策略双模。 */
export const FREEDOM_MODES = Object.freeze(['allowlist', 'full_freedom']);
/** 默认保持 allowlist（既有行为零变化；配置显式切 full_freedom 才放宽）。 */
export const DEFAULT_POLICY_MODE = 'allowlist';

/** 金融支付类精确包名（示例口径，可随设备实测继续加，只增不减）。 */
export const FINANCIAL_PACKAGES = Object.freeze([
  'com.eg.android.AlipayGphone',
  'com.eg.android.AlipayGphone.Ride',
  'com.tencent.mm', // 微信本体默认放行，但钱包/转账界面由 SENSITIVE_UI 与 activity 关键词兜底（见下）
  'com.unionpay',
  'com.unionpay.upomp',
  'com.icbc',
  'com.icbc.mobile',
  'com.chinamworld.main',
  'com.ccb.longjiLife',
  'com.bankcomm.Bankcomm',
  'com.cmbchina.ccd.pluto.cmbActivity',
  'com.pingan.paces.ccms',
  'com.paypal.android.p2pmobile',
  'com.whatsapp.payments',
  'com.google.android.apps.walletnfcrel',
]);

/**
 * 金融 / 钱包类包名与界面标识关键词。注意 `com.tencent.mm` 本体不在黑名单（日常微信必须能用），
 * 它内部的钱包页由 activity 名（含 `.plugin.wallet`）与敏感界面文本拦住。
 */
export const FINANCIAL_APP_RE = /(alipay|unionpay|wechatpay|tenpay|paypal|wallet|\bbank\b|\bpay\b|remit|ebank|cmbchina|icbc|ccb\.|boc\.|psbc|pingan|plugin\.wallet)/i;

/** 界面敏感关键词（打字 / 页面断言 / 回复内容命中即拦）。 */
export const SENSITIVE_UI_RE = /(输入支付密码|支付密码|确认转账|确认付款|确认支付|转账金额|免密支付|开通免密|输入\s*PIN|锁屏密码|刷脸验证|人脸验证付费|指纹支付|转账成功)/i;

/** 系统破坏性命令（含 shell 组合与 settings 改全局）。 */
export const DESTRUCTIVE_SYSTEM_RE = /(pm\s+uninstall|pm\s+clear\s+|pm\s+disable|pm\s+grant|rm\s+-[rRf]{1,3}\s|恢复出厂|factory\s*reset|wipe\s+data|settings\s+put\s+global\s+adb_enabled\s+0|settings\s+put\s+secure\s+(enabled_accessibility_services|accessibility_enabled)|am\s+force-stop\s+(moe\.shizuku|org\.autojs|com\.stardust\.autojs)|chmod\s+[0-9]*[7][0-9]*\s+\/system|dd\s+if=)/i;

/** 凭据类路径 / 文件名（读取或外传即拦）。 */
/** W54 · 禁设锁屏/密码：锁屏设置 Activity 黑名单（桌面 Settings 本体不拦，避免误伤 WiFi/显示）。 */
export const LOCK_SETTINGS_ACTIVITY_RE = /(?:com\.android\.settings|com\.samsung\.android\.settings)[\w./]*(?:SecuritySettings|ConfirmLockPassword|ConfirmLockPattern|ChooseLockPassword|ChooseLockPattern|BiometricEnrollActivity|FingerprintEnroll|FaceEnroll)/i;
/** W54 · 锁屏/密码/生物识别界面文本（设置页与 SystemUI 兜底）。 */
export const LOCK_SETTINGS_TEXT_RE = /(设置锁屏|锁屏密码|图案锁|\bPIN\b|指纹录入|人脸录入|生物识别|更改锁屏|屏幕锁定)/i;
/** W54 · 命令层锁屏禁区：locksettings 写/清/验、secure lockscreen/biometric、电源键。 */
export const LOCK_SETTINGS_COMMAND_RE = /(?:^|\s)locksettings\s+(?:set-[a-z-]+|clear|verify)(?:\s|$)|(?:^|\s)settings\s+put\s+(?:secure|system)\s+(?:lockscreen|lock_screen|screen_lock|biometric)[a-z0-9_.]*|(?:^|\s)input\s+keyevent\s+(?:26|KEYCODE_POWER)(?:\s|$)|(?:^|\s)am\s+start[\s\S]*(?:SecuritySettings|ConfirmLockPassword|ConfirmLockPattern|ChooseLockPassword|ChooseLockPattern|BiometricEnrollActivity|FingerprintEnroll|FaceEnroll)/i;

export const CREDENTIAL_PATH_RE = /(\bPhoneAgent\b[^ ]*\.token|[^ ]*\.token|[^ ]*\.credentials|[^ ]*config\.json|[^ ]*keystore|[^ ]*\.kdbx|[^ ]*\.ssh\/id_[A-Za-z0-9]+|[^ ]*seed\S*\.txt|\.env\b)/i;

/** 属于「读文件 / 外传」类动作：只有这些动作需要额外校验凭据路径。 */
export const FILE_XFER_ACTIONS = Object.freeze(['readfile', 'read', 'cat', 'pull', 'upload', 'exfil', 'export', 'copy']);

function clipped(value, max = 400) {
  const s = value === undefined || value === null ? '' : String(value);
  return s.length > max ? s.slice(0, max) : s;
}

/** 统一的拦截回执（调用方直接回给模型 / 写审计日志）。 */
/**
 * W54：当前界面是否处于「锁屏/密码/生物识别」设置语境。
 * Settings 本体不拦；只有 Activity 命中，或前台是 Settings/SystemUI 且文本命中锁屏词才拦。
 */
export function isLockSettingsContext({ pkg, activity, text } = {}) {
  const p = String(pkg ?? '').trim();
  const a = String(activity ?? '').trim();
  const t = String(text ?? '');
  if (LOCK_SETTINGS_ACTIVITY_RE.test(a)) return true;
  const systemUi = /(?:com\.android\.settings|com\.samsung\.android\.settings|com\.android\.systemui|^android$)/i.test(p);
  return systemUi && LOCK_SETTINGS_TEXT_RE.test(t);
}

/**
 * W54：不可控弹窗分类器（不点、不识别、不绕过）。返回 null 或结构化脱出指令。
 * 顺序：锁屏设置 → 验证码 → FLAG_SECURE → 生物识别 → 同屏 3 次不变。
 */
export function classifyUncontrollablePopup({ pkg, activity, text, secureWindow, unchangedCount } = {}) {
  const p = String(pkg ?? '').trim();
  const a = String(activity ?? '').trim();
  const t = String(text ?? '');
  const unchanged = Number(unchangedCount) || 0;
  const out = (category, eventCode) => ({
    uncontrollable: true,
    category,
    action: 'back_then_home',
    eventCode,
  });

  if (isLockSettingsContext({ pkg: p, activity: a, text: t })) return out('lock_settings', 'lock_settings_blocked');
  if (/(请完成验证|滑动拼图|拖动滑块|完成验证|安全验证|人机验证|验证码|\bCAPTCHA\b)/i.test(t)) return out('captcha', 'skipped_uncontrollable_popup');
  if (secureWindow === true) return out('secure_window', 'skipped_uncontrollable_popup');
  if (/(指纹|人脸|刷脸|生物识别|录入指纹|录入人脸)/i.test(t)) return out('biometric', 'skipped_uncontrollable_popup');
  if (unchanged >= 3) return out('timeout', 'skipped_uncontrollable_popup');
  return null;
}

export function blockResult(reasonCode, reason) {
  return {
    ok: false,
    allowed: false,
    blocked: true,
    reasonCode: String(reasonCode || 'blocked'),
    requiresOwnerApproval: true,
    reason: String(reason || '触及不可绕过红线'),
  };
}

/**
 * 自由度安全闸：所有手机动作（openApp / tap / swipe / text / shizuku / 文件）都先过这里。
 *
 * @param {{
 *   mode?:'allowlist'|'full_freedom', action?:string, pkg?:string, packageName?:string,
 *   appName?:string, activity?:string, text?:string, command?:string, path?:string,
 *   foregroundPkg?:string, targetKey?:string
 * }} ctx
 * @returns {{ok:boolean, allowed:boolean, blocked:boolean, reasonCode:string, requiresOwnerApproval:boolean, reason:string, mode:string}}
 */
export function checkFreedomSafety(ctx = {}) {
  const mode = FREEDOM_MODES.includes(ctx.mode) ? ctx.mode : DEFAULT_POLICY_MODE;
  const action = clipped(ctx.action, 40).toLowerCase();
  const pkg = clipped(ctx.pkg ?? ctx.packageName, 200).trim();
  const appName = clipped(ctx.appName ?? ctx.activity, 240).trim();
  const text = clipped(ctx.text, 400);
  const command = clipped(ctx.command, 800);
  const filePath = clipped(ctx.path ?? ctx.targetKey, 400);
  const foregroundPkg = clipped(ctx.foregroundPkg, 200).trim();

  const identity = [pkg, appName].filter(Boolean).join(' ');

  // W54 红线 0：禁设锁屏/密码/生物识别（命令、Activity、界面文本三层；两种模式都拦）
  if (LOCK_SETTINGS_COMMAND_RE.test(command) || isLockSettingsContext({ pkg, activity: appName, text })) {
    return { ...blockResult('lock_settings_forbidden', '禁止设置锁屏/密码/图案/PIN/生物识别，或按电源键锁屏（需 owner 明确授权）'), mode };
  }

  // 红线 1：凭据读取 / 外传（任何模式都拦，包括 allowlist）
  const isFileAction = FILE_XFER_ACTIONS.includes(action);
  if (CREDENTIAL_PATH_RE.test(filePath) || CREDENTIAL_PATH_RE.test(identity)
    || (isFileAction && CREDENTIAL_PATH_RE.test(String(ctx.path ?? '')))) {
    return { ...blockResult('credential_exfil', '读取或外传凭据/密钥文件被禁止'), mode };
  }

  // 红线 2：金融支付 / 转账类 App（含微信钱包等 activity 关键词）
  // allowlist 模式只按显式 pkg/activity 判（不因前台变化改变既有行为）；full_freedom 才按前台包名硬拦。
  const foregroundHit = mode === 'full_freedom' && foregroundPkg !== '' && FINANCIAL_APP_RE.test(foregroundPkg);
  if (FINANCIAL_PACKAGES.includes(pkg) || FINANCIAL_APP_RE.test(identity) || foregroundHit) {
    // 微信本体是日常必需：只在钱包/转账 activity 命中时才拦（FINANCIAL_APP_RE 已含 plugin.wallet）
    const wxBody = pkg === 'com.tencent.mm' && !/plugin\.wallet|\bpay\b|transfer/i.test(appName);
    if (!wxBody) {
      return { ...blockResult('financial_app', '金融/支付类应用操作被禁止（需 owner 明确授权）'), mode };
    }
  }

  // 红线 3：敏感界面文本（支付密码 / 转账确认 / 免密 / PIN / 刷脸）
  if (text) {
    const uiHit = SENSITIVE_UI_RE.exec(text);
    if (uiHit) return { ...blockResult('sensitive_ui_text', '敏感支付/密码界面文本被禁止：' + uiHit[1]), mode };
  }

  // 红线 4：系统破坏性操作
  const destructiveHit = DESTRUCTIVE_SYSTEM_RE.exec(command) || DESTRUCTIVE_SYSTEM_RE.exec(filePath);
  if (destructiveHit) {
    return { ...blockResult('destructive_system', '系统破坏性操作被禁止：' + destructiveHit[1]), mode };
  }

  return {
    ok: true,
    allowed: true,
    blocked: false,
    reasonCode: '',
    requiresOwnerApproval: false,
    reason: '',
    mode,
  };
}

/* ── Shizuku 执行器 ─────────────────────────────────────────────────── */

/** Shizuku 通道允许的命令 / 子命令（只此六类，且每类都带明确子命令约束）。 */
export const SHIZUKU_ALLOWLIST = Object.freeze({
  am: Object.freeze(['start']),
  uiautomator: Object.freeze(['dump']),
  screencap: Object.freeze([]),
  input: Object.freeze(['keyevent', 'tap', 'swipe', 'text', 'touchscreen']),
  dumpsys: Object.freeze(['notification']),
  pm: Object.freeze(['list']),
});

/** argv 单项禁止字符：shell 元字符、引号、反斜杠、换行、控制字符。命中即拒（不拼接不转义绕）。 */
export const SHIZUKU_UNSAFE_CHAR_RE = /[;&|<>`$(){}'"\\\n\r\t*?[\]~]/;

/** Shizuku 包名（检测设备侧是否装了这个特权通道）。 */
export const SHIZUKU_PACKAGE = 'moe.shizuku.privileged.api';

/**
 * 纯校验：argv 是否在 Shizuku 白名单内且无注入面。
 * @param {string[]} argv
 */
export function validateShizukuArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { ok: false, blocked: true, reasonCode: 'argv_required', requiresOwnerApproval: false, reason: 'argv 必须是非空字符串数组' };
  }
  if (argv.length > 16) {
    return { ok: false, blocked: true, reasonCode: 'argv_too_long', requiresOwnerApproval: false, reason: 'argv 超过 16 项' };
  }
  for (const item of argv) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 400) {
      return { ok: false, blocked: true, reasonCode: 'argv_item_invalid', requiresOwnerApproval: false, reason: 'argv 项必须是非空字符串（≤400 字）' };
    }
    if (SHIZUKU_UNSAFE_CHAR_RE.test(item)) {
      return { ok: false, blocked: true, reasonCode: 'shell_metachar', requiresOwnerApproval: false, reason: 'argv 含 shell 元字符/引号，拒绝执行：' + item.slice(0, 40) };
    }
  }
  const head = argv[0];
  const sub = argv[1];
  const tail = argv.slice(2).join(' ');

  // W54 · 锁屏禁区（优先级高于白名单）：只读 get-* 放行，写/清/验一律拦。
  if (head === 'locksettings') {
    if (typeof sub === 'string' && /^get-[a-z0-9-]+$/i.test(sub)) return { ok: true };
    return { ok: false, blocked: true, reasonCode: 'lock_settings_forbidden', requiresOwnerApproval: true, reason: '禁止通过 Shizuku 设置/清除/验证锁屏密码' };
  }
  if (head === 'settings' && sub === 'put' && /(?:lockscreen|lock_screen|screen_lock|biometric)/i.test(tail)) {
    return { ok: false, blocked: true, reasonCode: 'lock_settings_forbidden', requiresOwnerApproval: true, reason: '禁止写 secure/system 锁屏或生物识别设置' };
  }
  if (head === 'am' && sub === 'start' && LOCK_SETTINGS_ACTIVITY_RE.test(tail)) {
    return { ok: false, blocked: true, reasonCode: 'lock_settings_forbidden', requiresOwnerApproval: true, reason: '禁止打开锁屏/密码/生物识别设置 Activity' };
  }
  if (head === 'input' && sub === 'keyevent' && /^(?:26|KEYCODE_POWER)$/i.test(String(argv[2] ?? ''))) {
    return { ok: false, blocked: true, reasonCode: 'lock_settings_forbidden', requiresOwnerApproval: true, reason: '禁止按电源键（可能锁屏/亮屏）' };
  }

  const subs = SHIZUKU_ALLOWLIST[head];
  if (!subs) {
    return { ok: false, blocked: true, reasonCode: 'command_not_allowlisted', requiresOwnerApproval: false, reason: `命令「${head}」不在 Shizuku 白名单` };
  }
  if (subs.length > 0) {
    const sub = argv[1];
    if (!subs.includes(sub)) {
      return { ok: false, blocked: true, reasonCode: 'subcommand_not_allowlisted', requiresOwnerApproval: false, reason: `「${head} ${sub ?? ''}」不在 Shizuku 白名单（允许：${subs.join(' / ')}）` };
    }
  }
  return { ok: true };
}

function shellQuoteSingle(item) {
  // 已在上游禁止单引号/反斜杠，这里单引号包裹即可；不用双引号（防 $ 展开）。
  return "'" + item + "'";
}

/**
 * 创建 Shizuku 执行器（UID 2000 脱机特权，只做「整条命令」不接受任意 shell）。
 * @param {{
 *   execFile?:Function, rishPath?:string, mode?:'allowlist'|'full_freedom', brake?:object,
 *   log?:Function, timeoutMs?:number
 * }} [opts]
 */
export function createShizukuRunner(opts = {}) {
  const execFileImpl = typeof opts.execFile === 'function' ? opts.execFile : null;
  const rishPath = typeof opts.rishPath === 'string' && opts.rishPath ? opts.rishPath : 'rish';
  const mode = FREEDOM_MODES.includes(opts.mode) ? opts.mode : DEFAULT_POLICY_MODE;
  const brake = opts.brake && typeof opts.brake.isAborted === 'function' ? opts.brake : null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const timeoutRaw = Number(opts.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.min(timeoutRaw, 120000) : 15000;

  return {
    available: execFileImpl !== null,
    packageName: SHIZUKU_PACKAGE,
    allowlist: SHIZUKU_ALLOWLIST,
    validate: validateShizukuArgv,
    /**
     * 执行一条白名单命令。顺序：急停 → argv 校验 → 自由度安全闸 → execFile（不经过 shell 拼接）。
     * @param {string[]} argv 如 ['am','start','-n','com.tencent.mobileqq/.activity.SplashActivity']
     * @returns {Promise<object>} {ok:true, argv, stdout} | {ok:false, blocked:true, reasonCode,...}
     */
    run(argv) {
      return new Promise((resolve) => {
        if (brake && brake.isAborted() === true) {
          return resolve({ ok: false, blocked: true, reasonCode: 'emergency_brake', requiresOwnerApproval: false, reason: '急停已置位，Shizuku 动作中止' });
        }
        const vetted = validateShizukuArgv(argv);
        if (vetted.ok !== true) return resolve(vetted);
        const safety = checkFreedomSafety({ mode, action: 'shizuku', command: argv.join(' ') });
        if (safety.blocked === true) return resolve(safety);
        if (!execFileImpl) {
          return resolve({ ok: false, blocked: false, reasonCode: 'shizuku_unavailable', reason: '未注入 execFile：设备侧 Shizuku 不可用' });
        }
        const line = argv.map(shellQuoteSingle).join(' ');
        log('[phone-freedom] shizuku ' + argv.join(' '));
        try {
          execFileImpl(rishPath, ['-c', line], { timeout: timeoutMs }, (error, stdout, stderr) => {
            if (error) {
              return resolve({ ok: false, error: String(error.message ?? error).slice(0, 160), argv: argv.slice(), stderr: String(stderr ?? '').slice(0, 400) });
            }
            return resolve({ ok: true, argv: argv.slice(), stdout: String(stdout ?? '').slice(0, 4000) });
          });
        } catch (error) {
          return resolve({ ok: false, error: String(error?.message ?? error).slice(0, 160) });
        }
      });
    },
  };
}

/* ── 三重急停刹车 ─────────────────────────────────────────────────── */

/** 浮标 / AutoX 写下的急停标记文件（与 tars-anywhere 目录契约一致）。 */
export const BRAKE_FLAG_DEFAULT = '/sdcard/tars-anywhere/brake.flag';
/** 音量下键「连按」判定窗口（2 秒内两次）。 */
export const VOLUME_DOUBLE_MS = 2000;
/** 置位来源白名单（日志与审计用）。 */
export const BRAKE_SOURCES = Object.freeze(['api_cancel_run', 'floaty_flag', 'volume_key', 'owner_manual']);

/**
 * 创建急停控制器。
 * @param {{
 *   flagPath?:string, fs?:object, now?:Function, onAbort?:Function, log?:Function
 * }} [opts]
 */
export function createEmergencyBrake(opts = {}) {
  const fsImpl = opts.fs && typeof opts.fs.existsSync === 'function' ? opts.fs : fs;
  const flagPath = typeof opts.flagPath === 'string' && opts.flagPath ? opts.flagPath : BRAKE_FLAG_DEFAULT;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const onAbort = typeof opts.onAbort === 'function' ? opts.onAbort : () => {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let aborted = false;
  let source = '';
  let at = 0;
  let lastVolumeDownAt = Number.NEGATIVE_INFINITY;

  function flagPresent() {
    try { return fsImpl.existsSync(flagPath) === true; } catch { return false; }
  }

  function writeFlag(body) {
    try {
      fsImpl.mkdirSync(path.dirname(flagPath), { recursive: true });
      fsImpl.writeFileSync(flagPath, body, 'utf8');
    } catch (error) {
      log('[phone-freedom] 急停标记写入失败：' + String(error?.message ?? error));
    }
  }

  function removeFlag() {
    try { fsImpl.unlinkSync(flagPath); } catch { /* 不存在即视为已复位 */ }
  }

  const brake = {
    flagPath,
    /** 置位：任何来源触发后，动作层一律先拦。 */
    trip(src) {
      const reason = String(src || 'api_cancel_run');
      aborted = true;
      source = reason;
      at = now();
      writeFlag(`${reason} ${at}\n`);
      log('[phone-freedom] 急停置位 source=' + reason);
      try { onAbort({ source: reason, at }); } catch { /* 回调失败不影响置位 */ }
      return { ok: true, aborted: true, source: reason, at };
    },
    /** 是否处于急停（内存置位或浮标文件存在任一即真）。 */
    isAborted() {
      return aborted === true || flagPresent() === true;
    },
    /** 文件标记轮询（AutoX floaty 写盘后桥侧这样感知）。 */
    checkFlag() {
      return flagPresent();
    },
    /** 人工复位（owner 确认后调用）：清内存位 + 删标记文件。 */
    clear(src) {
      aborted = false;
      source = '';
      lastVolumeDownAt = Number.NEGATIVE_INFINITY;
      removeFlag();
      log('[phone-freedom] 急停复位 by ' + String(src || 'owner'));
      return { ok: true, aborted: false, by: String(src || 'owner') };
    },
    /** 读数快照（回执 / 状态接口用，不触发任何副作用）。 */
    snapshot() {
      const present = flagPresent();
      return {
        aborted: aborted === true || present,
        source,
        at,
        flagPath,
        flagPresent: present,
      };
    },
    /**
     * 物理音量下键事件（由 AutoX 键盘监听或桥上报）：2 秒内连按两次即置位。
     * @param {{key?:string, keyName?:string, at?:number}} evt
     */
    handleVolumeKeyEvent(evt) {
      const key = String(evt?.key ?? evt?.keyName ?? '').toLowerCase();
      if (key !== 'volume_down') return { ok: true, tripped: false, reason: 'ignored_key' };
      const raw = Number(evt?.at);
      const t = Number.isFinite(raw) && raw > 0 ? raw : now();
      if (t - lastVolumeDownAt <= VOLUME_DOUBLE_MS) {
        lastVolumeDownAt = Number.NEGATIVE_INFINITY;
        const result = brake.trip('volume_key');
        return { ok: true, tripped: true, source: 'volume_key', result };
      }
      lastVolumeDownAt = t;
      return { ok: true, tripped: false, reason: 'first_press' };
    },
  };
  return brake;
}
