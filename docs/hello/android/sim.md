---
paths:
  - server/src/android/sim.ts
---

## 概要

- 模拟器每次开机都从系统镜像目录的 `data/misc/modem_simulator` 重新生成 SIM 配置，改 AVD 目录无效；`google_apis_playstore` 镜像拿不到 root，`-phone-number` / `emu phonenumber` 也不生效。
- `buildShadowSysdir()` 给每台设备在 `~/.cosyee/android/sysimg/<name>` 建影子目录：除 `data/` 外全是指向原镜像的链接，`data/` 是改过的副本。`patchIccProfile` 写 MSISDN（BCD 两两倒序、奇数位补 F），`patchNumericOperator` 写 MCC/MNC 和运营商名。启动时加 `-sysdir <影子目录>`，原镜像和其它设备不受影响。
- 号码 `normalizePhone`：允许 `+`、空格、短横线、括号，结果为 4–15 位数字（含国家区号）。运营商表 `CARRIERS`（墨西哥、美国、中国大陆/港台、日韩新、英德法、巴西）。

## 踩坑

- **Windows 链接**：没开开发者模式时建不了软链，Windows 上逐个文件建硬链，失败再复制（`linkFile` / `linkTree`）。
- **只对 Cosyee 启动的设备生效**：从 Android Studio 或命令行直接启动不带 `-sysdir`，SIM 是镜像默认值。

## 关键变更

- 实测 Android 37：设成 8613800138000 / 46000 后，「关于手机」显示 +86 138 0013 8000、SIM 中国移动，`gsm.sim.operator.numeric` 为 46000。
