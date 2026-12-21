#!/data/data/com.termux/files/usr/bin/sh
# W59 · 一键安装 Termux:Boot 自活入口（不要求 root）
# 做三件事：安装 ~/.termux/boot/01-vivian-revive.sh、提示 Termux:Boot / 电池白名单、校验可执行权限。
# 幂等：重复执行只会刷新链接与权限，不重复叠加启动项。

set -u

BASE=${TARS_ANYWHERE_DIR:-/sdcard/tars-anywhere}
SELF_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd) || SELF_DIR=.
BOOT_DIR="$HOME/.termux/boot"
BOOT_ENTRY="$BOOT_DIR/01-vivian-revive.sh"
SSHD_ENTRY="$BOOT_DIR/00-sshd.sh"
BOOT_SCRIPT="$SELF_DIR/boot-revive.sh"
WATCHDOG_SCRIPT="$SELF_DIR/resource-watchdog.sh"

mkdir -p "$BASE" "$BOOT_DIR" 2>/dev/null || true

say() {
  printf '%s\n' "$*"
}

say "== W59 Termux 自活安装 =="
say "脚本目录：$SELF_DIR"

if [ ! -f "$BOOT_SCRIPT" ]; then
  say "✗ 缺少 boot-revive.sh：$BOOT_SCRIPT"
  exit 1
fi

chmod +x "$BOOT_SCRIPT" "$WATCHDOG_SCRIPT" 2>/dev/null || true
say "· /sdcard 执行位仅尽力设置；自启入口统一走 Termux 内部 wrapper"

# 00-sshd.sh：开机先拉起 sshd，避免无线 ADB 重启后失联。
{
  printf '%s\n' '#!/data/data/com.termux/files/usr/bin/sh'
  printf '%s\n' 'export PATH="/data/data/com.termux/files/usr/bin:$PATH"'
  printf '%s\n' 'pgrep -x sshd >/dev/null 2>&1 || sshd'
} > "$SSHD_ENTRY" 2>/dev/null || { say "✗ 写入 00-sshd.sh 失败"; exit 1; }
chmod 700 "$SSHD_ENTRY" 2>/dev/null || true
sh -n "$SSHD_ENTRY" 2>/dev/null || { say "✗ 00-sshd.sh 语法错误"; exit 1; }
[ -x "$SSHD_ENTRY" ] || { say "✗ 00-sshd.sh 不可执行"; exit 1; }
say "✓ 已安装 00-sshd.sh（700，开机拉起 sshd）"

# 01-vivian-revive.sh：默认生成固定 PATH + /sdcard 就绪等待的 wrapper。
# 仅排障时可用 TARS_BOOT_USE_SYMLINK=1 退回软链（要求 /sdcard 真支持执行位）。
rm -f "$BOOT_ENTRY" 2>/dev/null || true
USED_SYMLINK=0
if [ "${TARS_BOOT_USE_SYMLINK:-0}" = "1" ] && [ -x "$BOOT_SCRIPT" ] \
  && ln -s "$BOOT_SCRIPT" "$BOOT_ENTRY" 2>/dev/null; then
  USED_SYMLINK=1
  say "✓ 已安装软链（排障模式）：$BOOT_ENTRY → $BOOT_SCRIPT"
fi
if [ "$USED_SYMLINK" -eq 0 ]; then
  {
    printf '%s\n' '#!/data/data/com.termux/files/usr/bin/sh'
    printf '%s\n' 'export PATH="/data/data/com.termux/files/usr/bin:$PATH"'
    printf 'BOOT_SCRIPT="%s"\n' "$BOOT_SCRIPT"
    printf '%s\n' 'i=0'
    printf '%s\n' 'while [ ! -r "$BOOT_SCRIPT" ] && [ "$i" -lt 30 ]; do sleep 1; i=$((i + 1)); done'
    printf '%s\n' 'exec sh "$BOOT_SCRIPT" "$@"'
  } > "$BOOT_ENTRY" 2>/dev/null || { say "✗ 写入自活 wrapper 失败"; exit 1; }
  chmod 700 "$BOOT_ENTRY" 2>/dev/null || true
  sh -n "$BOOT_ENTRY" 2>/dev/null || { say "✗ 自活 wrapper 语法错误"; exit 1; }
  [ -x "$BOOT_ENTRY" ] || { say "✗ 自活入口不可执行"; exit 1; }
  say "✓ 已安装 01-vivian-revive.sh（700，PATH + /sdcard 就绪等待 ≤30s）"
fi

# Termux:Boot 检测（没装只提示，不自动装 APK）。
if command -v pm >/dev/null 2>&1; then
  if pm list packages 2>/dev/null | grep -q 'com.termux.boot'; then
    say "✓ 已检测到 Termux:Boot（com.termux.boot）"
  else
    say "⚠ 未检测到 Termux:Boot：请从 F-Droid 安装 Termux:Boot，并先手动打开一次 App 授予自启"
  fi
else
  say "⚠ 无法调用 pm，跳过 Termux:Boot 检测"
fi

# 电池优化白名单提示（只给命令，不替用户点系统设置）。
say "ℹ 电池优化：设置 → 应用 → Termux → 电池 → 不优化 / 允许后台；"
say "  部分 ROM 还需在「自启动管理」里允许 Termux 与 AutoX 自启。"

say "ℹ 首次验证：sh \"$BOOT_SCRIPT\" manual"
say "ℹ 自活结果：$BASE/last-revive.json"
exit 0
