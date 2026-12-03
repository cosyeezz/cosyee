# 安卓：Google 账号登不上与侧载升级系统应用

## 为什么老机型会登不上

实测真因（Android 9）：**系统 WebView 还是 ROM 自带的旧版 Chrome**（那台是 Chrome 74）。Google 登录页跑在 WebView 里（`com.google.android.gms/.auth.uiflows.minutemaid.MinuteMaidActivity`），太旧会被登录安全策略挡掉。

死循环：Android 7/8/9 的 WebView 由 Chrome 提供，Chrome 只能从 Play 商店更新，Play 商店又要先登录。GMS 自更新不需要账号，于是 GMS 很新、Chrome 停在出厂版本。只能侧载打破。

逐项排除，别凭感觉猜：

| 查什么 | 命令 |
|---|---|
| 已有账号冲突 | `adb shell dumpsys account \| grep -i 'Accounts:'` |
| 到 Google 的连通性 | 对 `accounts.google.com`、`android.clients.google.com`、`play.googleapis.com` 各跑 `toybox nc -w 8 <host> 443` |
| 登录页能否渲染 | `adb shell am start -a android.settings.ADD_ACCOUNT_SETTINGS --esa account_types com.google` 后 dump / 截图 |
| 设备注册 | `adb logcat -c; adb shell am broadcast -a android.server.checkin.CHECKIN; sleep 12; adb logcat -d \| grep -i checkin`，要看到 `Checkin Succeeded` |
| 时钟偏差 | 手机 `date -u` 和电脑 `date -u` 比 |
| WebView 版本 | `adb shell dumpsys webviewupdate \| grep -i 'Current WebView'` |
| Play Protect 认证 | 读 gservices 要 `READ_GSERVICES`，没 root 既不能确认也不能排除 |

判断 WebView 是否从没更新过：`dumpsys package com.android.chrome` 里 `codePath=/system/app/Chrome`（还在系统分区）、`lastUpdateTime=2008-12-31`（假时间戳）。

## 侧载升级 WebView / Chrome

版本上限：**Chrome 138 是支持 Android 9 的最后一版**，139+ 要 Android 10。

下载源用 [JonaNorman/WebViewPackage](https://github.com/JonaNorman/WebViewPackage) 的 release 直链（APKMirror 常连不上）。仓库里的 `webview_packages.json` 有 `vendor`/`version`/`min_api`/`arch`/`url` 字段，可脚本筛 `min_api <= <手机 API>`。实测 API 28 能筛出的最高版：Chrome `136.0.7103.125`、Google WebView `133.0.6943.138`、Android WebView `134.0.6998.39`。

```bash
mkdir -p /tmp/mobile-apk && curl -fL --retry 3 --retry-all-errors -C - -o /tmp/mobile-apk/chrome136.apk \
  'https://github.com/JonaNorman/WebViewPackage/releases/download/chrome/136.0.7103.125_min26_arm32%2B64.apk'
python3 -I -c "import zipfile,sys;print(len(zipfile.ZipFile(sys.argv[1]).namelist()),'entries')" /tmp/mobile-apk/chrome136.apk
```

**下载必须带 `-f` 并验 zip 完整性。** `curl -sL` 曾静默截断成 129 M（真实 283 M），`file` 照样认它是 zip，直到 unzip 报 `End-of-central-directory signature not found` 才暴露。

### 验签

```bash
python3 -I "{{TOOLKIT_DIR}}/mobile/scripts/apksig.py" /tmp/mobile-apk/chrome136.apk
adb pull /system/app/Chrome/Chrome.apk /tmp/mobile-apk-device/
python3 -I "{{TOOLKIT_DIR}}/mobile/scripts/apksig.py" /tmp/mobile-apk-device/Chrome.apk
```

两边 v2/v3 证书应都是 Google 发布证书 `F0:FD:6C:5B:41:0F:25:CB:25:C3:B5:33:46:C8:97:2F:AE:30:F8:EE:74:11:DF:91:04:80:AD:6B:2D:60:DB:83`（`O=Google Inc., OU=Android, CN=Android`）。Mac 上没有 `apksigner`，新版 APK 又常不带 v1 签名，所以用 `apksig.py` 解 APK Signing Block。验签只是提前知道结果：签名不符时安装会直接 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`。

- **不同应用用不同签名密钥**：YouTube 是 `O=Google, Inc, CN=Unknown` 那把（`3D:7A:12:23:01:9A:A3:9D:9E:A0:E3:43:6A:B7:C0:89:6B:FB:4F:B6:79:F4:DE:5F:E7:C2:3F:32:6C:8F:99:4A`），别拿一个去对另一个。
- v1 签名块存的是**整条证书链**，把多张证书 DER 拼起来算哈希会得出谁都不是的假指纹，必须逐张算（`apksig.py` 已按 PEM 逐张处理）。确认有没有密钥轮换：v3 的 proof-of-rotation 属性 id 是 `0x3ba06f8c`。

### 装、确认、回退

```bash
adb install -r -d /tmp/mobile-apk/chrome136.apk     # -d 允许覆盖，装到 /data 盖住 /system 那份
adb shell dumpsys webviewupdate | grep -iE 'Current WebView|Relro'   # 版本变了，relro 2/2 finished
adb logcat -d | grep WebViewFactory                 # 'Loading com.android.chrome version 136...' 才说明真用上了
adb shell pm uninstall -k --user 0 com.android.chrome   # 回退到 ROM 自带版本
```

## 侧载别的 Google 应用（YouTube 等）

同一套流程：查机上版本 → 找支持手机 API 的最高版本 → 下载 → 验签 → `adb install -r -d`。实测 API 28 上把出厂 YouTube 14.25.57 升到 **20.51.39**。

- 版本上限：YouTube 21.x 起要 Android 10；20.51.39 是 Android 9 这条线的末版，19.49.36 是最后支持 Android 8 的版本。
- 实测能连上的源只有 apkpure，且要**手机 UA**（桌面 UA 403），下载带 `-e <下载页 URL>` 当 referer：
  ```bash
  UA='Mozilla/5.0 (Linux; Android 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36'
  curl -sL -A "$UA" 'https://apkpure.net/youtube-app/com.google.android.youtube/download/20.51.39' -o d.html
  # 页面里有两种直链：.../b/APK/<pkg>?versionCode=...（单文件通用 APK，优先用）
  #                  .../b/XAPK/<pkg>?versionCode=...（分包，要 adb install-multiple）
  ```
- 装完 `dumpsys package <pkg>` 里 `codePath` 从 `/system/app/...` 变成 `/data/app/...`、flags 多出 `UPDATED_SYSTEM_APP`。回退同样用 `pm uninstall -k --user 0 <pkg>`。
- 评论和元数据能加载、播放被「Sign in to confirm you're not a bot」挡住：这是 YouTube 对机房 IP 的风控，不是装坏了。要么登录，要么换住宅 IP。

## 升级完还是登不上时按报错分流

| 报错 | 方向 |
|---|---|
| 此浏览器或应用可能不安全 | WebView 已排除，查 Play Protect 认证 |
| 检测到异常活动 / 要求手机号验证 | 出口 IP 是机房地址，换住宅 IP 再试 |
| 无法与 Google 服务器通信 | 回到连通性和 checkin 两项 |

下载的 APK 和 pull 下来的出厂包用完删掉，除非用户要留档。
