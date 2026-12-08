# 模拟器代理

每台 AVD 可开 `-http-proxy`（设置存 `<cosyeeHome>/android.json` 的 `avds[name].proxy`）。

- 默认地址 `defaultProxyUrl`（server/src/android/service.ts）：环境变量 `HTTPS_PROXY` / `HTTP_PROXY` → 系统代理 → 没有则为空。不再写死 `127.0.0.1:7890`。
- 系统代理读取在 server/src/android/sysproxy.ts：Windows `reg query HKCU\...\Internet Settings`（`ProxyEnable` + `ProxyServer`，支持 `http=h:p;https=h:p` 分协议写法，只取 http/https）；macOS `scutil --proxy`；Linux GNOME `gsettings`。PAC（`AutoConfigURL`）和只有 SOCKS 的不解析。结果在服务里缓存 30 秒。
- 面板里清空地址保存 = 取当前默认地址写入；开代理但默认地址为空会报错要求填写。
- 启动前 `proxyReachable` 试连代理 TCP 端口，连不上直接拒绝启动并提示当前系统代理。

## 踩坑

- 模拟器 `-http-proxy` 指向没人监听的端口时，Wi-Fi 显示已连接、`VALIDATED`，但所有出站 TCP 都 `Connection refused`。排查先看 qemu 进程命令行里的 `-http-proxy`，再在本机 `Get-NetTCPConnection -State Listen -LocalPort <端口>`。
- 本机开了 sing-box / Clash 的 TUN 时，模拟器不走代理也能出网，关掉代理是最省事的修法。
