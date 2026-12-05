# 连接手机（安卓 / 苹果）

把手机屏幕投到电脑上用鼠标键盘操作，或用命令行查状态、传文件、点界面。安卓走 scrcpy + adb；苹果走 macOS 自带的「iPhone 镜像」。两者能力差很多，先看下表再答用户。

| | 安卓 | 苹果 |
|---|---|---|
| 投屏并操作 | scrcpy，USB 或局域网 | 「iPhone 镜像」，无线，需 macOS 15+、iOS 18+ |
| 只看画面 | scrcpy | QuickTime（USB）或 AirPlay 投到 Mac |
| 命令行点界面、截图、装 App、查系统状态 | 都能，走 adb | 不能。没有 Xcode 开发环境时只能让用户在窗口里操作 |
| 传文件 | `adb push` / `adb pull`，或拖进投屏窗口 | 拖进镜像窗口 / 隔空投送 |
| 手机端要做的 | 开发者选项里开 USB 调试，点允许 | 同一 Apple 账户，蓝牙和 Wi-Fi 打开，手机锁屏放在旁边 |

## 先探测

```bash
"{{TOOLKIT_DIR}}/mobile/scripts/devices.sh"
```

列出 adb 看到的安卓设备、USB 上的 iPhone/iPad，并逐项检查这台 Mac 能不能用 iPhone 镜像（macOS 版本、芯片、App 是否存在）。用户只说「连手机」时先跑它，按结果决定走哪边。

## 安卓

```bash
"{{TOOLKIT_DIR}}/mobile/scripts/android-connect.sh" --check   # 装 scrcpy/adb（缺了自动 brew 装）、查授权、打印机型
"{{TOOLKIT_DIR}}/mobile/scripts/android-connect.sh"           # 再启动投屏，默认 --keyboard=uhid，额外参数透传给 scrcpy
```

**投屏进程不要放进后台任务**：后台任务有运行时限，到点被杀，投屏窗口跟着关。要长期开着，交给「终端」App 跑：

```bash
mkdir -p /tmp/mobile-scrcpy
printf '#!/bin/bash\nexec "%s"\n' "{{TOOLKIT_DIR}}/mobile/scripts/android-connect.sh" > /tmp/mobile-scrcpy/launch.command
chmod +x /tmp/mobile-scrcpy/launch.command && open -a Terminal /tmp/mobile-scrcpy/launch.command
pgrep -x scrcpy   # 等几秒，有 pid 才算起来了
```

`open -a Terminal` 不需要额外授权；别用 `osascript` 驱动终端，会弹「自动化」权限框。

按任务读参考文档：

| 任务 | 文件 |
|---|---|
| 手机端设置、无线连接、中文输入、传文件、快捷键、故障排查、不投屏时用 adb 点界面、查手机网络与 SIM 状态 | `{{TOOLKIT_DIR}}/mobile/references/android.md` |
| 在手机上配 SOCKS5 代理（v2rayNG）、防泄露检查、Always-on VPN、改时区 | `{{TOOLKIT_DIR}}/mobile/references/android-proxy.md` |
| Google 账号登不上、旧系统侧载升级 WebView / Chrome / YouTube、验 APK 签名 | `{{TOOLKIT_DIR}}/mobile/references/android-sideload.md` |

## 苹果

```bash
"{{TOOLKIT_DIR}}/mobile/scripts/ios.sh" mirror      # 打开 iPhone 镜像（可操作）
"{{TOOLKIT_DIR}}/mobile/scripts/ios.sh" quicktime   # 打开 QuickTime，USB 看画面
"{{TOOLKIT_DIR}}/mobile/scripts/ios.sh" airplay     # 打印 AirPlay 投到 Mac 的步骤
```

条件、限制、命令行能做到哪一步，读 `{{TOOLKIT_DIR}}/mobile/references/ios.md`。

## 共同规矩

- 账号密码、锁屏密码、验证码让用户自己在投屏窗口里输入，不要经手用户凭据。
- 自己产生的临时文件（Mac 上的截图、dump，手机 `/sdcard` 上的文件）用完删掉。
- 改过的手机设置（动画开关等）走之前改回去。
