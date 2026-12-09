# 安卓：scrcpy + adb

工具是 [scrcpy](https://github.com/Genymobile/scrcpy)：手机屏幕投到电脑，鼠标键盘直接操作，手机端不装 App，走 adb 通道（USB 或局域网）。参数以本机 `scrcpy --help` 为准。

## 目录

- [安装](#安装)
- [手机端设置](#手机端设置)
- [无线连接](#无线连接)
- [打字（最容易踩的坑）](#打字最容易踩的坑)
- [传文件](#传文件)
- [常用参数与快捷键](#常用参数与快捷键)
- [故障排查](#故障排查)
- [不投屏时用 adb 点界面](#不投屏时用-adb-点界面)
- [查手机状态](#查手机状态)

## 安装

```bash
# macOS
brew install scrcpy
brew install --cask android-platform-tools   # 提供 adb，scrcpy 运行时要在 PATH 里找到它

# Windows
winget install --id Genymobile.scrcpy -e
winget install --id Google.PlatformTools -e

# Linux（仓库提供软件包时，例如 Debian）
sudo apt install adb scrcpy
```

`brew install scrcpy` 报 `already locked` 或 `Bottle destination already exists` 时，先 `ps -ef | grep [b]rew` 确认没有 brew 进程在跑，再重试一次。各系统均可用以下替代命令：超时用 `curl --max-time`，转发用 `{{TOOLKIT_DIR}}/scripts/mobile/usb-relay.py`，验签用 `{{TOOLKIT_DIR}}/scripts/mobile/apksig.py`。

## 手机端设置

1. 设置 → 关于手机 → 连点「版本号」7 次，开启开发者选项。
2. 开发者选项 → 打开 **USB 调试**。
3. 插 USB，手机弹框点「允许」，勾「始终允许」。

厂商差异：小米 / 红米还要打开 **USB 调试（安全设置）**，否则只有画面、点击无效；OPPO / vivo 可能要关掉「权限监控」一类的选项。

老系统的已知限制（不用排查）：
- 声音转发要 Android 11 以上，日志里有 `Audio disabled: it is not supported before Android 11`。
- 启动时报一次 `Capture/encoding error: java.lang.IllegalStateException`，随后 `Applying video encoder constraints` 自动重试并出画面（实测 Android 9）。只报一次、进程还在就不用管。

## 无线连接

先用 USB 连一次，然后 `scrcpy --tcpip --keyboard=uhid`，自动切到 TCP/IP，之后可以拔线。手机和电脑要在同一局域网；手机换 Wi-Fi 或重启后要重新用 USB 走一遍。

## 打字（最容易踩的坑）

默认 `sdk` 键盘模式把字符模拟成按键发给安卓，**安卓按键表里没有汉字**，Mac 上用中文输入法打出的字一个都进不去，日志刷 `Could not inject char u+XXXX`。换键盘模式也没用：Mac 输入法在 scrcpy 之前就把按键吃掉了。

| 方案 | 做法 | 适用 |
|---|---|---|
| 剪贴板中转 | Mac 上打好中文 → `Cmd+C` → 投屏窗口点输入框 → `Cmd+V` | 中文、长文本 |
| 手机输入法 + 物理键盘 | `--keyboard=uhid` 启动，**Mac 输入法切英文**，拼音和选字在手机上完成 | 连续打字 |
| 默认 sdk 模式 | 直接打 | 只打英文 / 数字 |

`uhid` 下手机把电脑键盘当外接物理键盘（`adb shell dumpsys input` 里有名为 `scrcpy` 的设备）。要打中文得给手机输入法加中文：Gboard 设置 → Languages → Add keyboard → 中文(简体) → 拼音，加好后在投屏窗口按 `Ctrl+空格` 切换。`Ctrl+空格` 只弹出「Change keyboard」且只有 Gboard / Google voice typing，说明手机上没装第二种语言。物理键盘布局页：窗口内 `MOD+k`，或 `adb shell am start -a android.settings.HARD_KEYBOARD_SETTINGS`。

`uhid` 不行时换 `--keyboard=aoa`（只能走 USB，兼容性更好）。

## 传文件

| 方向 | 做法 |
|---|---|
| 电脑 → 手机 | `adb push 文件 /sdcard/Download/`，或拖进投屏窗口（落到 `/sdcard/Download`） |
| 装 APK | `adb install -r x.apk`，或把 APK 拖进投屏窗口 |
| 手机 → 电脑 | `adb pull /sdcard/Download/x.jpg ~/Desktop/`（先 `adb shell ls` 找路径） |
| 文本 | 剪贴板双向同步：`MOD+c` 取手机剪贴板，`MOD+v` 粘到手机 |

常用路径：相机 `/sdcard/DCIM/Camera`，截图 `/sdcard/Pictures/Screenshots`。`/data/...` 要 root。push 进去的媒体相册里看不到时触发扫描：`adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Download/x.jpg`。

把文本 / 链接直接交给某个 App：

```bash
adb shell am start -a android.intent.action.SEND -t text/plain \
  -n 包名/.目标Activity --es android.intent.extra.TEXT "'要传的文本'"
```

## 常用参数与快捷键

| 参数 | 作用 |
|---|---|
| `-m 1024` | 限制长边分辨率，老机型编码器扛不住时用 |
| `-S` | 投屏时关掉手机屏幕 |
| `--no-audio` / `--record out.mp4` | 不转发声音 / 录屏 |

`MOD` 默认是左 Option 或左 Cmd。`MOD+f` 全屏，`MOD+q` 退出。

## 故障排查

| 现象 | 处置 |
|---|---|
| `adb devices` 为空 | 换数据线（充电线常无数据），确认 USB 调试已开，`adb kill-server && adb devices` |
| `unauthorized` | 拔插一次，手机弹框点允许；弹框不出就在开发者选项「撤销 USB 调试授权」后重插 |
| `offline` | `adb kill-server && adb start-server`，再拔插 |
| 有画面但点不动 | 小米系没开「USB 调试（安全设置）」 |
| 黑屏 / 反复编码报错退出 | 加 `-m 1024`；仍不行逐项试 `--video-codec=h265`、`--no-audio` |

## 不投屏时用 adb 点界面

```bash
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/android-uidump.py"        # 列出可点 / 带文字的节点和可直接用的 tap 坐标
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/android-uidump.py" DNS    # 只看文本或 resource-id 含 DNS 的
```

**坐标只从 uiautomator 取，不从截图目测。** `wm size`、`screencap` 的 PNG、uiautomator 的 bounds、`input tap` 是同一套坐标，但截图进到上下文时被缩放过（实测 1080 宽显示成约 844 宽）。按图目测点下去会点错，比如点进对话框的输入框而不是 OK，设置静默没保存。非要从图上量，先乘 `PNG 实际宽 ÷ 看到的宽`。

设置页的 preference **整行可点**，横坐标偏很多也能点开，坐标错了不会暴露，直到遇上对话框里的小按钮。所以每改一项都重新 dump，看那行的 summary 文字变了没有，别只看命令有没有报错。

dump 会偶发失败，脚本里重试 4 次，且每轮先删手机上的旧文件（不删的话失败时 pull 到的是上一次的 XML）。`could not get idle state` 是界面在动（输入框光标闪也算），等一下或先点别处；`null root node returned by UiTestAutomationBridge` 纯偶发，重试即可。

| 动作 | 命令 | 备注 |
|---|---|---|
| 点 | `adb shell input tap X Y` | |
| 滑约一屏 | `adb shell input swipe 540 1700 540 800 800` | 末尾毫秒数必须给，否则变成甩动，一下飞过好几屏 |
| 打字 | `adb shell input text hello` | 只能 ASCII，空格写 `%s`；中文走剪贴板 |
| 清空输入框 | 50 次 `keyevent 112` + 50 次 `keyevent 67` | 只按退格会出现新文本拼在旧文本前面 |
| 返回 / 回车 | `keyevent 4` / `keyevent 66` | |
| 截图 | `adb exec-out screencap -p > /tmp/x/s.png` | |

- 没 export 的 Activity 用 `am start` 直达会**静默什么都不发生**，别当成坐标问题，从界面点进去。
- 设置页重新打开会停在上次的滚动位置，滚动找目标要每轮 dump 判断可见，不要固定滑几次。
- 列表不刷新：`adb shell am force-stop 包名` 后 `adb shell monkey -p 包名 -c android.intent.category.LAUNCHER 1` 重开。
- 调试时可关动画让界面更快静止：`adb shell settings put global window_animation_scale 0`（还有 `transition_animation_scale`、`animator_duration_scale`），**走之前改回 1**。

## 查手机状态

```bash
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/android-info.py"
```

打印机型 / 安卓版本、Wi-Fi、VPN 应用、**出口 IP**、SIM 运营商与漫游、号码记录、时区。

- 很多手机没有 `curl` / `wget`，只有 `toybox`。出口 IP 必须从手机内部查，手搓 HTTP：`adb shell 'printf "GET /json HTTP/1.0\r\nHost: ipinfo.io\r\n\r\n" | toybox nc -w 8 ipinfo.io 80'`。
- **别用 `ping` 判断通不通**：`toybox` 里常没有 `ping`，而 VPN 的 tun 通常不转发 ICMP，开着 VPN 时一律 100% 丢包。测可达性用 TCP：`adb shell 'toybox nc -w 8 google.com 443 </dev/null; echo rc=$?'`，rc=0 就是通。没有 `nslookup` 时同样手搓一次 HTTP 验 DNS。
- VPN 管不到基带：`gsm.operator.numeric` / `gsm.operator.isroaming` 来自 SIM 和基站注册，App 能直接读到运营商和漫游状态。要彻底不暴露只能关移动网络或拔卡。
- SIM 里常不写号码，`siminfo` 的 `number` 往往只有国家码。要知道号码就用这台手机打给别人看来电显示。
