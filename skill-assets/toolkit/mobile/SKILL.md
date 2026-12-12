# 连接手机（安卓 / 苹果）

Windows、macOS 和 Linux 都可以用 scrcpy 投屏并操作安卓，用 adb 查状态、传文件、点界面。苹果设备的能力取决于电脑系统。

| 电脑 | 安卓 | iPhone / iPad |
|---|---|---|
| macOS | scrcpy + adb | iPhone 镜像可操作兼容的 iPhone；QuickTime（USB）或 AirPlay 可看画面 |
| Windows | scrcpy + adb | 探测 Apple USB 设备，已信任设备可查信息 |
| Linux | scrcpy + adb | 探测 Apple USB 设备，已信任设备可查信息 |

macOS / Linux 用 `python3 -I <脚本>`，Windows 用 `py -3 -I <脚本>`（没有 py 启动器时用 `python -I`，Windows 上的 python3 可能是应用商店占位程序）。

## 先探测

```bash
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/devices.py"
```

列出 adb 看到的安卓设备、USB 上的 iPhone/iPad，并逐项检查这台 Mac 能不能用 iPhone 镜像（macOS 版本、芯片、App 是否存在）。用户只说「连手机」时先跑它，按结果决定走哪边。

## 安卓

```bash
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/android-connect.py" --check   # 装 scrcpy/adb（macOS 用 brew，Windows 用 winget，Linux 仅提示安装命令）、查授权、打印机型
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/android-connect.py"           # 再启动投屏，默认 --keyboard=uhid，额外参数透传给 scrcpy
```

要让窗口在当前任务结束后继续运行，用独立模式。启动后检查输出的 PID，故障详情见输出的临时日志路径。

```bash
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/android-connect.py" --detach
```

按任务读参考文档：

| 任务 | 文件 |
|---|---|
| 手机端设置、无线连接、中文输入、传文件、快捷键、故障排查、不投屏时用 adb 点界面、查手机网络与 SIM 状态 | `{{TOOLKIT_DIR}}/mobile/references/android.md` |
| 在手机上配 SOCKS5 代理（v2rayNG）、防泄露检查、Always-on VPN、改时区 | `{{TOOLKIT_DIR}}/mobile/references/android-proxy.md` |
| Google 账号登不上、旧系统侧载升级 WebView / Chrome / YouTube、验 APK 签名 | `{{TOOLKIT_DIR}}/mobile/references/android-sideload.md` |

## 苹果

```bash
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/ios.py" mirror      # 打开 iPhone 镜像（可操作）
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/ios.py" quicktime   # 打开 QuickTime，USB 看画面
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/ios.py" airplay     # 打印 AirPlay 投到 Mac 的步骤
```

条件、限制、命令行能做到哪一步，读 `{{TOOLKIT_DIR}}/mobile/references/ios.md`。

## 共同规矩

- 账号密码、锁屏密码、验证码让用户自己在投屏窗口里输入，不要经手用户凭据。
- 自己产生的临时文件（电脑上的截图、dump，手机 `/sdcard` 上的文件）用完删掉。
- 改过的手机设置（动画开关等）走之前改回去。
