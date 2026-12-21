/*
 * TARS-ANYWHERE · 通用通知通讯代理（AutoX / Rhino 实机脚本，ES5 语法）
 *
 * 部署：在 AutoX 里运行本脚本，并授予「通知使用权 + 悬浮窗 + 无障碍」三项权限。
 *
 * 职责三件：
 *   1) 监听白名单通讯 App（QQ / 微信 / 短信 / 电话）的通知，归一化后推给本机桥
 *      http://127.0.0.1:3100/api/comm/inbound；
 *   2) 缓存每条通知里的 RemoteInput 动作，收到桥下发的回复命令后，
 *      在通知栏里直接 addResults + 触发 actionIntent —— 不打断用户当前界面；
 *   3) 三重急停的最后一环：物理音量下键 2 秒内连按 2 次，或点浮动小急停按钮，
 *      立刻写 /sdcard/tars-anywhere/brake.flag 刹停全部自动化动作。
 *
 * 语法约束（AutoX 的 Rhino 环境）：只用 var / function，不用块级声明、箭头函数、
 * 模板字符串与展开写法；API 均做存在性判断，缺失时降级不抛错。
 */

(function () {
  'use strict';

  var DEFAULT_BRIDGE_PORT = 3100;
  var BRIDGE_PORT = DEFAULT_BRIDGE_PORT;
  /* 端口优先取环境变量 TARS_BRIDGE_PORT（Rhino 拿不到 env 时静默回落 3100）。 */
  try {
    var envMap = java.lang.System.getenv();
    var envPort = envMap && envMap.get ? envMap.get('TARS_BRIDGE_PORT') : null;
    var parsedPort = parseInt(String(envPort), 10);
    if (!isNaN(parsedPort) && parsedPort > 0 && parsedPort < 65536) BRIDGE_PORT = parsedPort;
  } catch (eEnv) {
    /* 环境变量不可用：保持默认端口，不影响主流程 */
  }
  var BRIDGE_BASE = 'http://127.0.0.1:' + BRIDGE_PORT;
  var BRAKE_DIR = '/sdcard/tars-anywhere';
  var BRAKE_FLAG = BRAKE_DIR + '/brake.flag';
  var POLL_MS = 2000;
  var VOLUME_DOUBLE_MS = 2000;
  var TOKEN_FILE = '/sdcard/PhoneAgent/bridge.token';
  var STATE_FILE = BRAKE_DIR + '/state.json';
  var HEARTBEAT_MS = 5000;
  var REVIVE_CHECK_MS = 60000;
  var REVIVE_REQUEST_FILE = BRAKE_DIR + '/revive-request.json';
  var REVIVE_WINDOW_MS = 10 * 60 * 1000;
  var REVIVE_MAX = 5;

  var COMM_APPS = {
    'com.tencent.mobileqq': 'qq',
    'com.tencent.tim': 'qq',
    'com.tencent.mm': 'wechat',
    'com.android.mms': 'sms',
    'com.google.android.apps.messaging': 'sms',
    'com.samsung.android.messaging': 'sms',
    'com.android.dialer': 'phone',
    'com.google.android.dialer': 'phone',
    'com.miui.dialer': 'phone'
  };

  var remoteInputs = {};
  var lastVolumeDownAt = 0;
  var pendingBrakeReported = false;
  var notifRetryCount = 0;
  var notifRetryTimer = null;
  var NOTIF_RETRY_MAX = 8;

  function log(msg) {
    try {
      console.log('[notify-agent] ' + msg);
    } catch (e) {
      /* 真机日志失败不影响主流程 */
    }
  }

  function postJson(path, body, onDone) {
    var url = BRIDGE_BASE + path;
    var payload = JSON.stringify(body);
    try {
      if (http && typeof http.postJson === 'function') {
        http.postJson(url, body, { headers: bridgeHeaders({}) }, function (res, err) {
          if (onDone) onDone(!err, res, err);
        });
        return;
      }
    } catch (e) {
      log('postJson 不可用，降级 post：' + e);
    }
    try {
      http.post(url, payload, bridgeHeaders({ 'content-type': 'application/json' }), function (res, err) {
        if (onDone) onDone(!err, res, err);
      });
    } catch (e2) {
      log('上报桥失败（忽略）：' + e2);
    }
  }

  function textOf(value) {
    return value === null || value === undefined ? '' : String(value);
  }

  /* 控制台令牌：从手机本地文件读，绝不写进脚本或日志；读失败返回空串。 */
  function readBridgeToken() {
    try {
      if (typeof files === 'undefined' || !files.exists(TOKEN_FILE)) return '';
      return textOf(files.read(TOKEN_FILE)).replace(/^\s+|\s+$/g, '');
    } catch (eTok) {
      log('读取 bridge.token 失败（按匿名继续）：' + eTok);
      return '';
    }
  }

  function bridgeHeaders(base) {
    var headers = {};
    var key;
    for (key in base) {
      if (Object.prototype.hasOwnProperty.call(base, key)) headers[key] = base[key];
    }
    var token = readBridgeToken();
    if (token) headers['x-console-token'] = token;
    return headers;
  }

  /* ── 急停 ─────────────────────────────────────────────────────── */

  function writeBrake(reason) {
    try {
      files.createWithDirs(BRAKE_DIR + '/.keep');
    } catch (e) {
      /* 目录已存在时会报错，忽略 */
    }
    try {
      files.write(BRAKE_FLAG, textOf(reason) + ' ' + textOf(Date.now()));
      log('急停标记已写入：' + reason);
      toast('已急停：' + reason);
    } catch (e) {
      log('急停标记写入失败：' + e);
    }
    if (!pendingBrakeReported) {
      pendingBrakeReported = true;
      postJson('/api/phone/brake', { source: textOf(reason), at: Date.now() }, function () {
        pendingBrakeReported = false;
      });
    }
  }

  function onVolumeDown() {
    var now = Date.now();
    if (lastVolumeDownAt > 0 && now - lastVolumeDownAt <= VOLUME_DOUBLE_MS) {
      lastVolumeDownAt = 0;
      writeBrake('volume_key');
      return;
    }
    lastVolumeDownAt = now;
  }

  function watchVolumeKey() {
    try {
      events.observeKey();
      events.on('key_down', function (keyCode) {
        if (keyCode === keys.volume_down) onVolumeDown();
      });
      log('音量键急停监听已挂上');
    } catch (e) {
      log('音量键监听失败：' + e);
    }
  }

  function watchFloaty() {
    try {
      if (!floaty || typeof floaty.checkPermission !== 'function' || !floaty.checkPermission()) {
        log('无悬浮窗权限，跳过浮动急停按钮');
        return;
      }
      var win = floaty.rawWindow(
        '<frame gravity="center" bg="#CC222222">' +
          '<text id="stopBtn" text="急停" textColor="#FFFFFF" textSize="12sp" gravity="center" padding="6"/>' +
        '</frame>'
      );
      win.setPosition(24, 520);
      win.setTouchable(true);
      var btn = win.stopBtn;
      if (btn) {
        btn.setOnClickListener(function () {
          writeBrake('floaty_flag');
        });
      }
      log('浮动急停按钮已悬浮');
    } catch (e) {
      log('浮动按钮创建失败：' + e);
    }
  }

  /* ── 通知入站 ─────────────────────────────────────────────────── */

  function channelOf(packageName) {
    return COMM_APPS[textOf(packageName)] || 'system_notif';
  }

  function cacheRemoteInput(packageName, notification) {
    try {
      var raw = notification.getNotification();
      if (!raw || !raw.actions) return null;
      var i;
      for (i = 0; i < raw.actions.length; i++) {
        var action = raw.actions[i];
        if (!action) continue;
        var inputs = action.getRemoteInputs();
        if (!inputs || inputs.length === 0) continue;
        var j;
        for (j = 0; j < inputs.length; j++) {
          var input = inputs[j];
          var key = textOf(input.getResultKey());
          if (!key) continue;
          remoteInputs[key] = { action: action, input: input, pkg: textOf(packageName), at: Date.now() };
          return key;
        }
      }
    } catch (e) {
      log('解析 RemoteInput 失败：' + e);
    }
    return null;
  }

  function onNotification(notification) {
    try {
      if (!notification) return;
      var packageName = textOf(notification.getPackageName());
      var channel = channelOf(packageName);
      /* 未知包名按 system_notif 入链（去重交给 comm-bridge），不在这里丢弃。 */

      var title = textOf(notification.getTitle());
      var text = textOf(notification.getText());
      if (!title && !text) return;

      var replyKey = cacheRemoteInput(packageName, notification);
      var event = {
        channel: channel,
        packageName: packageName,
        senderName: title,
        text: text,
        conversationKey: packageName + ':' + title,
        replyActionKey: replyKey ? replyKey : '',
        hasRemoteInput: !!replyKey,
        receivedAt: Date.now(),
        source: 'notification_listener'
      };
      postJson('/api/comm/inbound', event, function (ok) {
        if (ok) log('入站已上报：' + channel + ' ' + title);
      });
    } catch (e) {
      log('通知处理失败：' + e);
    }
  }

  function notificationRetryDelay(attempt) {
    var delay = 1000;
    var cap = 30000;
    var i;
    for (i = 1; i < attempt; i++) {
      delay = delay * 2;
      if (delay >= cap) return cap;
    }
    return delay;
  }

  function scheduleNotificationRetry() {
    if (notifRetryCount >= NOTIF_RETRY_MAX) {
      log('通知监听重试已达上限（' + NOTIF_RETRY_MAX + ' 次），停止自动重试');
      return;
    }
    notifRetryCount += 1;
    var delay = notificationRetryDelay(notifRetryCount);
    log('通知监听将在 ' + delay + 'ms 后重试（第 ' + notifRetryCount + ' 次）');
    notifRetryTimer = setTimeout(function () {
      notifRetryTimer = null;
      watchNotifications();
    }, delay);
  }

  function watchNotifications() {
    if (notifRetryTimer !== null && typeof clearTimeout === 'function') {
      clearTimeout(notifRetryTimer);
      notifRetryTimer = null;
    }
    try {
      events.observeNotification(onNotification, {});
      notifRetryCount = 0;
      log('通知监听已挂上');
      return true;
    } catch (e) {
      log('通知监听失败（第 ' + (notifRetryCount + 1) + ' 次）：' + e);
      scheduleNotificationRetry();
      return false;
    }
  }

  /* ── 桥下发：RemoteInput 直回 ──────────────────────────────────── */

  function replyRemoteInput(key, text) {
    var item = remoteInputs[key];
    if (!item) return false;
    try {
      var Intent = android.content.Intent;
      var intent = new Intent();
      var Bundle = android.os.Bundle;
      var results = new Bundle();
      results.putCharSequence(textOf(item.input.getResultKey()), textOf(text));
      android.app.RemoteInput.addResultsToIntent([item.input], intent, results);
      item.action.getActionIntent().send(context, 0, intent);
      log('RemoteInput 直回成功：' + key);
      return true;
    } catch (e) {
      log('RemoteInput 直回失败：' + e);
      return false;
    }
  }

  function pollOutgoing() {
    try {
      http.get(BRIDGE_BASE + '/api/phone/comm/outbox', bridgeHeaders({}), function (res, err) {
        if (err || !res) return;
        var body = null;
        try {
          body = JSON.parse(textOf(res.body));
        } catch (e) {
          return;
        }
        if (!body || !body.items || body.items.length === 0) return;
        var i;
        for (i = 0; i < body.items.length; i++) {
          var item = body.items[i];
          if (!item) continue;
          var done = { id: textOf(item.id), ok: false };
          if (item.replyMode === 'remote_input' && item.replyActionKey) {
            done.ok = replyRemoteInput(item.replyActionKey, item.text);
          }
          postJson('/api/phone/comm/ack', done, function () {});
        }
      });
    } catch (e) {
      /* 桥未起或无网络时安静等待下一轮 */
    }
  }

  /* 读现有 state.json：tars-agent.js 可能同时写 screen / pkg，解析失败一律降级为空对象。 */
  function readStateFile() {
    var st = {};
    try {
      if (files.exists(STATE_FILE)) {
        var raw = files.read(STATE_FILE);
        if (raw) {
          var parsed = JSON.parse(String(raw));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) st = parsed;
        }
      }
    } catch (eRead) {
      st = {};
    }
    return st;
  }

  /* 周期心跳：写 /sdcard/tars-anywhere/state.json（5s 一次，mtime 即存活信号）。 */
  function writeHeartbeat() {
    try {
      var brakeOn = false;
      try {
        brakeOn = typeof files !== 'undefined' && !!files.exists(BRAKE_FLAG);
      } catch (eBrake) {
        brakeOn = false;
      }
      var count = 0;
      try {
        count = Object.keys(remoteInputs).length;
      } catch (eCnt) {
        count = 0;
      }
      var state = readStateFile();
      state.ok = true;
      state.ts = Date.now();
      state.at = Date.now();
      state.mode = 'notify-comm-agent';
      state.brake = brakeOn;
      state.remoteInputCount = count;
      state.bridgePort = BRIDGE_PORT;
      state.commAgent = {
        ok: true,
        at: Date.now(),
        mode: 'notify-comm-agent',
        brake: brakeOn,
        remoteInputCount: count,
        bridgePort: BRIDGE_PORT
      };
      files.createWithDirs(STATE_FILE);
      files.write(STATE_FILE, JSON.stringify(state));
    } catch (eState) {
      log('心跳写入失败（静默降级）：' + eState);
    }
  }

  /* W54 · 不可控弹窗/锁屏设置页安全脱出（ES5；只读当前界面文本，不点弹窗）。
  默认不后台巡逻（避免打扰用户），设 TARS_UI_GUARD=1 才开；事件写 state.json 并上报 comm/inbound。 */
  var guardSig = '';
  var guardSame = 0;

  function currentScreenText() {
    try {
      if (typeof auto === 'undefined' || !auto || !auto.root) return '';
      var nodes = auto.root.findByClassName ? auto.root.findByClassName('android.widget.TextView') : [];
      var out = [];
      for (var i = 0; i < nodes.size && i < 24; i++) {
        var t = nodes.get(i).text ? String(nodes.get(i).text()) : '';
        if (t) out.push(t);
      }
      return out.join(' ').slice(0, 1200);
    } catch (eText) {
      return '';
    }
  }

  function guardKind(text) {
    if (/(设置锁屏|锁屏密码|图案锁|PIN|指纹录入|人脸录入|生物识别|更改锁屏|屏幕锁定)/.test(text)) return 'lock_settings';
    if (/(请完成验证|滑动拼图|拖动滑块|完成验证|安全验证|人机验证|验证码|CAPTCHA)/i.test(text)) return 'captcha';
    if (/(指纹|人脸|刷脸|生物识别|录入指纹|录入人脸)/.test(text)) return 'biometric';
    return '';
  }

  function reportGuardEvent(kind) {
    var evt = {
      type: kind === 'lock_settings' ? 'lock_settings_blocked' : 'skipped_uncontrollable_popup',
      at: Date.now(),
      mode: 'notify-comm-agent',
      kind: kind,
      action: 'back_home',
      note: '不点验证码/不输密码/不绕生物识别'
    };
    try {
      var st = readStateFile();
      st.guardEvent = evt;
      st.ts = Date.now();
      files.createWithDirs(STATE_FILE);
      files.write(STATE_FILE, JSON.stringify(st));
    } catch (eState) { /* 状态写失败不影响脱出 */ }
    try {
      postJson('/api/comm/inbound', { kind: 'system', channel: 'guard', text: '已跳过不可控弹窗', event: evt }, function () {});
    } catch (ePost) { /* 桥离线也不阻塞 */ }
    log('已跳过不可控弹窗：' + kind);
  }

  function guardUncontrollableScreen() {
    var text = currentScreenText();
    if (!text) return false;
    var pkg = '';
    try { pkg = typeof currentPackage === 'function' ? String(currentPackage()) : ''; } catch (ePkg) { pkg = ''; }
    var kind = guardKind(text);
    if (!kind) {
      if (text === guardSig) guardSame += 1; else { guardSig = text; guardSame = 1; }
      if (guardSame < 3) return false;
      kind = 'timeout';
    }
    try { if (typeof back === 'function') back(); } catch (eBack) { /* 继续 home */ }
    try { if (typeof home === 'function') home(); } catch (eHome) { /* 不硬等 */ }
    reportGuardEvent(kind);
    guardSame = 0;
    return true;
  }

  /* ── W59 · 桥探活与互拉自活（ES5） ──────────────────────────────
     每 60s 探一次 /api/health；连续 3 次不可达且未熔断才请求 boot-revive.sh。
     历史请求写入内存窗口（10 分钟 >=5 次即熔断），失败/成功都写 revive-request.json 与 state.json。 */

  var reviveFails = 0;
  var reviveHistory = [];
  var lastReviveReportAt = 0;

  function pruneReviveHistory(now) {
    var kept = [];
    var i;
    for (i = 0; i < reviveHistory.length; i++) {
      if (now - reviveHistory[i] < REVIVE_WINDOW_MS) kept.push(reviveHistory[i]);
    }
    reviveHistory = kept;
  }

  function reviveBreakerOpen(now) {
    pruneReviveHistory(now);
    return reviveHistory.length >= REVIVE_MAX;
  }

  function reviveScriptCandidates() {
    return [
      '/data/data/com.termux/files/home/.termux/boot/01-vivian-revive.sh',
      '/data/data/com.termux/files/home/tars-anywhere/scripts/android/boot-revive.sh',
      BRAKE_DIR + '/boot-revive.sh'
    ];
  }

  function findReviveScript() {
    var list = reviveScriptCandidates();
    var i;
    for (i = 0; i < list.length; i++) {
      try { if (files.exists(list[i])) return list[i]; } catch (e0) { /* 继续下一个候选 */ }
    }
    return list[0];
  }

  function writeReviveRequest(reason, triggered) {
    var now = Date.now();
    var payload = {
      type: 'revive_requested',
      at: now,
      reason: textOf(reason),
      triggered: !!triggered,
      fails: reviveFails,
      script: findReviveScript(),
      mode: 'notify-comm-agent'
    };
    try {
      files.createWithDirs(BRAKE_DIR + '/.keep');
      files.write(REVIVE_REQUEST_FILE, JSON.stringify(payload));
    } catch (eWrite) { log('写 revive-request 失败：' + eWrite); }
    try {
      var st = readStateFile();
      st.reviveRequested = payload;
      st.ts = now;
      files.createWithDirs(STATE_FILE);
      files.write(STATE_FILE, JSON.stringify(st));
    } catch (eState) { log('写自活状态失败：' + eState); }
    if (now - lastReviveReportAt > REVIVE_WINDOW_MS) {
      lastReviveReportAt = now;
      postJson('/api/comm/inbound', {
        kind: 'system', channel: 'revive', text: 'revive_requested',
        event: { type: 'revive_requested', at: now, reason: textOf(reason), triggered: !!triggered }
      }, function () {});
    }
  }

  /* 优先走 Termux RUN_COMMAND 服务（无需 root）；再退 Shizuku（有则用），最后只留请求标记。 */
  function triggerBootRevive(script) {
    var ok = false;
    try {
      var Intent = android.content.Intent;
      var intent = new Intent();
      intent.setClassName('com.termux', 'com.termux.app.RunCommandService');
      intent.setAction('com.termux.RUN_COMMAND');
      intent.putExtra('com.termux.RUN_COMMAND_PATH', '/data/data/com.termux/files/usr/bin/sh');
      intent.putExtra('com.termux.RUN_COMMAND_ARGUMENTS', ['-c', 'sh ' + script + ' notify']);
      intent.putExtra('com.termux.RUN_COMMAND_BACKGROUND', true);
      context.startService(intent);
      ok = true;
      log('已通过 Termux RUN_COMMAND 请求自活');
    } catch (eIntent) {
      log('Termux RUN_COMMAND 不可用：' + eIntent);
    }
    if (!ok) {
      try {
        if (typeof shizuku !== 'undefined' && shizuku && typeof shizuku.system === 'function') {
          shizuku.system('sh ' + script + ' notify');
          ok = true;
          log('已通过 Shizuku 请求自活');
        }
      } catch (eShizuku) { log('Shizuku 自活失败：' + eShizuku); }
    }
    return ok;
  }

  function requestRevive(reason) {
    var now = Date.now();
    if (reviveBreakerOpen(now)) {
      writeReviveRequest('restart_storm', false);
      log('自活熔断：10 分钟内请求过多，本轮到最小安全模式');
      return false;
    }
    reviveHistory.push(now);
    var script = findReviveScript();
    var triggered = triggerBootRevive(script);
    writeReviveRequest(reason, triggered);
    reviveFails = 0;
    log('自活请求已发出 reason=' + reason + ' triggered=' + triggered);
    return triggered;
  }

  function onHealthResult(ok) {
    if (ok) {
      if (reviveFails > 0) log('桥已恢复，自活计数清零');
      reviveFails = 0;
      return;
    }
    reviveFails += 1;
    if (reviveFails >= 3) requestRevive('health_unreachable_3x');
  }

  function checkBridgeAlive() {
    try {
      http.get(BRIDGE_BASE + '/api/health', bridgeHeaders({}), function (res, err) {
        if (err || !res) { onHealthResult(false); return; }
        var code = Number(res.statusCode || res.code || 200);
        onHealthResult(code >= 200 && code < 500);
      });
    } catch (eHealth) {
      onHealthResult(false);
    }
  }

  function main() {
    log('启动：桥=' + BRIDGE_BASE + ' · 令牌' + (readBridgeToken() ? '已加载' : '未配置（匿名）'));
    watchVolumeKey();
    watchNotifications();
    watchFloaty();
    writeHeartbeat();
    setInterval(writeHeartbeat, HEARTBEAT_MS);
    setInterval(pollOutgoing, POLL_MS);
    setInterval(checkBridgeAlive, REVIVE_CHECK_MS);
    checkBridgeAlive();
    var guardOn = false;
    try {
      var envG = java.lang.System.getenv();
      guardOn = !!(envG && envG.get && String(envG.get('TARS_UI_GUARD')) === '1');
    } catch (eGuardEnv) {
      guardOn = false;
    }
    if (guardOn) setInterval(guardUncontrollableScreen, POLL_MS);
  }

  main();
})();
