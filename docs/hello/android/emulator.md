---
paths:
  - server/src/android/service.ts
  - server/src/android/avd.ts
  - server/src/android/devices.ts
  - server/src/android/devices.json
  - server/scripts/android-devices.ts
  - server/src/android/device.ts
  - server/src/android/routes.ts
  - shared/src/android.ts
  - web/src/ui/android/AndroidPanel.tsx
  - web/src/dev/android-panel.tsx
---

## 概要

- 只管本机模拟器；远程只投屏（见 mirror.md）。接口清单在 `shared/src/android.ts` 顶部，路由 `server/src/android/routes.ts` 由 `http.ts` 按 `/api/android` 前缀分派，除 `GET /api/android/share` 外都要求 fromLocal。
- `AndroidService`（`service.ts`）：SDK 根目录按 `ANDROID_HOME` → `ANDROID_SDK_ROOT` → 平台默认；AVD 目录按 `ANDROID_AVD_HOME` → `ANDROID_USER_HOME/avd` → `~/.android/avd`；备份目录 `~/AvdBackups`（与 `~/bin/avd-tool` 共用、格式兼容）。
- 耗时操作（启动、关机、克隆、备份、恢复）走 `background()`：`busy[name]` 记中文动作名，失败写进该设备的 `lastError`，HTTP 立即返回 `{ok:true}`，前端轮询 `GET /api/android/state`。
- `avd.ts`：新建直接写 `<name>.ini` 和 `config.ini`（机型预设 `PRESETS`，末尾补一台小屏手机），不调用 avdmanager；克隆/备份排除锁文件、`snapshots/`、`hardware-qemu.ini`，并用 `retarget()` 改写 `path` / `path.rel` / `avd.id` / `avd.name`；备份附 `.sha256`，恢复先校验再解到临时目录后改名。
- 机型预设来自真机机型表 `devices.json`（`devices.ts` 校验 + 按 `BRAND_ORDER` 展开，折叠屏内外屏各一个预设，ppi 取最近的标准密度档）。机型表由 `server/scripts/android-devices.ts` 从 GSMArena 抓取维护，季度任务 `.github/workflows/android-devices.yml` 补新机型并开 PR。
- Cosyee 自己的设置在 `~/.cosyee/android.json`：每台设备的号码、运营商、代理（`avds`），共享开关（`share`），以及 Cosyee 启动时的参数指纹（`launched`，用来判断 `startedByCosyee` 和 `pendingRestart`）。影子镜像、启动日志、APK 上传暂存在 `~/.cosyee/android/{sysimg,logs,uploads}`。
- 备份时把该设备的设置另存为 `<备份名>.cosyee.json`，恢复时带回给新名字；avd-tool 做的老备份没有这份文件，恢复后设置为空。克隆直接复制设置。
- 关机用 `adb emu kill` 等设备离线（`stopDevice`），不直接杀进程；代理通过 `-http-proxy` 在启动时生效，改了号码、运营商或代理后 `pendingRestart` 为真，面板提示重启。
- 前端 `AndroidPanel.tsx`：工具箱浮层，标题栏按钮 id `a`（`titlebar.js` 的 `extraBtns.android`）。没装套件时显示安装卡并追 `GET /api/components/android/log?from=N`。验收页 `?dev=android-panel&scene=ready|install|empty`。

## 踩坑

- **恢复备份丢号码和运营商**：这些设置不在 AVD 目录里，只打包 AVD 会丢 → 备份旁边写 `.cosyee.json`。
- **用户正在用的模拟器**：测试和关机都走 `adb emu kill`，`ensureStopped` 只在克隆/备份前关目标设备本身。
- **组件日志 `next` 会回退**：新任务会重置 LogBuffer，前端发现 `next < from` 时从 0 重读。

## 关键变更

- 新增工具箱「安卓模拟器」：本机 AVD 全生命周期管理、改 SIM、代理、短信、截图、装 APK，设置随克隆和备份走。
- 机型预设与品牌筛选改为真机机型表（`c8ca7700`），不再写死在 `avd.ts`。
- 更新脚本直连 GSMArena 常被 429 拦（本机、机房 IP 都会），`get()` 遇 429 改走 `r.jina.ai` 取原始 HTML（`x-return-format: html`），`data-spec` 正则解析不变；同品牌机型参数页来自同一列表页，限流时逐页都走镜像。
