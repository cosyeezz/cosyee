# 苹果：iPhone 镜像、QuickTime、AirPlay

苹果手机没有 adb 那样的通道，scrcpy 不支持 iOS。能用的都是 macOS 自带功能，只能在 Mac 上用，Windows / Linux 上可用 devices.py 探测 USB 设备；经用户同意安装 libimobiledevice 后，可读取已信任设备的机型与系统版本。

## 三种方式

| 方式 | 能做什么 | 条件 |
|---|---|---|
| iPhone 镜像（iPhone Mirroring） | 无线投屏，Mac 上用鼠标键盘操作手机，手机通知转到 Mac，文件可在窗口和 Mac 间拖动 | Mac：macOS 15+，Apple 芯片或带 T2 的 Intel；手机：iOS 18+ |
| QuickTime Player | USB 线看画面、录屏，不能操作 | 手机点过「信任此电脑」 |
| AirPlay 投到 Mac | 无线看画面，不能操作 | Mac 打开「隔空播放接收器」，两台在同一网络 |

用 `python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/devices.py"` 检查 Mac 侧条件，`python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/ios.py" mirror|quicktime|airplay` 打开对应入口。

## iPhone 镜像的前提与限制

- iPhone 和 Mac 登录**同一 Apple 账户**，账户开了双重认证。
- 两台都打开蓝牙和 Wi-Fi，iPhone 在 Mac 附近。
- 镜像期间 **iPhone 必须锁屏**，用户一解锁手机就会自动断开。
- **欧盟地区不可用**。在欧盟只能用 AirPlay 或 QuickTime 看画面。
- 首次使用打开 App 后按提示走，并在 iPhone 上确认一次。

连不上时按顺序查：两台是否同一 Apple 账户 → 蓝牙、Wi-Fi 是否开着 → 手机是否锁屏 → 手机系统版本是否 iOS 18+ → 是否欧盟账户 → 重启两台设备。

## 命令行能做到哪一步

- `ioreg -p IOUSB -l` 能看到 USB 上接着的 iPhone（`python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/devices.py"` 已封装）。
- `brew install libimobiledevice` 后有 `idevice_id -l`、`ideviceinfo`（机型、系统版本、电量等），需要手机点过「信任此电脑」。要不要装先问用户。
- 点界面、自动化操作：需要 Xcode + WebDriverAgent（开发者签名部署到手机），本应用不提供，用户有需求时说明成本再决定。没有这套环境时，界面操作只能交给用户在镜像窗口里做。
- 装 App 只能走 App Store / TestFlight，不能像安卓那样侧载任意安装包。

参考：[Apple 官方说明](https://support.apple.com/en-us/120421)。
