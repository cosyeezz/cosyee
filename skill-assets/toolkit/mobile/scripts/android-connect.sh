#!/usr/bin/env bash
# 检查 scrcpy/adb 安装与设备授权，然后启动投屏。
# 用法: connect.sh [--check] [额外的 scrcpy 参数...]
# 不带参数时默认 --keyboard=uhid（物理键盘模式）。
set -uo pipefail
export PATH="/opt/homebrew/bin:$PATH"

check_only=0
if [[ "${1:-}" == "--check" ]]; then check_only=1; shift; fi

for pkg in "scrcpy:brew install scrcpy" "adb:brew install --cask android-platform-tools"; do
  bin="${pkg%%:*}"; cmd="${pkg#*:}"
  if ! command -v "$bin" >/dev/null 2>&1; then
    command -v brew >/dev/null 2>&1 || { echo "[安装] 缺少 $bin，且没有 brew。Windows: winget install Genymobile.scrcpy；Linux: 用发行版包管理器装 scrcpy 和 adb" >&2; exit 1; }
    echo "[安装] 缺少 $bin，执行: $cmd"
    eval "$cmd" || { echo "[安装] $bin 安装失败；若报 locked/Bottle destination already exists，确认没有 brew 进程在跑后重试一次" >&2; exit 1; }
  fi
done
echo "[版本] $(scrcpy --version 2>&1 | head -1)"
echo "[版本] $(adb version | head -1)"

state=$(adb get-state 2>/dev/null)
case "$state" in
  device) ;;
  unauthorized)
    echo "[设备] unauthorized：手机上没确认授权。拔插一次 USB，在手机弹框点「允许 USB 调试」并勾「始终允许」；" >&2
    echo "       弹框不出现就去开发者选项「撤销 USB 调试授权」后重插。" >&2
    exit 1 ;;
  offline)
    echo "[设备] offline，重启 adb 服务后重试…" >&2
    adb kill-server >/dev/null 2>&1; adb start-server >/dev/null 2>&1; sleep 1
    [[ "$(adb get-state 2>/dev/null)" == "device" ]] || { echo "[设备] 仍 offline，拔插 USB 再试" >&2; exit 1; } ;;
  *)
    echo "[设备] 没有已连接的设备。检查：USB 线是否支持数据、开发者选项里 USB 调试是否打开。" >&2
    adb devices -l >&2
    exit 1 ;;
esac

echo "[设备] $(adb shell getprop ro.product.model | tr -d '\r') / Android $(adb shell getprop ro.build.version.release | tr -d '\r') / $(adb get-serialno | tr -d '\r')"
(( check_only )) && exit 0

args=("$@"); [[ ${#args[@]} -eq 0 ]] && args=(--keyboard=uhid)
echo "[启动] scrcpy ${args[*]}"
echo "       （老机型（实测 Android 9）启动时常报一次 IllegalStateException 属正常，会自动降级重试；黑屏再加 -m 1024）"
exec scrcpy "${args[@]}"
