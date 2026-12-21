#!/bin/sh
# W54-B · 安卓 Termux 轻量增量备份（POSIX sh）
#
# 口径（报告 D 块 / 任务书 §4）：
#   - 打包 VIVIAN.json + persona/ + data/ + refs/ + state/ + procedures/ + plugins/；
#   - 内容寻址：objects/<sha256> 只存一份，第二次运行 newObjects≈0；
#   - 先写 tmp/*.part 再 rename，latest.json 原子替换；中断不毁旧 latest；
#   - 严格排除 *.token / config.json / *.keystore / .env / node_modules / logs / cache / tmp；
#   - PC 同步端点可选：失败只记 pcSync=degraded，本地备份仍 lastOk=true；
#   - 只产出清单与对象，不写任何密钥值到 manifest。
#
# 触发：Termux cron / termux-job-scheduler 每 6h 调一次：
#   0 */6 * * * VIVIAN_SRC=/root/vivian sh /data/data/com.termux/files/home/backup-vivian.sh
#
# 环境变量：
#   VIVIAN_SRC        源根（默认 /root/vivian）
#   VIVIAN_BACKUP_DIR 落点（默认 /sdcard/Backup/vivian）
#   VIVIAN_PC_SYNC    可选 PC 同步端点（POST JSON manifest）
#   VIVIAN_MAX_FILES  单次文件上限（默认 20000）
#   VIVIAN_MAX_BYTES  单次字节上限（默认 200MB）

set -eu

SRC="${VIVIAN_SRC:-/root/vivian}"
DST="${VIVIAN_BACKUP_DIR:-/sdcard/Backup/vivian}"
PC_ENDPOINT="${VIVIAN_PC_SYNC:-}"
MAX_FILES="${VIVIAN_MAX_FILES:-20000}"
MAX_BYTES="${VIVIAN_MAX_BYTES:-209715200}"

umask 077

mkdir -p "$DST/objects" "$DST/manifests" "$DST/tmp"

cleanup_tmp() {
  find "$DST/tmp" -type f -mmin +120 -exec rm -f {} \; 2>/dev/null || true
}
cleanup_tmp

ID="$(date +%Y%m%d-%H%M%S)"
TS="$(date +%Y-%m-%dT%H:%M:%S%z)"
LIST="$DST/tmp/list.$ID"
BODY="$DST/tmp/manifest.$ID.part"
MAN="$DST/manifests/$ID.json"
FILES_JSON="$DST/tmp/files.$ID"

# 1) 枚举白名单：连续态树 + profiles 配置 + plugins + 软技能库（两种根路径兼容）
{
  if [ -f "$SRC/VIVIAN.json" ]; then printf '%s\n' "$SRC/VIVIAN.json"; fi
  for f in home/profiles/vivian/cordis.patch.yml home/profiles/vivian/cordis.yml home/profiles/vivian/package.json; do
    if [ -f "$SRC/$f" ]; then printf '%s\n' "$SRC/$f"; fi
  done
  for sub in persona data refs state procedures plugins workspace/vivian-skills vivian-skills; do
    if [ -d "$SRC/$sub" ]; then find "$SRC/$sub" -type f 2>/dev/null || true; fi
  done
} > "$LIST"

is_excluded() {
  # 入参是相对 SRC 的路径
  case "$1" in
    node_modules/*|*/node_modules/*) return 0 ;;
    logs/*|*/logs/*) return 0 ;;
    cache/*|*/cache/*) return 0 ;;
    tmp/*|*/tmp/*) return 0 ;;
    *.token|*/*.token) return 0 ;;
    *.keystore|*/*.keystore) return 0 ;;
    .env|*/.env|*.env) return 0 ;;
    config.json|*/config.json) return 0 ;;
  esac
  return 1
}

sha_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

FILES=0
BYTES=0
NEW=0
REUSED=0
FIRST=1
TOO_LARGE=0

printf '[' > "$BODY"

while IFS= read -r f; do
  [ -n "$f" ] || continue
  rel="${f#"$SRC"/}"
  if is_excluded "$rel"; then continue; fi
  if [ ! -f "$f" ]; then continue; fi

  if [ "$FILES" -ge "$MAX_FILES" ] || [ "$BYTES" -ge "$MAX_BYTES" ]; then
    TOO_LARGE=1
    break
  fi

  size="$(wc -c < "$f" | tr -d ' ')"
  mtime="$(date -r "$f" +%s 2>/dev/null || printf '0')"
  sha="$(sha_of "$f")"
  obj="$DST/objects/$sha"

  if [ -f "$obj" ]; then
    REUSED=$((REUSED + 1))
  else
    part="$DST/tmp/$sha.part.$$"
    cp "$f" "$part"
    # 同一目录文件系统内 rename 才是原子的
    mv "$part" "$obj"
    NEW=$((NEW + 1))
  fi

  esc_rel="$(json_escape "$rel")"
  if [ "$FIRST" -eq 1 ]; then FIRST=0; else printf ',' >> "$BODY"; fi
  printf '{"path":"%s","size":%s,"mtime":%s,"sha256":"%s"}' \
    "$esc_rel" "$size" "$mtime" "$sha" >> "$BODY"

  FILES=$((FILES + 1))
  BYTES=$((BYTES + size))
done < "$LIST"

printf ']' >> "$BODY"

BODY_SHA="$(sha_of "$BODY")"
{
  printf '{"version":1,"id":"%s","createdAt":"%s",' "$ID" "$TS"
  printf '"source":"termux:%s","root":"VIVIAN.json + persona/ + data/ + refs/ + state/ + procedures/ + plugins/ + workspace/vivian-skills/ + vivian-skills/ + profiles config",' "$(json_escape "$SRC")"
  printf '"files":'
  cat "$BODY"
  printf ',"totals":{"files":%s,"bytes":%s,"newObjects":%s,"reusedObjects":%s},' "$FILES" "$BYTES" "$NEW" "$REUSED"
  printf '"excluded":["node_modules/","logs/","cache/","tmp/","*.token","config.json","*.keystore",".env"],'
  printf '"tooLarge":%s,"totalSha256":"%s"}\n' "$TOO_LARGE" "$BODY_SHA"
} > "$MAN.part"
mv "$MAN.part" "$MAN"

# 2) latest.json 原子指针：先写 .part 再 rename，中断最多丢本次不丢旧版
cp "$MAN" "$DST/tmp/latest.$ID.part"
mv "$DST/tmp/latest.$ID.part" "$DST/latest.json"

# 3) 可选 PC 同步：失败只降级，不回滚本地
PC_STATE="disabled"
PC_ERROR="null"
if [ -n "$PC_ENDPOINT" ]; then
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS --max-time 20 -X POST \
      -H 'content-type: application/json' \
      --data-binary "@$MAN" "$PC_ENDPOINT" >/dev/null 2>&1; then
      PC_STATE="ok"
    else
      PC_STATE="degraded"
      PC_ERROR='"pc_unreachable"'
    fi
  else
    PC_STATE="degraded"
    PC_ERROR='"curl_missing"'
  fi
fi

# 4) status.json 给控制面板：本地永远 ok，PC 单独三态
if [ -n "$PC_ENDPOINT" ]; then PC_ENABLED="true"; else PC_ENABLED="false"; fi
{
  printf '{"ok":true,"lastRun":"%s","lastOk":true,"files":%s,"bytes":%s,' "$TS" "$FILES" "$BYTES"
  printf '"newObjects":%s,"reusedObjects":%s,"local":{"path":"%s","status":"ok"},' "$NEW" "$REUSED" "$(json_escape "$DST")"
  printf '"pcSync":{"enabled":%s,"status":"%s","error":%s},' "$PC_ENABLED" "$PC_STATE" "$PC_ERROR"
  printf '"lastError":null}\n'
} > "$DST/status.json.part"
mv "$DST/status.json.part" "$DST/status.json"

rm -f "$LIST" "$BODY" "$FILES_JSON" 2>/dev/null || true

printf 'backup ok id=%s files=%s new=%s reused=%s pcSync=%s\n' "$ID" "$FILES" "$NEW" "$REUSED" "$PC_STATE"
exit 0
