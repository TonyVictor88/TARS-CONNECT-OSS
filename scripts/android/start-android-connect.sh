#!/usr/bin/env sh
# W36-2 · TARS-ANYWHERE 手机 PRoot 一键拉起（POSIX sh，兼容 Android PRoot / Termux）
#
# 职责（四个进程/端点，各管各的）：
#   :3100  新版系统通讯桥 qq-bridge（bridge/src/bridge.js）
#   :3210  TARS-CONNECT 本体（TARS_PLATFORM=android node server/index.ts --port 3210）
#   :3120  dsh-app-phone 手机能力桥 —— **系统 App 提供，本脚本只探活、不拉起**
#   :3080  手机 DSH Web —— 与本脚本协作（由 DSH 自己启动），本脚本只探活、不拉起
#
# 规则：
#   · 幂等：端口已开就跳过，不重复起；stop 只杀自己 pid 文件里记的、且 cmdline 对得上的进程。
#   · **零开机自启**：绝不写 /etc/init.d、.bashrc、.profile，也不注册 AutoX 开机任务。
#   · 不写死 PC Windows 路径；根目录按「脚本所在目录向上找 connect/server/index.ts」推断，
#     也可用 TARS_ANYWHERE_ROOT 显式指定。
#   · 令牌只从设备本地文件读（默认 /sdcard/PhoneAgent/bridge.token），绝不写进脚本或包。
#
# 用法：
#   sh start-android-connect.sh start        # 拉起 :3100 + :3210（缺令牌则拒绝并提示）
#   sh start-android-connect.sh stop         # 停掉本脚本拉起的 :3100 / :3210
#   sh start-android-connect.sh restart
#   sh start-android-connect.sh status       # 只读：端口 / pid / 令牌 / AutoX 心跳
#   sh start-android-connect.sh install      # 自检布局 + 建 run 目录 + 首次生成 config + 同步令牌
#
# 可选环境变量：
#   TARS_ANYWHERE_ROOT   包根目录（含 connect/ 与 bridge/）
#   TARS_NODE            node 可执行文件（默认 PATH 里的 node/nodejs）
#   TARS_BRIDGE_PORT / TARS_CONNECT_PORT / TARS_PHONE_PORT / TARS_DSH_WEB_PORT
#   TARS_BIND_HOST      :3210 绑定地址（Android 默认 0.0.0.0；显式覆盖时由 server/index.ts 校验）
#   TARS_RUN_DIR         pid/日志目录（默认 <root>/run）
#   TARS_TOKEN_FILE      控制台令牌文件（默认 /sdcard/PhoneAgent/bridge.token）
#   TARS_ALLOW_MISSING_TOKEN=1   缺令牌也强行起（仅排障用，不推荐）
#   TARS_SKIP_TOKEN_SYNC=1       install 时不把令牌写进 bridge/config.json
#   TARS_AUTOX_DIR       AutoX 文件队列目录（默认 /sdcard/tars-anywhere）

set -u

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1

BRIDGE_PORT=${TARS_BRIDGE_PORT:-3100}
BRIDGE_PORT_EXPLICIT=0
if [ -n "${TARS_BRIDGE_PORT:-}" ]; then BRIDGE_PORT_EXPLICIT=1; fi
CONNECT_PORT=${TARS_CONNECT_PORT:-3210}
PHONE_PORT=${TARS_PHONE_PORT:-3120}
DSH_WEB_PORT=${TARS_DSH_WEB_PORT:-3080}
TOKEN_FILE=${TARS_TOKEN_FILE:-/sdcard/PhoneAgent/bridge.token}
AUTOX_DIR=${TARS_AUTOX_DIR:-/sdcard/tars-anywhere}

# ── 根目录推断 ───────────────────────────────────────────────────────────────
find_root() {
  if [ -n "${TARS_ANYWHERE_ROOT:-}" ] && [ -f "$TARS_ANYWHERE_ROOT/connect/server/index.ts" ]; then
    printf '%s\n' "$TARS_ANYWHERE_ROOT"
    return 0
  fi
  _d=$SCRIPT_DIR
  _i=0
  while [ "$_i" -lt 5 ]; do
    if [ -f "$_d/connect/server/index.ts" ]; then
      printf '%s\n' "$_d"
      return 0
    fi
    if [ "$_d" = "/" ] || [ "$_d" = "." ]; then
      break
    fi
    _d=$(dirname -- "$_d")
    _i=$((_i + 1))
  done
  return 1
}

ROOT=$(find_root) || {
  echo "✗ 找不到包根目录（需要 <root>/connect/server/index.ts）" >&2
  echo "  当前脚本：$SCRIPT_DIR" >&2
  echo "  请用 TARS_ANYWHERE_ROOT=/sdcard/stg/vivian-connect-v2 指定。" >&2
  exit 1
}

RUN_DIR=${TARS_RUN_DIR:-$ROOT/run}
LOG_DIR=$RUN_DIR/logs

# ── node 探测 ────────────────────────────────────────────────────────────────
NODE_BIN=${TARS_NODE:-}
if [ -z "$NODE_BIN" ]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN=node
  elif command -v nodejs >/dev/null 2>&1; then
    NODE_BIN=nodejs
  fi
fi

node_major() {
  if [ -z "$NODE_BIN" ]; then
    printf '%s' ""
    return 0
  fi
  "$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || printf '%s' ""
}

# ── 端口探活：0=开 1=关 2=未知 ───────────────────────────────────────────────
port_open() {
  _p=$1
  # curl 最可靠：任何 HTTP 响应（含 401/404）都算端口开；连接被拒才非 0。
  if command -v curl >/dev/null 2>&1; then
    if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$_p/" >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  if command -v nc >/dev/null 2>&1; then
    if nc -z 127.0.0.1 "$_p" >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  if command -v ss >/dev/null 2>&1; then
    if ss -ltn 2>/dev/null | grep -q "[:.]$_p[[:space:]]"; then
      return 0
    fi
    return 1
  fi
  if command -v netstat >/dev/null 2>&1; then
    if netstat -ltn 2>/dev/null | grep -q "[:.]$_p[[:space:]]"; then
      return 0
    fi
    return 1
  fi
  return 2
}

port_word() {
  port_open "$1"
  case $? in
    0) printf '%s' 'open' ;;
    1) printf '%s' 'closed' ;;
    *) printf '%s' 'unknown' ;;
  esac
}

# 本机 LAN IPv4：Android 的 `ip route get 1` 在双卡/多路由表机型上字段位置会变
# （SM-F731U 实测第 7 列是 table id 1037，不是 src），不能再用 awk '$7'。
# 只取明确的 src 字段，再依次回落 ip -4 addr / ifconfig，排除回环与链路本地。
lan_ip() {
  _lip=""
  if command -v ip >/dev/null 2>&1; then
    _lip=$(ip route get 1 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="src") {print $(i+1); exit}}')
    case "$_lip" in ''|127.*|169.254.*|0.0.0.0) _lip="" ;; esac
  fi
  if [ -z "$_lip" ] && command -v ip >/dev/null 2>&1; then
    _lip=$(ip -4 addr show 2>/dev/null | awk '
      $1=="inet" {
        split($2, a, "/");
        if (a[1] ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ &&
            a[1] !~ /^127\./ && a[1] !~ /^169\.254\./ && a[1] != "0.0.0.0") {
          print a[1]; exit
        }
      }')
  fi
  if [ -z "$_lip" ] && command -v ifconfig >/dev/null 2>&1; then
    _lip=$(ifconfig 2>/dev/null | sed -n 's/.*inet addr:\([0-9][0-9.]*\).*/\1/p' | awk '
      $1 !~ /^127\./ && $1 !~ /^169\.254\./ && $1 != "0.0.0.0" {print $1; exit}')
  fi
  printf '%s' "$_lip"
}

# 旧 :3100 占口识别（W44）：
#   0 = 端口开且 /api/handoff/status 正常（200）
#   1 = 端口开但 /api/handoff/status 404（多为 dsh_app 内置老版 bridge.js）
#   2 = 端口关 / 无法确认（401、403、5xx、超时、无 curl+node）
BRIDGE_HANDOFF_CODE=0
check_bridge_handoff_ready() {
  BRIDGE_HANDOFF_CODE=0
  if ! port_open "$BRIDGE_PORT"; then
    return 2
  fi
  _hb_token=""
  if token_ok; then
    _hb_token=$(tr -d '\r\n' <"$TOKEN_FILE" 2>/dev/null || true)
  fi
  if command -v curl >/dev/null 2>&1; then
    if [ -n "$_hb_token" ]; then
      BRIDGE_HANDOFF_CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 \
        -H "x-console-token: $_hb_token" \
        "http://127.0.0.1:$BRIDGE_PORT/api/handoff/status" 2>/dev/null || true)
    else
      BRIDGE_HANDOFF_CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 \
        "http://127.0.0.1:$BRIDGE_PORT/api/handoff/status" 2>/dev/null || true)
    fi
  elif [ -n "$NODE_BIN" ]; then
    BRIDGE_HANDOFF_CODE=$(TARS_BRIDGE_PORT="$BRIDGE_PORT" TARS_BRIDGE_TOKEN="$_hb_token" \
      "$NODE_BIN" --input-type=commonjs -e '
        const http = require("node:http");
        const port = Number(process.env.TARS_BRIDGE_PORT);
        const token = String(process.env.TARS_BRIDGE_TOKEN || "");
        let done = false;
        const finish = (code) => { if (done) return; done = true; process.stdout.write(String(code) + "\n"); };
        const req = http.request({
          host: "127.0.0.1", port, path: "/api/handoff/status", method: "GET",
          headers: token ? { "x-console-token": token } : {}
        }, (res) => { finish(res.statusCode); res.resume(); });
        req.on("error", () => finish(0));
        req.setTimeout(3000, () => { finish(0); req.destroy(); });
        req.end();
      ' 2>/dev/null | head -n1 || true)
  else
    BRIDGE_HANDOFF_CODE=0
  fi
  case "$BRIDGE_HANDOFF_CODE" in
    200) return 0 ;;
    404) return 1 ;;
    *) return 2 ;;
  esac
}

print_old_bridge_warning() {
  printf '\033[31m%s\033[0m\n' \
    ':3100 正在运行不含 /api/handoff/status 的旧版桥（多为 dsh_app 内置旧桥），新版 bridge.js 未接管；请先停止旧桥占用，或用 TARS_BRIDGE_PORT=3105 拉起新版双端桥！' >&2
}


# ── pid 文件 ────────────────────────────────────────────────────────────────
pid_file() {
  printf '%s/%s.pid' "$RUN_DIR" "$1"
}

read_pid() {
  if [ -f "$(pid_file "$1")" ]; then
    cat "$(pid_file "$1")" 2>/dev/null | tr -d ' \r\n'
  fi
}

pid_alive() {
  _pid=${1:-}
  [ -n "$_pid" ] && kill -0 "$_pid" 2>/dev/null
}

cmdline_of() {
  tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null || true
}

# 只杀「自己 pid 文件记录 + cmdline 对得上」的进程，避免误杀同机别的 node。
stop_one() {
  _name=$1
  _needle=$2
  _pid=$(read_pid "$_name")
  if [ -z "$_pid" ]; then
    echo "· $_name：没有 pid 记录（可能不是本脚本起的）"
    return 0
  fi
  if ! pid_alive "$_pid"; then
    rm -f "$(pid_file "$_name")"
    echo "· $_name：pid $_pid 已不在，清理 pid 文件"
    return 0
  fi
  _cmd=$(cmdline_of "$_pid")
  case $_cmd in
    *"$_needle"*) : ;;
    *)
      echo "! $_name：pid $_pid 的 cmdline 不像 $_needle，拒绝误杀"
      echo "  cmdline: $_cmd"
      return 0
      ;;
  esac
  kill -TERM "$_pid" 2>/dev/null || true
  _i=0
  while [ "$_i" -lt 10 ]; do
    if ! pid_alive "$_pid"; then break; fi
    sleep 0.5 2>/dev/null || sleep 1
    _i=$((_i + 1))
  done
  if pid_alive "$_pid"; then
    kill -KILL "$_pid" 2>/dev/null || true
  fi
  rm -f "$(pid_file "$_name")"
  echo "✓ $_name 已停止（pid $_pid）"
}

# ── 令牌 ────────────────────────────────────────────────────────────────────
token_ok() {
  [ -s "$TOKEN_FILE" ]
}

token_len() {
  wc -c <"$TOKEN_FILE" 2>/dev/null | tr -d ' \r\n' || printf '%s' '0'
}

token_hint() {
  echo "  先确认手机上的控制台令牌文件存在且非空：$TOKEN_FILE"
  echo "  它通常就是 PC/盒子 bridge/config.json 里的 consoleToken（≥32 位），由主控台写入。"
  echo "  临时排障可以 TARS_ALLOW_MISSING_TOKEN=1 强行启动，但通知桥/控制台会鉴权失败。"
}

# 把 bridge.token 同步进本机 bridge/config.json（只在 install 时做；令牌不进包）。
sync_console_token() {
  if [ "${TARS_SKIP_TOKEN_SYNC:-0}" = "1" ]; then
    echo "· 跳过令牌同步（TARS_SKIP_TOKEN_SYNC=1）"
    return 0
  fi
  if ! token_ok; then
    if [ "$BRIDGE_PORT_EXPLICIT" -ne 1 ]; then
      echo "! 未找到 $TOKEN_FILE，暂不写 consoleToken"
      return 0
    fi
    echo "! 未找到 $TOKEN_FILE，仅同步 TARS_BRIDGE_PORT=$BRIDGE_PORT 到 bridge/config.json"
  fi
  if [ -z "$NODE_BIN" ]; then
    echo "! 没找到 node，跳过令牌同步"
    return 0
  fi
  TARS_CFG="$ROOT/bridge/config.json" TARS_TOKEN_FILE="$TOKEN_FILE" \
  TARS_BRIDGE_PORT="$BRIDGE_PORT" TARS_BRIDGE_PORT_EXPLICIT="$BRIDGE_PORT_EXPLICIT" \
    "$NODE_BIN" --input-type=commonjs -e '
      const fs = require("node:fs");
      const cfgPath = process.env.TARS_CFG;
      const tokenPath = process.env.TARS_TOKEN_FILE;
      if (!fs.existsSync(cfgPath)) { console.log("! bridge/config.json 不存在，跳过"); process.exit(0); }
      let token = "";
      try { token = fs.readFileSync(tokenPath, "utf8").replace(/[\r\n]/g, "").trim(); } catch {}
      const wantPort = Number(process.env.TARS_BRIDGE_PORT);
      const portExplicit = process.env.TARS_BRIDGE_PORT_EXPLICIT === "1";
      let cfg;
      try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); }
      catch { console.log("! bridge/config.json 解析失败，未写入"); process.exit(0); }
      const tokenChanged = !!token && cfg.consoleToken !== token;
      const portChanged = portExplicit && Number.isFinite(wantPort) && wantPort > 0 && Number(cfg.consolePort) !== wantPort;
      if (!tokenChanged && !portChanged) {
        console.log("· consoleToken" + (portExplicit ? "/consolePort" : "") + " 无需改写");
        process.exit(0);
      }
      try { fs.copyFileSync(cfgPath, cfgPath + ".bak-" + Date.now()); } catch {}
      if (tokenChanged) cfg.consoleToken = token;
      if (portChanged) cfg.consolePort = wantPort;
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
      if (tokenChanged && portChanged) console.log("✓ 已同步 bridge.token 与 consolePort=" + wantPort + " 到本机 bridge/config.json（包内仍是空占位）");
      else if (portChanged) console.log("✓ 已把 bridge/config.json 的 consolePort 同步为 " + wantPort + "（端口显式指定）");
      else console.log("✓ 已把 bridge.token 同步进本机 bridge/config.json（包内仍是空占位）");
    '
}

# ── 启动 / 停止 ─────────────────────────────────────────────────────────────
start_bridge() {
  if port_open "$BRIDGE_PORT"; then
    check_bridge_handoff_ready
    case $? in
      0) echo "· :$BRIDGE_PORT 通讯桥已在运行且 /api/handoff/status 正常（跳过）" ; return 0 ;;
      1) print_old_bridge_warning ; return 1 ;;
      *)
        echo "! :$BRIDGE_PORT 已被占用，但 /api/handoff/status 无法确认（HTTP ${BRIDGE_HANDOFF_CODE:-unknown}）；未另起新版，先排查占口进程" >&2
        return 0
        ;;
    esac
  fi
  if [ ! -f "$ROOT/bridge/src/bridge.js" ]; then
    echo "✗ 缺少 bridge/src/bridge.js" >&2
    return 1
  fi
  if [ ! -f "$ROOT/bridge/config.json" ]; then
    echo "✗ 缺少 bridge/config.json（先跑 install 从模板生成）" >&2
    return 1
  fi
  (
    cd "$ROOT/bridge" || exit 1
    nohup "$NODE_BIN" src/bridge.js >>"$LOG_DIR/bridge.log" 2>&1 &
    echo $! >"$(pid_file bridge)"
  )
  sleep 1
  if port_open "$BRIDGE_PORT"; then
    echo "✓ :$BRIDGE_PORT 通讯桥已拉起（pid $(read_pid bridge)，日志 $LOG_DIR/bridge.log）"
    return 0
  fi
  echo "! :$BRIDGE_PORT 未见监听，看日志：$LOG_DIR/bridge.log" >&2
  return 1
}

start_connect() {
  if port_open "$CONNECT_PORT"; then
    echo "· :$CONNECT_PORT TARS-CONNECT 已在运行（跳过）"
    return 0
  fi
  if [ ! -f "$ROOT/connect/server/index.ts" ]; then
    echo "✗ 缺少 connect/server/index.ts" >&2
    return 1
  fi
  (
    cd "$ROOT/connect" || exit 1
    TARS_PLATFORM=android TARS_PHONE_BRIDGE_URL="http://127.0.0.1:$PHONE_PORT" \
      TARS_BRIDGE_URL="http://127.0.0.1:$BRIDGE_PORT" \
      TARS_BIND_HOST="${TARS_BIND_HOST:-0.0.0.0}" \
      TARS_LOW_POWER_ENDPOINTS="${TARS_LOW_POWER_ENDPOINTS:-8090,8084,8085}" \
      TARS_LOW_POWER_GGUF_DIRS="${TARS_LOW_POWER_GGUF_DIRS:-/sdcard/stg/llm,/sdcard/models}" \
      nohup "$NODE_BIN" server/index.ts --port "$CONNECT_PORT" >>"$LOG_DIR/connect.log" 2>&1 &
    echo $! >"$(pid_file connect)"
  )
  sleep 1
  # busybox/sh 下 $! 可能指向包装进程（实测偏 2）；按命令行回填真实 node PID，保证 status 判活准确
  _cp=$(ps -ef 2>/dev/null | grep "server/index.ts --port $CONNECT_PORT" | grep -v grep | awk '{print $2}' | head -n1)
  if [ -n "$_cp" ]; then
    echo "$_cp" >"$(pid_file connect)"
  fi
  if port_open "$CONNECT_PORT"; then
    echo "✓ :$CONNECT_PORT TARS-CONNECT 已拉起（pid $(read_pid connect)，日志 $LOG_DIR/connect.log）"
    return 0
  fi
  echo "! :$CONNECT_PORT 未见监听，看日志：$LOG_DIR/connect.log" >&2
  return 1
}

autox_word() {
  _f=$AUTOX_DIR/state.json
  if [ ! -f "$_f" ]; then
    printf '%s' 'no-state'
    return 0
  fi
  _now=$(date +%s 2>/dev/null) || { printf '%s' 'unknown'; return 0; }
  _m=$(stat -c %Y "$_f" 2>/dev/null) || { printf '%s' 'unknown'; return 0; }
  if [ -z "$_now" ] || [ -z "$_m" ]; then
    printf '%s' 'unknown'
    return 0
  fi
  _age=$((_now - _m))
  if [ "$_age" -le 10 ]; then
    printf '%s' "alive(${_age}s)"
  else
    printf '%s' "stale(${_age}s)"
  fi
}

# phone-evolve 已学过程库：打包后是 bridge/state/procedures，开发树可能是 qq-bridge/state/procedures。
procedures_dir() {
  if [ -d "$ROOT/bridge/state/procedures" ]; then
    printf '%s' "$ROOT/bridge/state/procedures"
    return 0
  fi
  if [ -d "$ROOT/qq-bridge/state/procedures" ]; then
    printf '%s' "$ROOT/qq-bridge/state/procedures"
    return 0
  fi
  printf '%s' "$ROOT/bridge/state/procedures"
}

procedures_word() {
  _pd=$(procedures_dir)
  if [ -d "$_pd" ]; then
    _pn=$(ls -1 "$_pd"/*.json 2>/dev/null | wc -l | tr -d ' \r\n')
    printf '%s' "$_pn 条（$_pd）"
  else
    printf '%s' "待创建（$_pd）"
  fi
}

# Shizuku UID 2000 通道：只看 rish 是否在 PATH，不执行任何特权命令。
rish_word() {
  if command -v rish >/dev/null 2>&1; then
    printf '%s' "OK（$(command -v rish)）"
  else
    printf '%s' '缺失（PATH 无 rish）'
  fi
}

# ── 子命令 ──────────────────────────────────────────────────────────────────
cmd_start() {
  if [ -z "$NODE_BIN" ]; then
    echo "✗ 找不到 node（可用 TARS_NODE 指定完整路径）" >&2
    return 1
  fi
  _major=$(node_major)
  case $_major in
    ''|*[!0-9]*) echo "! 读不到 node 版本，继续尝试" ;;
    *)
      if [ "$_major" -lt 22 ]; then
        echo "! node 主版本 $_major < 22：TARS-CONNECT 的 strip-only .ts 需要 Node 22.18+/24" >&2
      fi
      ;;
  esac

  if ! token_ok; then
    if [ "${TARS_ALLOW_MISSING_TOKEN:-0}" = "1" ]; then
      echo "! 缺令牌但 TARS_ALLOW_MISSING_TOKEN=1，继续启动（鉴权相关功能会失败）" >&2
    else
      echo "✗ 未找到控制台令牌文件：$TOKEN_FILE" >&2
      token_hint
      return 1
    fi
  fi

  echo "== 包根：$ROOT"
  start_bridge
  _rc1=$?
  start_connect
  _rc2=$?

  echo
  echo "== 协作端（不由本脚本拉起）"
  echo "   :$PHONE_PORT dsh-app-phone 手机能力桥：$(port_word "$PHONE_PORT")（系统 App，探活即可）"
  echo "   :$DSH_WEB_PORT 手机 DSH Web：$(port_word "$DSH_WEB_PORT")（与 :$CONNECT_PORT 协作，DSH 自己起）"
  echo "   AutoX 通知通讯代理：$(autox_word)（在 AutoX 里手动运行 autox/notify-comm-agent.js，本脚本不代劳）"

  echo
  echo "== 入口"
  echo "   控制台：http://127.0.0.1:$BRIDGE_PORT/   监控：http://127.0.0.1:$BRIDGE_PORT/monitor"
  echo "   TARS  ：http://127.0.0.1:$CONNECT_PORT/"
  if [ "$_rc1" -ne 0 ] || [ "$_rc2" -ne 0 ]; then
    return 1
  fi
  return 0
}

cmd_stop() {
  stop_one bridge "bridge/src/bridge.js"
  stop_one connect "server/index.ts"
  echo "· :$PHONE_PORT dsh-app-phone 与 :$DSH_WEB_PORT 不归本脚本管，未动。"
  return 0
}

cmd_status() {
  echo "包根：$ROOT"
  echo "node：${NODE_BIN:-未找到}（主版本 $(node_major)）"
  echo
  printf '%-8s %-10s %-8s %s\n' "端口" "角色" "状态" "说明"
  printf '%-8s %-10s %-8s %s\n' "$BRIDGE_PORT" "通讯桥" "$(port_word "$BRIDGE_PORT")" "bridge/src/bridge.js"
  printf '%-8s %-10s %-8s %s\n' "$CONNECT_PORT" "TARS" "$(port_word "$CONNECT_PORT")" "connect/server/index.ts"
  printf '%-8s %-10s %-8s %s\n' "$PHONE_PORT" "能力桥" "$(port_word "$PHONE_PORT")" "dsh-app-phone（系统 App）"
  printf '%-8s %-10s %-8s %s\n' "$DSH_WEB_PORT" "DSH Web" "$(port_word "$DSH_WEB_PORT")" "手机 DSH（协作端）"
  echo
  for _n in bridge connect; do
    _p=$(read_pid "$_n")
    if [ -n "$_p" ] && pid_alive "$_p"; then
      echo "$_n pid：$_p（存活）"
    elif [ -n "$_p" ]; then
      echo "$_n pid：$_p（进程已不在）"
    else
      echo "$_n pid：无记录"
    fi
  done
  if token_ok; then
    echo "令牌：$TOKEN_FILE（$(token_len) 字节）"
  else
    echo "令牌：$TOKEN_FILE 缺失/为空"
  fi
  echo "AutoX：$(autox_word)（$AUTOX_DIR/state.json）"
  echo "配置：$ROOT/bridge/config.json $(
    if [ -f "$ROOT/bridge/config.json" ]; then printf '%s' '存在'; else printf '%s' '缺失'; fi
  )"
  echo
  echo "== 部署就绪 6 步"
  echo "  1) 端口 :$BRIDGE_PORT：$(port_word "$BRIDGE_PORT")"
  check_bridge_handoff_ready
  _ready_handoff=$?
  case "$_ready_handoff" in
    0) echo "  2) 新版 handoff 路由：OK（HTTP 200 /api/handoff/status）" ;;
    1) echo "  2) 新版 handoff 路由：FAIL（HTTP 404，旧版桥占口）" >&2
       print_old_bridge_warning ;;
    *) echo "  2) 新版 handoff 路由：无法确认（HTTP ${BRIDGE_HANDOFF_CODE:-unknown}）" ;;
  esac
  if token_ok; then
    echo "  3) 控制台令牌：OK（$TOKEN_FILE，$(token_len) 字节）"
  else
    echo "  3) 控制台令牌：缺失/为空（$TOKEN_FILE）"
  fi
  echo "  4) AutoX 心跳：$(autox_word)（$AUTOX_DIR/state.json）"
  _cp_dir="$ROOT/bridge/state/checkpoints"
  if [ -d "$_cp_dir" ]; then
    _cp_n=$(ls -1 "$_cp_dir" 2>/dev/null | wc -l | tr -d ' \r\n')
    echo "  5) checkpoints 目录：OK（$_cp_dir，$_cp_n 项）"
  else
    echo "  5) checkpoints 目录：待创建（$_cp_dir；首次存档后出现）"
  fi
  _lan_ip=$(lan_ip)
  if [ -n "$_lan_ip" ]; then
    echo "  6) 本机 LAN 就绪：http://$_lan_ip:$BRIDGE_PORT/（手机与 PC 需同一 Wi-Fi）"
  else
    echo "  6) 本机 LAN 就绪：未取到 IP；手机与 PC 接同一 Wi-Fi 后访问 http://<本机IP>:$BRIDGE_PORT/"
    echo "     排查：ip -4 addr show | grep 'inet '；ifconfig | grep 'inet addr:'（排除 127.* / 169.254.*）"
  fi
  if port_open "$PHONE_PORT"; then
    echo "  · :$PHONE_PORT 能力桥：open（已纳管探测；由 dsh-app-phone 自身提供，本脚本不拉起）"
  else
    echo "  · :$PHONE_PORT 能力桥：closed（安全恢复：在手机 DSH/PhoneAgent 界面开启手机能力桥后再复测；"
    echo "    本脚本与 boot-revive 只探测、不跨 UID 拉起，不会把此状态计为启动失败）"
  fi
  echo "  7) Shizuku rish：$(rish_word) · 已学过程：$(procedures_word)"
  echo
  echo "提示：本包不含任何真实令牌；install 只在本机把 bridge.token 写进 bridge/config.json。"
  return 0
}

cmd_install() {
  echo "== 安装自检：$ROOT"
  _missing=0
  for _rel in \
    "connect/server/index.ts" \
    "connect/package.json" \
    "connect/ui/layout-touch.css" \
    "bridge/src/bridge.js" \
    "bridge/package.json" \
    "autox/notify-comm-agent.js" \
    "config/config.android.template.json" \
    "scripts/mcp-comm-entry.yml"; do
    if [ -e "$ROOT/$_rel" ]; then
      echo "  ✓ $_rel"
    else
      echo "  ✗ $_rel"
      _missing=$((_missing + 1))
    fi
  done
  if [ "$_missing" -gt 0 ]; then
    echo "✗ 布局不完整（缺 $_missing 项），先重新推送整包" >&2
    return 1
  fi

  mkdir -p "$RUN_DIR" "$LOG_DIR" 2>/dev/null || true
  echo "  ✓ run 目录：$RUN_DIR"

  if [ ! -f "$ROOT/bridge/config.json" ]; then
    if [ -f "$ROOT/config/config.android.template.json" ]; then
      cp "$ROOT/config/config.android.template.json" "$ROOT/bridge/config.json"
      echo "  ✓ 已从模板生成 bridge/config.json"
    else
      echo "  ✗ 缺 config 模板，无法生成 bridge/config.json" >&2
      return 1
    fi
  else
    echo "  · bridge/config.json 已存在，保留不动（模板不会覆盖现场配置）"
  fi

  chmod +x "$ROOT/scripts/start-android-connect.sh" 2>/dev/null || true
  echo "  ✓ 脚本可执行位已设置（如文件系统支持）"

  sync_console_token

  echo
  echo "== 下一步"
  echo "   1) 在 AutoX 里运行 autox/notify-comm-agent.js（授予通知使用权 + 悬浮窗 + 无障碍）"
  echo "   2) sh $ROOT/scripts/start-android-connect.sh start"
  echo "   3) sh $ROOT/scripts/start-android-connect.sh status"
  echo
  echo "本脚本**不修改任何开机自启**（/etc/init.d、.bashrc、AutoX 开机任务都不碰）。"
  return 0
}

cmd_restart() {
  cmd_stop
  sleep 1
  cmd_start
}

usage() {
  sed -n '2,32p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || true
  echo
  echo "子命令：start | stop | restart | status | install"
}

case ${1:-} in
  start) cmd_start ;;
  stop) cmd_stop ;;
  restart) cmd_restart ;;
  status) cmd_status ;;
  install) cmd_install ;;
  ""|-h|--help|help) usage ;;
  *)
    echo "未知子命令：$1" >&2
    usage >&2
    exit 2
    ;;
esac
