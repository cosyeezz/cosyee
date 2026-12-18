"""列出安卓设备、USB 上的苹果设备和本机镜像条件。"""
import argparse
import os
import platform
import re
import shutil
import subprocess
import sys
from pathlib import Path


def read(*args):
    if not shutil.which(args[0]):
        return ""
    return subprocess.run(args, capture_output=True, encoding="utf-8", errors="replace").stdout.strip()


argparse.ArgumentParser(description=__doc__).parse_args()
if sys.platform == "darwin":
    os.environ["PATH"] += ":/opt/homebrew/bin:/usr/local/bin"
print("=== 安卓（adb）")
if shutil.which("adb"):
    print("\n".join(read("adb", "devices", "-l").splitlines()[1:]) or "没有设备，请检查 USB 数据线与调试授权。")
else:
    print("未安装 adb，见 android.md 安装说明。")
print("=== 苹果（USB）")
if sys.platform == "darwin":
    names = sorted(set(re.findall(r'"USB Product Name" = "((?:iPhone|iPad|iPod)[^"]*)"', read("ioreg", "-p", "IOUSB", "-w0", "-l"))))
elif os.name == "nt":
    names = read("powershell.exe", "-NoProfile", "-Command",
                 "[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); Get-PnpDevice -PresentOnly | "
                 "Where-Object InstanceId -like 'USB\\VID_05AC*' | Select-Object -ExpandProperty FriendlyName -Unique").splitlines()
else:
    names = []
    for vendor in Path("/sys/bus/usb/devices").glob("*/idVendor"):
        try:
            if vendor.read_text().strip() == "05ac":
                product = vendor.with_name("product")
                names.append(product.read_text().strip() if product.exists() else "Apple USB")
        except OSError:
            continue
print("\n".join(names) or "没有检测到 Apple USB 设备")
for uid in read("idevice_id", "-l").splitlines():
    print(read("ideviceinfo", "-u", uid, "-k", "DeviceName"), "/ iOS", read("ideviceinfo", "-u", uid, "-k", "ProductVersion"), "/", uid)
if sys.platform != "darwin":
    print("iPhone 镜像仅 macOS 可用")
else:
    ver = platform.mac_ver()[0]
    chip = platform.machine()
    supported = chip == "arm64" or "T2" in read("system_profiler", "SPiBridgeDataType")
    app = Path("/System/Applications/iPhone Mirroring.app").is_dir()
    print(f"macOS {ver}（需 15+），芯片 {chip} 符合要求：{supported}，镜像 App 已安装：{app}")
    print("Mac 满足条件，手机需 iOS 18+、同一 Apple 账户、蓝牙与 Wi-Fi 开启并锁屏。" if int(ver.split(".")[0]) >= 15 and supported and app else "可尝试 QuickTime 或 AirPlay，见 ios.md。")
