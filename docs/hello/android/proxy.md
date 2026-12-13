---
paths:
  - server/src/android/service.ts
  - server/src/android/sysproxy.ts
  - web/src/ui/android/AndroidPanel.tsx
---

## 概要

模拟器统一使用内置代理。开启时 qemu 通过 -http-proxy 连接宿主回环网关，启动前试连失败则拒绝启动。关闭时不指定代理。忽略 android.json 中 avds[name].proxy，旧设置接口返回 410。切换代理后需重启已启动的模拟器。

## 本机全局代理（TUN）提示

`AndroidState.hostTun`：默认路由走 TUN 网卡且有代理软件进程在跑（进程名表复用 server/src/tailnet/paths.ts `detectProxyProcs`）时为 `{ iface, procs }`，缓存 30 秒。默认路由：Windows `route print -4 0.0.0.0` 取 Metric 最小那条的网卡 IP 再对 `os.networkInterfaces()`；macOS `route -n get default`；Linux `ip -4 route show default`。TUN 判定：名字像 `tun` / `utun` / `_tun` / `wintun`，或网卡 MAC 全 0。面板代理行据此提示「模拟器不用开代理」，开着代理时标红。新 AVD 代理默认关。

## 踩坑

- 本机开 sing-box TUN 时，模拟器 `-http-proxy http://127.0.0.1:10808` 会让 HTTPS 全部失败：Chrome 报 `ERR_CONNECTION_CLOSED` / `ERR_CONNECTION_RESET`，模拟器里用 `toybox nc` 回放真实 ClientHello 收到 0 字节；而本机直接对 10808 发 CONNECT（域名或 IP）都正常。关掉模拟器代理后经 TUN 出网一切正常。`toybox nc` 回放时要 `(cat hello.bin; sleep 4) | nc`，否则读完输入就断开，同样是 0 字节，容易误判。

- 模拟器 `-http-proxy` 指向没人监听的端口时，Wi-Fi 显示已连接、`VALIDATED`，但所有出站 TCP 都 `Connection refused`。排查先看 qemu 进程命令行里的 `-http-proxy`，再在本机 `Get-NetTCPConnection -State Listen -LocalPort <端口>`。
