import argparse
import os
import re
import shutil
import subprocess
import sys

argparse.ArgumentParser(description="读取安卓设备、网络、VPN、出口 IP 与 SIM 状态").parse_args()
if sys.platform == "darwin":
    os.environ["PATH"] += ":/opt/homebrew/bin:/usr/local/bin"
if not shutil.which("adb"):
    sys.exit("未安装 adb，见 android.md 安装说明。")
if subprocess.run(["adb", "get-state"], capture_output=True).stdout.strip() != b"device":
    subprocess.call(["adb", "devices", "-l"])
    sys.exit("需要一台已允许 USB 调试的设备。")


def adb(*args):
    return subprocess.run(["adb", *args], capture_output=True, encoding="utf-8", errors="replace").stdout.strip()


def prop(name):
    return adb("shell", "getprop", name)


print("=== 设备")
for label, key in [("机型", "ro.product.model"), ("安卓", "ro.build.version.release"),
                   ("时区", "persist.sys.timezone"), ("语言", "persist.sys.locale")]:
    print(label, prop(key))
print("序列号", adb("get-serialno"))
print("=== 网络")
interfaces = [line.split() for line in adb("shell", "ip", "-o", "addr").splitlines()]
print("\n".join(f"{p[1]}  {p[3]}" for p in interfaces if len(p) >= 4 and p[1] != "lo") or "无网络接口")
conn = adb("shell", "dumpsys", "connectivity")
ssid = re.search(r'SSID: "[^"]*"', conn)
if ssid:
    print("Wi-Fi", ssid.group())
print("http_proxy", adb("shell", "settings", "get", "global", "http_proxy"))
vpn = re.search(r"EstablishingAppUid: (\d+)", conn)
if vpn:
    print("VPN 应用", [p for p in adb("shell", "pm", "list", "packages", "-U").splitlines() if p.endswith("uid:" + vpn[1])])
    for key in ["always_on_vpn_app", "always_on_vpn_lockdown"]:
        print(key, adb("shell", "settings", "get", "secure", key))
else:
    print("VPN 应用  无")
print("=== 出口 IP（从手机内部请求）")
reply = adb("shell", r'printf "GET /json HTTP/1.0\r\nHost: ipinfo.io\r\nUser-Agent: curl/8\r\n\r\n" | toybox nc -w 8 ipinfo.io 80')
print(reply[reply.index("{"):] if "{" in reply else "查询失败（无网络或代理不通）")
print("=== SIM / 运营商")
for label, prefix in [("当前网络", "gsm.operator."), ("SIM归属", "gsm.sim.operator.")]:
    print(label, *(prop(prefix + key) for key in ["numeric", "alpha", "iso-country"]))
print("漫游", prop("gsm.operator.isroaming"), "SIM状态", prop("gsm.sim.state"))
print("号码记录", adb("shell", "content", "query", "--uri", "content://telephony/siminfo",
                  "--projection", "_id:display_name:carrier_name:number"))
