"""检查安卓投屏工具和 USB 授权，启动 scrcpy。"""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time


def detached(command):
    with tempfile.NamedTemporaryFile(prefix="scrcpy-", suffix=".log", delete=False) as log:
        options = dict(stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        if os.name == "nt":
            flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
            try:
                child = subprocess.Popen(command, creationflags=flags | subprocess.CREATE_BREAKAWAY_FROM_JOB, **options)
            except PermissionError:
                child = subprocess.Popen(command, creationflags=flags, **options)
        else:
            child = subprocess.Popen(command, start_new_session=True, **options)
    time.sleep(1)
    if child.poll() is not None:
        sys.exit(f"投屏提前退出 ({child.returncode})，日志 {log.name}")
    print(f"PID {child.pid}  日志 {log.name}", flush=True)


def output(*args):
    return subprocess.run(args, capture_output=True, encoding="utf-8", errors="replace").stdout.strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--check", action="store_true", help="安装或提示所缺工具，并检查设备")
    group.add_argument("--detach", action="store_true", help="独立启动，打印 PID 和日志路径")
    options, extra = parser.parse_known_args()
    if sys.platform == "darwin":
        os.environ["PATH"] += ":/opt/homebrew/bin:/usr/local/bin"
    for tool, package in [("adb", "Google.PlatformTools"), ("scrcpy", "Genymobile.scrcpy")]:
        if shutil.which(tool):
            continue
        if sys.platform == "darwin":
            cmd = ["brew", "install"] + (["--cask", "android-platform-tools"] if tool == "adb" else ["scrcpy"])
        elif os.name == "nt":
            cmd = ["winget", "install", "--source", "winget", "--id", package, "--exact"]
        else:
            sys.exit(f"缺少 {tool}。请按发行版安装，例如 sudo apt install adb scrcpy，或安装官方发行包。")
        print("[安装]", " ".join(cmd), flush=True)
        if not shutil.which(cmd[0]) or subprocess.call(cmd) or not shutil.which(tool):
            sys.exit(f"找不到 {tool}，请核对安装结果与 PATH 后重试。")
    for cmd in [("adb", "version"), ("scrcpy", "--version")]:
        print("[版本]", output(*cmd).partition("\n")[0])
    state = subprocess.run(["adb", "get-state"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True).stdout.strip()
    if "unauthorized" in state:
        sys.exit("请在手机上允许 USB 调试；没有弹框时撤销 USB 调试授权后重插。")
    if "offline" in state:
        subprocess.call(["adb", "kill-server"])
        subprocess.call(["adb", "start-server"])
        time.sleep(1)
        state = output("adb", "get-state")
    if state.splitlines()[-1:] != ["device"]:
        subprocess.call(["adb", "devices", "-l"])
        sys.exit("请选择一台已授权的设备，检查 USB 数据线与 USB 调试。")
    print("[设备]", output("adb", "shell", "getprop", "ro.product.model"), "/ Android",
          output("adb", "shell", "getprop", "ro.build.version.release"), "/", output("adb", "get-serialno"))
    if not options.check:
        command = ["scrcpy", *(extra or ["--keyboard=uhid"])]
        if options.detach:
            detached(command)
        else:
            sys.exit(subprocess.call(command))


if __name__ == "__main__":
    main()
