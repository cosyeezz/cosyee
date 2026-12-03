#!/usr/bin/env bash
# 在 Mac 上打开苹果手机的投屏 / 操作入口。
# 用法:
#   ios.sh mirror      打开「iPhone 镜像」（无线，可用鼠标键盘操作手机）
#   ios.sh quicktime   打开 QuickTime Player（USB，只看画面；录制源要手动切到 iPhone）
#   ios.sh airplay     打印 AirPlay 投到 Mac 的步骤（无线，只看画面）
set -uo pipefail
[[ "$(uname -s)" == "Darwin" ]] || { echo "只支持 macOS" >&2; exit 1; }

case "${1:-}" in
  mirror)
    app="/System/Applications/iPhone Mirroring.app"
    [[ -d "$app" ]] || { echo "本机没有 iPhone Mirroring.app（需 macOS 15+，Apple 芯片或 T2）。先跑 devices.sh 看原因" >&2; exit 1; }
    open "$app" || exit 1
    echo "已打开 iPhone 镜像。首次使用按窗口提示操作，并在 iPhone 上确认；之后手机保持锁屏，解锁手机会断开镜像。" ;;
  quicktime)
    open -a "QuickTime Player" || exit 1
    echo "已打开 QuickTime Player。让用户：用数据线连 iPhone 并点「信任此电脑」→ 菜单「文件 → 新建影片录制」→ 录制按钮旁的箭头里选这台 iPhone。" ;;
  airplay)
    echo "1. Mac：系统设置 → 通用 → 隔空投送与接力（AirDrop & Handoff）→ 打开「隔空播放接收器」。"
    echo "2. iPhone：和 Mac 连同一 Wi-Fi，控制中心 → 「屏幕镜像」→ 选这台 Mac。" ;;
  *)
    sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//' >&2
    exit 2 ;;
esac
