#!/usr/bin/env bash
# 列出本机能连到的安卓 / 苹果手机，并检查「iPhone 镜像」的本机条件。只读，不改任何东西。
# 用法: devices.sh
set -uo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

echo "=== 安卓（adb）"
if command -v adb >/dev/null 2>&1; then
  list=$(adb devices -l 2>/dev/null | tail -n +2 | sed '/^[[:space:]]*$/d')
  if [[ -n "$list" ]]; then echo "$list" | sed 's/^/  /'; else echo "  没有设备（USB 线、USB 调试、授权弹框，见 android.md 故障排查）"; fi
else
  echo "  未安装 adb（macOS: brew install --cask android-platform-tools）"
fi

[[ "$(uname -s)" == "Darwin" ]] || { echo "=== 苹果：仅 macOS 支持，本机不是 macOS"; exit 0; }

echo "=== 苹果（USB）"
usb=$(ioreg -p IOUSB -w0 -l 2>/dev/null | grep -oE '"USB Product Name" = "(iPhone|iPad|iPod)[^"]*"' | sed 's/.*= //' | sort -u)
if [[ -n "$usb" ]]; then echo "$usb" | sed 's/^/  USB 已接入 /'; else echo "  USB 上没有 iPhone/iPad（iPhone 镜像走无线，不插线也能用）"; fi
if command -v idevice_id >/dev/null 2>&1; then
  for u in $(idevice_id -l 2>/dev/null); do
    echo "  $(ideviceinfo -u "$u" -k DeviceName 2>/dev/null) / iOS $(ideviceinfo -u "$u" -k ProductVersion 2>/dev/null) / $u"
  done
fi

echo "=== iPhone 镜像（本机条件）"
ver=$(sw_vers -productVersion); major=${ver%%.*}
chip=$(uname -m)
t2=no; [[ "$chip" == "arm64" ]] || { system_profiler SPiBridgeDataType 2>/dev/null | grep -q 'T2' && t2=yes; }
app="/System/Applications/iPhone Mirroring.app"
ok=1
if (( major >= 15 )); then echo "  macOS $ver  满足（需 15+）"; else echo "  macOS $ver  不满足，需 macOS 15 Sequoia 或更新"; ok=0; fi
if [[ "$chip" == "arm64" ]]; then echo "  芯片  Apple 芯片，满足"
elif [[ "$t2" == yes ]]; then echo "  芯片  Intel + T2，满足"
else echo "  芯片  Intel 无 T2，不支持"; ok=0; fi
if [[ -d "$app" ]]; then echo "  App   $app 存在"; else echo "  App   没有 iPhone Mirroring.app"; ok=0; fi
if (( ok )); then echo "  结论  Mac 侧满足。手机侧还需 iOS 18+、同一 Apple 账户、蓝牙和 Wi-Fi 打开、手机在旁边且锁屏"
else echo "  结论  这台 Mac 用不了 iPhone 镜像，只能用 QuickTime（USB）或 AirPlay 看画面，见 ios.md"; fi
