#!/data/data/com.termux/files/usr/bin/sh
# W59 · 安卓盒子轻量资源看门狗（POSIX sh / Termux）
# 每 TARS_WATCHDOG_INTERVAL 秒采样一次内存、最高热区温度、可用磁盘，原子写 resource-state.json；
# 临界低内存时清理 /sdcard/tars-anywhere/tmp 下的临时文件，并在本脚本日志里留痕。

set -u

BASE=${TARS_ANYWHERE_DIR:-/sdcard/tars-anywhere}
STATE_FILE="$BASE/resource-state.json"
LOG_FILE="$BASE/resource-watchdog.log"
TMP_DIR="$BASE/tmp"
INTERVAL=${TARS_WATCHDOG_INTERVAL:-30}
CRITICAL_MEM_MIB=${TARS_CRITICAL_MEM_MIB:-320}
WARN_MEM_MIB=${TARS_WARN_MEM_MIB:-650}
CRITICAL_THERMAL_C=${TARS_CRITICAL_THERMAL_C:-47}
WARN_THERMAL_C=${TARS_WARN_THERMAL_C:-43}

mkdir -p "$BASE" "$TMP_DIR" 2>/dev/null || true

log() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG_FILE" 2>/dev/null || true
}

mem_available_mib() {
  awk '/^MemAvailable:/ { printf "%d", $2 / 1024; found=1 } END { if (!found) print 0 }' /proc/meminfo 2>/dev/null || printf '0'
}

swap_free_mib() {
  awk '/^SwapFree:/ { printf "%d", $2 / 1024; found=1 } END { if (!found) print 0 }' /proc/meminfo 2>/dev/null || printf '0'
}

thermal_max_c() {
  max=0
  for zone in /sys/class/thermal/thermal_zone*/temp; do
    [ -r "$zone" ] || continue
    raw=$(cat "$zone" 2>/dev/null) || continue
    [ -n "$raw" ] || continue
    # 多数平台是毫摄氏度；小于 200 的值按摄氏度处理，避免 38 被当成 0.038。
    value=$(awk -v v="$raw" 'BEGIN { if (v > 200) printf "%d", v / 1000; else printf "%d", v }')
    if [ "$value" -gt "$max" ] 2>/dev/null; then max=$value; fi
  done
  printf '%d' "$max"
}

disk_free_mib() {
  df -k "${1:-$BASE}" 2>/dev/null | awk 'NR==2 { printf "%d", $4 / 1024; found=1 } END { if (!found) print 0 }'
}

clean_tmp() {
  removed=0
  if [ -d "$TMP_DIR" ]; then
    # 只删确定是临时产物的文件：*.tmp / *.part / 1 天前的普通文件。
    find "$TMP_DIR" -type f \( -name '*.tmp' -o -name '*.part' \) -exec rm -f {} \; 2>/dev/null || true
    find "$TMP_DIR" -type f -mtime +1 -exec rm -f {} \; 2>/dev/null || true
    removed=$(find "$TMP_DIR" -type f 2>/dev/null | wc -l | tr -d ' ')
  fi
  log "critical-cleanup tmp_remaining=$removed"
}

write_state() {
  mem=$1
  swap=$2
  thermal=$3
  disk=$4
  rss=$5
  level=$6
  reason=$7
  tmp_state="$STATE_FILE.tmp.$$"
  {
    printf '{"ok":true,"at":%s,"source":"resource-watchdog",' "$(date +%s)"
    printf '"memAvailableMiB":%s,"swapFreeMiB":%s,"thermalC":%s,"diskFreeMiB":%s,"rssMiB":%s,' \
      "$mem" "$swap" "$thermal" "$disk" "$rss"
    printf '"level":"%s","reason":"%s","intervalSec":%s}\n' "$level" "$reason" "$INTERVAL"
  } > "$tmp_state" 2>/dev/null && mv "$tmp_state" "$STATE_FILE" 2>/dev/null || rm -f "$tmp_state" 2>/dev/null || true
}

rss_mib() {
  # 看门狗自身 RSS 仅作参考；盒子主进程 RSS 由资源守护模块负责。
  pid=$$
  awk '/^VmRSS:/ { printf "%d", $2 / 1024 }' "/proc/$pid/status" 2>/dev/null || printf '0'
}

log "watchdog-start interval=${INTERVAL}s state=$STATE_FILE"
while :; do
  mem=$(mem_available_mib)
  swap=$(swap_free_mib)
  thermal=$(thermal_max_c)
  disk=$(disk_free_mib "$BASE")
  rss=$(rss_mib)

  level=normal
  reason=ok
  if [ "$mem" -lt "$CRITICAL_MEM_MIB" ] 2>/dev/null; then
    level=critical; reason=mem_critical
  elif [ "$thermal" -ge "$CRITICAL_THERMAL_C" ] 2>/dev/null; then
    level=critical; reason=thermal_critical
  elif [ "$mem" -lt "$WARN_MEM_MIB" ] 2>/dev/null; then
    level=warn; reason=mem_low
  elif [ "$thermal" -ge "$WARN_THERMAL_C" ] 2>/dev/null; then
    level=warn; reason=thermal_high
  fi

  write_state "$mem" "$swap" "$thermal" "$disk" "$rss" "$level" "$reason"
  if [ "$level" = critical ]; then
    clean_tmp
  fi

  # 日志超过 200KB 时只保留最后 500 行，避免自己把 /sdcard 写满。
  if [ -f "$LOG_FILE" ]; then
    size=$(wc -c < "$LOG_FILE" 2>/dev/null | tr -d ' ')
    if [ "${size:-0}" -gt 204800 ] 2>/dev/null; then
      tail -n 500 "$LOG_FILE" > "$LOG_FILE.tmp.$$" 2>/dev/null && mv "$LOG_FILE.tmp.$$" "$LOG_FILE" 2>/dev/null || rm -f "$LOG_FILE.tmp.$$" 2>/dev/null || true
    fi
  fi

  sleep "$INTERVAL"
done
