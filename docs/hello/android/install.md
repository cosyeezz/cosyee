---
paths:
  - server/src/android/install.ts
  - server/src/android/repo.ts
  - server/src/android/download.ts
  - server/src/android/sdk.ts
  - server/src/components/android.ts
---

## 概要

- 组件 `android`（组件面板 group runtime）由 `createAndroidAdapter` 接到 `AndroidInstaller`：套件 = platform-tools、emulator、platform、`google_apis_playstore` 系统镜像，装到标准 SDK 目录，与 Android Studio 共用。
- 清单来自腾讯镜像 `repository2-3.xml` 和 `sys-img/google_apis_playstore/sys-img2-3.xml`，用正则解析（没有引 XML 库）。`pickSuite` 只选 stable 通道、最新正式 API、4K 页镜像（跳过 `_ps16k` 和预览代号），emulator 不低于镜像要求的最低版本。
- 下载 `downloadFile`：只放行镜像域名，流式算 SHA1 并与清单比对，残片先删再从 0 下；解压后写回 `package.xml`，`readPackageRevision` 能读回版本。
- 只升不降：本地版本高于镜像最新时不更新（例如镜像 emulator 37.3.10、本机 37.4.2）。有模拟器或投屏在运行时 `busy > 0`，调度器不自动更新，手动安装也会拒绝。
- 部件：`scrcpy`（GitHub release，按平台选包）、`studio`（Google 官方，可选）。PATH 里已有的 scrcpy、`/Applications` 下的 Studio 只显示、不管理；`~/Applications` 下的 Studio 归 Cosyee 管。路由 `POST /api/components/android/parts/:part/install`。

## 踩坑

- **镜像比官方旧**：腾讯镜像的 stable 可能落后于本机已装版本，所以必须比较版本、不降级。
- **SDK 目录手工补的包**：版本只从包目录的 `package.xml` 读（`readPackageRevision`），手工解压的包缺这个文件时版本为空。

## 关键变更

- 未实测：Windows 安装路径、Android Studio 部件的真实下载安装。
