---
paths:
  - server/src/proxy/kernel/
---

## 概要

- 内核进程、端口就绪、启动超时、停止重试。KernelProcess.state().running 和 pid() 表示进程存活，供组件更新、泄露监控识别。ready 还要求当前进程全部入站端口探测通过。KernelManager 只在就绪时复用端口、发布上游、展示 localPort 和测速。
- 同配置并发启动共享结果，配置变更串行处理。外部 stop 取消此前的启动和退避重启，立即撤下上游。KernelManager.stop 也使等待安装或分配端口的旧 apply 失效。
- KernelManager.apply 先启动所选节点所属内核并立即发布其上游，未选内核在后台异步启动（stopEpoch/applyGen 变化则丢弃迟到结果），不阻塞所选内核入口。端口在 start 前登记以便退避重启后仍能发布，但发布前校验 KernelProcess.readyPorts() 属于当前就绪的那次 launch，旧探测完成不会发布新一轮尚未就绪的端口。探测中的同配置 apply 复用端口与进行中的启动，不重复 spawn。
- 启动探测限时 10 秒，超时按子进程 PID 清理。停止最多等 3 秒，收到 close 或确认进程已退出后才释放引用。仍存活时保留 PID 并报停止超时，可再次 stop 或由 start 重试清理。

## 踩坑

- killTree 只发出终止请求。若停止超时就丢弃引用，旧进程可能仍占用端口。显式停止和超时清理都属于有意关闭，延迟 close 不触发崩溃重启。旧进程的输出、错误和 close 按子进程对象隔离。
- 回归见 process.test.ts 和 manager.test.ts，使用模拟子进程和虚拟时钟，不启动真实内核。
