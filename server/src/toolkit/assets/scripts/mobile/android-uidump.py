import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
import xml.etree.ElementTree as ET

parser = argparse.ArgumentParser(description="列出安卓界面节点与 tap 坐标")
parser.add_argument("filter", nargs="?", default="", help="过滤文字、描述或 resource-id")
flt = parser.parse_args().filter.lower()
if sys.platform == "darwin":
    os.environ["PATH"] += ":/opt/homebrew/bin:/usr/local/bin"
if not shutil.which("adb"):
    sys.exit("未安装 adb，见 android.md 安装说明。")
if subprocess.run(["adb", "get-state"], capture_output=True).stdout.strip() != b"device":
    subprocess.call(["adb", "devices", "-l"])
    sys.exit("需要一台已允许 USB 调试的设备。")

with tempfile.TemporaryDirectory() as tmp:
    local = Path(tmp) / "uidump.xml"
    remote = "/sdcard/." + Path(tmp).name + ".xml"
    remove = ["adb", "shell", "rm", "-f", remote]
    try:
        for attempt in range(4):
            if subprocess.run(remove).returncode:
                sys.exit("无法清理手机上的旧 dump，请检查 USB 连接和授权。")
            dump = subprocess.run(["adb", "shell", "uiautomator", "dump", remote], capture_output=True)
            if subprocess.run(["adb", "pull", remote, str(local)], capture_output=True).returncode == 0:
                try:
                    root = ET.parse(local).getroot()
                    break
                except ET.ParseError:
                    pass
            if attempt < 3:
                time.sleep(2)
        else:
            sys.exit("dump 连续 4 次失败，请等待界面停止动画后重试。" + (dump.stdout + dump.stderr).decode(errors="replace"))
    finally:
        subprocess.run(remove)
count = 0
for node in root.iter("node"):
    a = node.attrib
    label = a.get("text") or a.get("content-desc", "")
    clickable = a.get("clickable") == "true"
    rid = a.get("resource-id", "")
    if not (clickable or label) or flt not in " ".join([label, a.get("content-desc", ""), rid]).lower():
        continue
    m = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", a.get("bounds", ""))
    if not m:
        continue
    bounds = tuple(map(int, m.groups()))
    x, y, right, bottom = bounds
    if right > x and bottom > y:
        label = label or rid.split("/")[-1] or a.get("class", "").split(".")[-1]
        print("tap %5d %5d  %s  %-44s %s" % ((x+right)//2, (y+bottom)//2, "C" if clickable else " ", label[:44], bounds))
        count += 1
print(f"共 {count} 项。C = clickable。坐标可直接用于 input tap。", file=sys.stderr)
