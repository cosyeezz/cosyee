---
paths:
  - server/src/proxy/match.ts
  - server/src/proxy/settings.ts
  - server/src/proxy/dispatcher.ts
  - server/src/proxy/gateway.ts
---

## 概要

- parseCidr 允许单个 IPv4、IPv6 地址和带一个斜线的十进制前缀，范围分别为 0 到 32、0 到 128。单地址只匹配自身。显式 /0 匹配对应地址族全网。
- mergeSettings 拒绝含非法项的 directCidrs 更新。normalizeSettings 加载历史配置时只丢弃非法项。网关和 CosyeeDispatcher.pick 都通过 createDirectMatcher 解析网段。用户域名保留在网关分流，默认域名可绕过网关。

- IPv4 映射 IPv6 地址先匹配显式单地址或 /128，再按原 IPv4 网段判断。普通 IPv6 网段不会因此放行映射地址，映射单地址也不放行普通 IPv4 写法。

## 踩坑

- 上游握手期间新增拦截时，新请求可能已返回 403，旧 CONNECT 却仍能传输。ProxyGateway.open 在握手成功后、登记和转发前按最新规则复核，命中拦截则销毁上游连接并返回 403。沿用原分流优先级和上游专用语义，不改道，不追溯已建立的代理隧道。
- 空字符串经 Number 转换会得到 0，直接解构 split 的前两项还会漏掉多余斜线。先检查分隔符和前缀数字，再转换并校验范围，防止无效配置意外允许全网直连。
