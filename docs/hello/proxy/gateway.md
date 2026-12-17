---
paths:
  - server/src/proxy/gateway.ts
  - server/src/proxy/upstream.ts
  - server/src/proxy/service.ts
  - server/src/proxy/exit.ts
  - server/src/proxy/proxy.test.ts
  - server/src/proxy/proxyExtra.test.ts
  - server/src/proxy/shutdown.test.ts
---

## 概要

- 网关 proxy/gateway.ts 监听回环 HTTP，支持 absolute-form 与 CONNECT。mode=off 时直连。开启后按顺序匹配默认直连、自定义代理 proxyDomains、自定义拦截 blockDomains 和广告拦截、自定义直连 directDomains/directCidrs、国内域名和国内 IP 直连，剩余请求走上游。拦截返回 403，上游失败返回 502。合法直连登记在 directSockets()。旧配置首次读取删除原预置视频域名，写入 presetDomainsRemoved 后保留用户重新添加的域名。
- 上游 `proxy/upstream.ts`：http CONNECT 与最小 SOCKS5（含用户名密码）。system 模式读 `android/sysproxy.ts` 的 `readSystemProxy`（30 秒刷新，PAC/纯 SOCKS 视为没有）；kernel 模式上游 = 所选节点的内核本地端口（`KernelManager.upstream()`，没订阅 / 没选节点 / 内核没装或没跑时返回错误即断网）。
- 出口探测 `proxy/exit.ts`：经网关请求 ipinfo.io → ipapi.co → 1.1.1.1 trace，国家映射 Accept-Language（默认 `en-US,en`）；10 分钟刷新、上游变化时重测。健康检查：5 秒 TCP、60 秒 `generate_204`。

- ProxyService.stop 先作废当前运行轮次、冷启动等待和探测，再并行关闭网关和内核，等两方结束后传出错误。只有显式 start 调用 KernelManager.resume。上轮迟到的监听完成后关闭自己的网关，不能接管重启后的端口。
- 服务端等代理成功停止后移除 exit 钩子。失败时记录错误并调用 killSync，保留退出重试，继续清理其余服务及主 HTTP，最后向 stop 调用方返回失败。命令行入口据此以非零状态退出。

- 并发启用只共享本轮网关监听。系统代理读取按发起次序编号，最后发起的读取生效，停机或切模式使旧读取失效。
- 切换上游时取消出口与 204 请求，每个备用源发起前检查取消信号。探测 CONNECT 携带上游代号并强制走上游，迟到请求遇到 off 或换代即拒绝。HTTP 转发与 CONNECT 都在拨号前监听客户端关闭（CONNECT 另听半关闭 FIN），提前断开时取消上游握手并销毁迟到的 socket；握手结束后撤销监听，避免误伤正常隧道。

## 踩坑

- 切换上游、切 off 或移除直连项会取消在途拨号。absolute-form GET 仍在线时返回 502，不能仅凭取消信号跳过响应。只有下游已断开才省略回包，旧请求不改道、不重放。
- 切换自定义上游、系统代理或内核节点后，客户端仍可能复用旧隧道。ProxyGateway.open 统一登记 CONNECT 和 absolute-form 的代理连接。revokeUpstream 取消拨号与握手，销毁已连接的上游 socket，中断已开始的 HTTP 响应。合法直连由 revokeDisallowedDirect 单独判断。切 off 后监听端口仍可直连。
- describeUpstream 隐去认证信息，相同显示地址也可能换了身份。ProxyService 比较完整上游，切换时 resetUpstreamState 清空出口和健康。TCP、204、出口探测和内核检查清理都核对 upstreamGeneration，防止迟到结果覆盖新状态或清除新任务。同代 refreshExit 共享进行中的 Promise。
