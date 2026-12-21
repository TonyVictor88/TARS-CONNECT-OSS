/*
 * W54-B · 主力手机 AutoX 轻量推屏脚本（ES5，独立于 scripts/android/agent.js）
 *
 * 用途：只在用户显式开启陪看时，把主力机屏幕按 2s 一帧压缩成 JPEG，推给盒子
 *       POST /api/see/frame（独立头 X-See-Push-Token，不使用 consoleToken）。
 *
 * 约束（报告 C 块 / 任务书 §3）：
 *   - 2s/帧，不打 30fps 视频流；最长边缩到 720，JPEG quality 65；
 *   - 令牌只从 /sdcard/PhoneAgent/see.push.token 读，不写死、不打印；
 *   - 黑屏 / FLAG_SECURE 取不到画面时上报 x-see-secure: 1，不推黑图；
 *   - 连续失败 3 次 → 冷却 5s；锁屏/熄屏不唤醒、不亮屏，直接跳过；
 *   - 一键停止：音量上键，或创建 /sdcard/PhoneAgent/see.push.stop 文件。
 *
 * 运行：AutoX 里以“后台运行”方式执行本脚本；停止后不残留计时器。
 */

var CONFIG = {
  endpoint: "http://192.168.3.81:3100/api/see/frame",
  sourceId: "main-phone",
  label: "Main Phone",
  tokenFile: "/sdcard/PhoneAgent/see.push.token",
  stopFile: "/sdcard/PhoneAgent/see.push.stop",
  intervalMs: 2000,
  maxEdge: 720,
  quality: 65,
  failCooldownMs: 5000,
  maxFails: 3,
  blackThreshold: 18
};

var state = {
  running: true,
  capture: null,
  fails: 0,
  seq: 0,
  lastError: ""
};

function log(msg) {
  // 只打状态，不打令牌
  console.log("[see-push] " + msg);
}

function readToken() {
  try {
    if (!files.exists(CONFIG.tokenFile)) return "";
    var token = files.read(CONFIG.tokenFile);
    token = token ? String(token).replace(/\s+/g, "") : "";
    return token;
  } catch (e) {
    return "";
  }
}

function shouldStop() {
  try {
    if (files.exists(CONFIG.stopFile)) return true;
  } catch (e) {
    // 文件系统异常不阻断推流
  }
  return !state.running;
}

function ensureCapture() {
  if (state.capture) return true;
  try {
    state.capture = images.requestScreenCapture(false);
  } catch (e) {
    state.capture = null;
  }
  return !!state.capture;
}

function isScreenOn() {
  try {
    return device.isScreenOn();
  } catch (e) {
    return true;
  }
}

/* 抽样 7×13 网格求亮度均值；全黑/近全黑说明可能踩到 FLAG_SECURE 或熄屏画面。 */
function looksBlack(img) {
  try {
    var w = img.getWidth();
    var h = img.getHeight();
    var sum = 0;
    var n = 0;
    for (var gx = 1; gx <= 7; gx++) {
      for (var gy = 1; gy <= 13; gy++) {
        var x = Math.floor((w * gx) / 8);
        var y = Math.floor((h * gy) / 14);
        var c = images.pixel(img, x, y);
        var r = colors.red(c);
        var g = colors.green(c);
        var b = colors.blue(c);
        sum += (r + g + b) / 3;
        n += 1;
      }
    }
    return n > 0 && sum / n < CONFIG.blackThreshold;
  } catch (e) {
    return false;
  }
}

function scaled(img) {
  var w = img.getWidth();
  var h = img.getHeight();
  var edge = Math.max(w, h);
  if (edge <= CONFIG.maxEdge) return img;
  var ratio = CONFIG.maxEdge / edge;
  return images.resize(img, Math.round(w * ratio), Math.round(h * ratio));
}

function toJpegBase64(img) {
  try {
    return images.toBase64(img, "jpg", CONFIG.quality);
  } catch (e) {
    // 旧版 AutoX 只支持两参数形态
    return images.toBase64(img);
  }
}

function postFrame(body, headers) {
  var merged = {
    "X-See-Source": CONFIG.sourceId,
    "X-See-Label": CONFIG.label,
    "X-See-Ts": String(new Date().getTime()),
    "X-See-Secure": "0"
  };
  var key;
  for (key in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, key)) merged[key] = headers[key];
  }
  // AutoX http.request 的 body 支持 byte[]；content-type 必须显式 image/jpeg，
  // 盒子端会拒收 multipart / base64 文本。
  var res = http.request(CONFIG.endpoint, {
    method: "POST",
    headers: merged,
    contentType: "image/jpeg",
    body: body,
    timeout: 8000
  });
  var code = res && res.statusCode ? res.statusCode : 0;
  return code >= 200 && code < 300;
}

function reportSecure() {
  try {
    postFrame(null, { "X-See-Secure": "1" });
  } catch (e) {
    // 安全窗口上报失败不重试，避免反复抓黑屏
  }
}

function pushOnce() {
  if (!isScreenOn()) return true; // 熄屏不唤醒、不亮屏
  if (!ensureCapture()) return false;

  var img = null;
  try {
    img = images.captureScreen();
  } catch (e) {
    state.lastError = "capture_failed";
    state.capture = null;
    return false;
  }
  if (!img) return false;

  if (looksBlack(img)) {
    reportSecure();
    state.lastError = "secure_window";
    return true; // 黑屏不算失败，不推黑图
  }

  var token = readToken();
  if (!token) {
    state.lastError = "no_token";
    return false;
  }

  try {
    var small = scaled(img);
    var b64 = toJpegBase64(small);
    if (!b64) return false;
    var bytes = java.util.Base64.getDecoder().decode(b64);
    var ok = postFrame(bytes, {
      "X-See-Push-Token": token,
      "X-See-Width": String(small.getWidth()),
      "X-See-Height": String(small.getHeight())
    });
    if (ok) state.seq += 1;
    state.lastError = ok ? "" : "push_rejected";
    return ok;
  } catch (e) {
    state.lastError = "push_error";
    return false;
  }
}

function main() {
  threads.start(function () {
    events.observeKey();
    events.onKeyDown("volume_up", function () {
      state.running = false;
      log("音量上键 → 停止推屏");
    });
  });

  log("启动推屏 → " + CONFIG.endpoint + " source=" + CONFIG.sourceId);
  while (!shouldStop()) {
    var sleepMs = CONFIG.intervalMs;
    var ok = pushOnce();
    if (ok) {
      state.fails = 0;
    } else {
      state.fails += 1;
      if (state.fails >= CONFIG.maxFails) {
        sleepMs = CONFIG.failCooldownMs;
        state.fails = 0;
      }
    }
    sleep(sleepMs);
  }
  state.capture = null;
  log("已停止推屏" + (state.lastError ? "（最后状态: " + state.lastError + "）" : ""));
}

main();
