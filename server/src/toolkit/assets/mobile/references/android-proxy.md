# 安卓：在手机上配 SOCKS5 代理（v2rayNG）

实测 v2rayNG 2.3.15（`com.v2ray.ang`）在 Android 9 上可用。Play 商店装不了就去 [GitHub releases](https://github.com/2dust/v2rayNG/releases) 下 `v2rayNG_<ver>_<abi>.apk`（`adb shell getprop ro.product.cpu.abi` 看架构），`adb install -r`。

## 批量导入配置，别在手机上手填

分享链接格式 `socks://<base64(user:pass)>@HOST:PORT#备注`，多条用换行拼起来再整体 base64，一次导入：

```bash
U1=$(printf '%s' 'user1:pass1' | base64); U2=$(printf '%s' 'user2:pass2' | base64)
BLOB=$(printf '%s\n%s' "socks://$U1@1.2.3.4:1337#NODE-A" "socks://$U2@5.6.7.8:1337#NODE-B" | base64)
adb shell am start -a android.intent.action.SEND -t text/plain \
  -n com.v2ray.ang/.ui.UrlSchemeActivity --es android.intent.extra.TEXT "'$BLOB'"
adb shell am force-stop com.v2ray.ang
adb shell monkey -p com.v2ray.ang -c android.intent.category.LAUNCHER 1
```

- 导入是**整体替换**（`commitProfiles(append=false)`），每次都要把全部配置一起发。
- **不重启 App 列表不刷新**，别以为导入失败了。配置存在 MMKV 里，没 root 读不出来，只能从界面确认。
- 设置页 `ui.settings.SettingsActivity` 没 export，`am start` 打不开，从抽屉 → Settings 点进去。

启停用主界面右下角的 FAB。状态 `adb shell dumpsys activity services com.v2ray.ang | grep CoreVpnService`；日志 `adb logcat -s GoLog:*`，看到 `accepted tcp:... [socks >> proxy]` 才说明流量真走了代理。

## 代理不支持 UDP 时（很常见）

先对代理发 UDP ASSOCIATE，回 rep=7 就是不支持。

- QUIC、部分音视频通话走不了代理，绕不过去，告诉用户。
- DNS 改成走 TCP：设置里打开 **Enable local DNS**，**Remote DNS** 填 `https://1.1.1.1/dns-query`（DoH 跑在 TCP 443，用 IP 字面量省掉自举解析）。
- 设置里的 **SOCKS5 UDP** 管的是本地 10808 入站，不是上游，**必须保持开**。关掉后 tun2socks 自己的 DNS 查询被拒，整个 DNS 瘫掉（`GoLog: rejected proxy/socks: UDP is not enabled`）。

## 「连上了但没网」先验手机到代理的可达性

别一头扎进客户端配置。常见真因是手机所在网络（如访客 Wi-Fi，`dumpsys connectivity` 里 `CAPTIVE_PORTAL`、`lastValidated{false}`）根本到不了代理 IP：

```bash
adb shell 'toybox nc -w 6 代理IP 端口 </dev/null; echo rc=$?'
adb shell 'toybox netstat -tn | grep 代理IP'                     # SYN_SENT = 包出不去
adb shell 'toybox nc -w 6 1.1.1.1 443 </dev/null; echo rc=$?'   # 对照组
```

关掉 VPN 再测一遍。**电脑能连不代表手机能连**，两者可能走不同上行。验代理用 `curl --max-time 8 -x socks5h://user:pass@host:port https://ifconfig.me`；Mac 没有 `timeout`，用 bash `/dev/tcp` 探测会给出假的失败。

手机到不了代理、只有 USB 线时的兜底：电脑上起 TCP 中转 + `adb reverse`，配置里地址写 `127.0.0.1`：

```bash
python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/usb-relay.py" 11337=1.2.3.4:1337 11338=5.6.7.8:1337
adb reverse tcp:11337 tcp:11337 && adb reverse tcp:11338 tcp:11338
```

拔线即失效，只适合临时验证；长期用就让手机换到能直连代理的网络。中转要前台跑，别放后台任务（会被运行时限杀掉）。

## 防泄露检查清单

| 检查 | 命令 / 位置 | 合格 |
|---|---|---|
| 真全局 | 手机内分别请求 `myip.ipip.net` 和 `ifconfig.me` | 两边 IP 一致且都是代理出口。v2rayNG 预设路由默认**绕过中国大陆**，国内站直连会露出真实 IP，要全局得改路由设置 |
| 分应用代理 | `dumpsys connectivity` 里 VPN 的 `Uids:` | 覆盖全部 uid（只排除代理 App 自己） |
| 掉线不回落直连 | `settings get secure always_on_vpn_app` / `always_on_vpn_lockdown` | 两项都设上、lockdown=1。`settings put` 写进去不生效，只能从界面开，见下节 |
| 时区 / 语言 | `getprop persist.sys.timezone` / `persist.sys.locale` | 和出口 IP 所在地一致，改法见下文 |
| IPv6 | `dumpsys connectivity \| grep '::/0'` | tun0 路由里有 `::/0 unreachable`，或 Wi-Fi 无公网 IPv6 |
| 基带 | 见 `android.md`「查手机状态」 | VPN 管不到，只能关移动网络 / 拔卡 |

## 用 adb 开 Always-on VPN + lockdown

```bash
adb shell am start -a android.settings.VPN_SETTINGS
# dump → 点 VPN 名字右边的齿轮 com.android.settings:id/settings_button
# dump → 点 "Always-on VPN" 的 Switch
# dump → 点 "Block connections without VPN" 的 Switch（上一个打开前它是 enabled="false"，顺序不能反）
# 弹框 "Require VPN connection?" → 点 TURN ON
```

坐标每次用 `python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/android-uidump.py"` 取。验证看内核规则，别只信 settings 的值：

```bash
adb shell ip rule show | grep prohibit
#  12500: from all fwmark 0x0/0x20000 iif lo uidrange 1-<代理uid-1>      prohibit
#  12500: from all fwmark 0x0/0x20000 iif lo uidrange <代理uid+1>-99999  prohibit
```

两条 `prohibit` 覆盖除代理 App 自己以外的全部 uid 才算生效。副作用要先告诉用户：lockdown 开着时**连不上需要网页认证的 Wi-Fi**，遇到就临时关掉这个开关。

## 用 adb 改时区

```bash
adb shell settings put global auto_time_zone 0        # 先关自动时区，否则会被运营商网络改回
adb shell service call alarm 3 s16 America/Chicago    # Android 9 上 3 号事务 = IAlarmManager.setTimeZone
adb shell getprop persist.sys.timezone                # 立刻生效
```

`shell` 自带 SET_TIME_ZONE 权限，不用 root。事务号随安卓版本变，其他版本先确认。代价是之后换地要手动改。
