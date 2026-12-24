"""打开 iPhone 镜像、QuickTime 或显示 AirPlay 接收步骤。"""
import argparse
from pathlib import Path
import subprocess
import sys

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("mode", choices=["mirror", "quicktime", "airplay"])
mode = parser.parse_args().mode
if sys.platform != "darwin":
    sys.exit("仅 macOS 可用。可用 devices.py 查看 USB 设备；用户同意安装 libimobiledevice 后可读取已信任设备的信息。")
if mode == "mirror":
    app = "/System/Applications/iPhone Mirroring.app"
    if not Path(app).is_dir():
        sys.exit("缺少 iPhone 镜像，请运行 devices.py 检查系统版本和芯片。")
    if subprocess.call(["open", app]):
        sys.exit("打开 iPhone 镜像失败")
    print("首次使用请按窗口提示在手机上确认，之后保持手机锁屏。")
elif mode == "quicktime":
    if subprocess.call(["open", "-a", "QuickTime Player"]):
        sys.exit("打开 QuickTime Player 失败")
    print("用 USB 连接并信任电脑，选择「文件 → 新建影片录制」，从录制按钮旁的箭头选择 iPhone。")
else:
    print("Mac 系统设置 → 通用 → 隔空投送与接力 → 打开隔空播放接收器。iPhone 连同一 Wi-Fi，在控制中心的屏幕镜像中选择 Mac。")
