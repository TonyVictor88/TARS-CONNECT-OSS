#!/data/data/com.termux/files/usr/bin/sh
# W59 · 安卓盒子开机 / 崩溃后高概率自活（Termux:Boot 与 notify 互拉共用入口）
# 顺序：wake-lock → 防重入锁 → 重启风暴熔断检查 → :3100 桥 + :3210 TARS-CONNECT → :3120 只读探测 → 资源看门狗 → 写 last-revive.json。
# 只记录真实探测结果（curl 或端口探测），拉起失败写成 degraded，绝不伪造成功。

set -u

BASE=${TARS_ANYWHERE_DIR:-/sdcard/tars-anywhere}
LOCK_DIR="$BASE/.revive.lock"
HISTORY_FILE="$BASE/revive-history.tsv"
LAST_FILE="$BASE/last-revive.json"
CHECKPOINT_FILE="$BASE/checkpoint/latest.json"
LOG_FILE="$BASE/boot-revive.log"
REASON=${1:-${TARS_REVIVE_REASON:-boot}}
BRIDGE_PORT=${TARS_BRIDGE_PORT:-3100}
CONNECT_PORT=${TARS_CONNECT_PORT:-3210}
PHONE_PORT=${TARS_PHONE_PORT:-3120}
WINDOW_SECONDS=${TARS_REVIVE_WINDOW_SECONDS:-600}
MAX_REVIVES=${TARS_REVIVE_MAX:-5}
SELF_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd) || SELF_DIR=.

mkdir -p "$BASE" 2>/dev/null || true

log() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG_FILE" 2>/dev/null || true
}

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' 2>/dev/null || printf '%s' "$1"
}

write_last() {
  status=$1
  detail=$2
  bridge_ok=$3
  connect_ok=$4
  phone_ok=$5
  from_checkpoint=$6
  tmp="$LAST_FILE.tmp.$$"
  {
    printf '{"ok":%s,"at":%s,"atIso":"%s","reason":"%s","status":"%s",' \
      "$([ "$status" = revived ] && printf true || printf false)" \
      "$(date +%s)" "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$(json_escape "$REASON")" "$status"
    printf '"fromCheckpoint":%s,"health":{"bridge":%s,"connect":%s,"phone":%s},' \
      "$from_checkpoint" "$bridge_ok" "$connect_ok" "$phone_ok"
    printf '"ports":{"bridge":%s,"connect":%s,"phone":%s},"detail":"%s"}\n' \
      "$BRIDGE_PORT" "$CONNECT_PORT" "$PHONE_PORT" "$(json_escape "$detail")"
  } > "$tmp" 2>/dev/null && mv "$tmp" "$LAST_FILE" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
}

port_open() {
  port=$1
  if command -v curl >/dev/null 2>&1; then
    curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$port/" >/dev/null 2>&1 && return 0
    return 1
  fi
  if command -v nc >/dev/null 2>&1; then
    nc -z 127.0.0.1 "$port" >/dev/null 2>&1 && return 0
  fi
  return 1
}

prune_history() {
  now=$(date +%s)
  tmp="$HISTORY_FILE.tmp.$$"
  : > "$tmp" 2>/dev/null || true
  if [ -f "$HISTORY_FILE" ]; then
    while IFS= read -r ts; do
      case "$ts" in ''|*[!0-9]*) continue ;; esac
      if [ $((now - ts)) -lt "$WINDOW_SECONDS" ]; then printf '%s\n' "$ts" >> "$tmp"; fi
    done < "$HISTORY_FILE"
  fi
  mv "$tmp" "$HISTORY_FILE" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
}

count_recent_revives() {
  if [ -f "$HISTORY_FILE" ]; then wc -l < "$HISTORY_FILE" 2>/dev/null | tr -d ' '; else printf '0'; fi
}

# ── 防重入：boot 与 notify 同时触发时只放一个进来 ────────────────────────────
if mkdir "$LOCK_DIR" 2>/dev/null; then
  printf '%s\n' "$$" > "$LOCK_DIR/pid" 2>/dev/null || true
else
  holder=$(cat "$LOCK_DIR/pid" 2>/dev/null || printf '')
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
    log "revive-skip reason=$REASON holder=$holder"
    exit 3
  fi
  rm -rf "$LOCK_DIR" 2>/dev/null || true
  mkdir "$LOCK_DIR" 2>/dev/null || exit 3
  printf '%s\n' "$$" > "$LOCK_DIR/pid" 2>/dev/null || true
fi
trap 'rm -rf "$LOCK_DIR" 2>/dev/null || true' EXIT INT TERM HUP

# ── 熔断：10 分钟内 >=5 次重启请求则停在最小安全模式，不再高频拉起 ────────────
prune_history
recent=$(count_recent_revives)
if [ "${recent:-0}" -ge "$MAX_REVIVES" ] 2>/dev/null; then
  log "revive-refused reason=restart_storm recent=$recent window=${WINDOW_SECONDS}s"
  write_last refused restart_storm false false false "$([ -f "$CHECKPOINT_FILE" ] && printf true || printf false)"
  exit 0
fi
printf '%s\n' "$(date +%s)" >> "$HISTORY_FILE" 2>/dev/null || true

# ── wake-lock：拿得到就防休眠，拿不到不阻断 ────────────────────────────────
if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock 2>/dev/null && log "wake-lock acquired" || log "wake-lock failed"
else
  log "termux-wake-lock unavailable"
fi

from_checkpoint=false
[ -f "$CHECKPOINT_FILE" ] && from_checkpoint=true

# ── 拉起 :3100 + :3210：优先复用同目录已验证的启动器 ────────────────────────
launcher="$SELF_DIR/start-android-connect.sh"
launch_rc=1
if [ -f "$launcher" ]; then
  log "revive-launch via=$launcher"
  sh "$launcher" start >> "$LOG_FILE" 2>&1
  launch_rc=$?
else
  log "revive-launch missing $launcher（降级为端口探测，不猜启动命令）"
fi

# 最多等 10s，确认两个端口真的开了；返回码只作参考，判据是端口。
i=0
bridge_ok=false
connect_ok=false
while [ "$i" -lt 10 ]; do
  if port_open "$BRIDGE_PORT"; then bridge_ok=true; else bridge_ok=false; fi
  if port_open "$CONNECT_PORT"; then connect_ok=true; else connect_ok=false; fi
  [ "$bridge_ok" = true ] && [ "$connect_ok" = true ] && break
  i=$((i + 1))
  sleep 1
done

# :3120 是 dsh_app 自己的手机能力桥（Android 14 下 u0_a349 私有 PRoot，
# 与 Termux u0_a314 跨 UID），这里只探测、绝不跨 UID 拉起；关闭不算启动失败。
phone_ok=false
if port_open "$PHONE_PORT"; then
  phone_ok=true
  log "phone-bridge reachable http://127.0.0.1:$PHONE_PORT/"
else
  log "phone-bridge closed（不跨 UID 拉起；安全恢复：在手机 DSH/PhoneAgent 界面开启能力桥后再测）"
fi

# ── 资源看门狗：无则拉起（pgrep 不可用时按进程名近似判断） ──────────────────
watchdog="$SELF_DIR/resource-watchdog.sh"
if [ -f "$watchdog" ]; then
  running=false
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -f 'resource-watchdog.sh' >/dev/null 2>&1 && running=true
  else
    ps 2>/dev/null | grep -v grep | grep -q 'resource-watchdog.sh' && running=true
  fi
  if [ "$running" = false ]; then
    nohup sh "$watchdog" >> "$BASE/resource-watchdog.out" 2>&1 &
    log "watchdog-started pid=$!"
  else
    log "watchdog-already-running"
  fi
fi

if [ "$bridge_ok" = true ] && [ "$connect_ok" = true ]; then
  status=revived
elif [ "$launch_rc" -eq 0 ] || [ "$bridge_ok" = true ] || [ "$connect_ok" = true ]; then
  status=degraded
else
  status=degraded
fi

detail="launch_rc=$launch_rc bridge=$bridge_ok connect=$connect_ok phone=$phone_ok"
write_last "$status" "$detail" "$bridge_ok" "$connect_ok" "$phone_ok" "$from_checkpoint"
log "revive-done status=$status $detail checkpoint=$from_checkpoint"
exit 0
