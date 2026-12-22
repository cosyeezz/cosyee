---
paths:
  - server/src/scheduler/
  - server/src/engine/
  - server/src/delegate/
  - server/src/browser/
  - server/src/claude/
  - server/src/mail/
  - server/src/tailnet/
---

## 概要

`server/src` 里登记到单例 `scheduler` 的内部任务共 58 处调用：46 处 `register` / `upsertKeyed`，12 处 `observe`。用户定时任务走 `scheduler/tasks.ts`，不在此表，见 tasks.md。

表中「位置」相对 `server/src/`；`<n>` 是进程内实例序号。`observe` 条目不由调度器执行，快照里固定为 memory / low、非 critical（`engine.ts` `snapshot`）；未传 owner 的显示为 `observe`。cost 未传时默认 low。

### infra

| job id | 标题 | lane / cost | 排程 | owner | critical | 位置 |
|---|---|---|---|---|---|---|
| `components.check:<n>` | 自动检查和更新组件 | process / medium | nextAt：首轮 5 分钟，之后距上一轮结束 1 小时 | `components:<n>` | 否 | `components/updater.ts:270` |
| `components.warmup:<n>` | 预热代理命令行组件 | process / medium | delay 3 秒，一次（延迟大于 0 才登记） | `components:<n>` | 否 | `components/updater.ts:284` |
| `evolve.monitor:<n>` | 扫描自我优化运行信号 | memory / low | interval 30 秒，有 `enabled()` | `evolve.monitor:<n>` | 否 | `evolve/monitor.ts:330` |
| `evolve.memory-scan:<n>` | 扫描记忆收件箱和优化记录 | disk / medium | interval 1 小时（登记时先直接跑一次） | `evolve:<n>` | 否 | `evolve/service.ts:1031` |
| `evolve.upstream-check:<n>` | 检查官方技能上游更新 | network / low | interval 1 天，有 `enabled()` | `evolve:<n>` | 否 | `evolve/service.ts:1042` |
| `ledger.flush:<n>` | 用量账本批量落盘 | disk / low | interval 默认 2 秒 | `ledger:<n>` | **是** | `ledger/store.ts:221` |
| `ledger.prune:<n>` | 清理过期用量账本 | disk / low | interval 1 天 | `ledger:<n>` | 否 | `ledger/store.ts:232` |
| `perf.event-loop:<n>` | 事件循环延迟监控 | observe | 原生 interval，默认 10 秒 | `perfLog` | 否 | `perfLog.ts:83` |
| `pricing.refresh:<n>` | 刷新官方价格表 | network / low | interval 1 天 | `pricing:<n>` | 否 | `pricing.ts:209` |
| `ws.heartbeat` | WebSocket 心跳 | observe | 原生 interval 30 秒 | `observe` | 否 | `server.ts:2044` |
| `uploads.sweep:<n>` | 清理过期上传文件 | disk / low | interval 1 小时（启动时先直接跑一次） | `uploads:<n>` | 否 | `uploads.ts:160` |
| `video.startup-sweep:<n>` | 启动后清理过期视频缓存 | disk / medium | delay 30 秒，一次 | `video:<n>` | 否 | `video/service.ts:216` |
| `video.sweep:<n>` | 定期清理过期视频缓存 | disk / medium | interval 6 小时 | `video:<n>` | 否 | `video/service.ts:226` |

### delegate

| job id | 标题 | lane / cost | 排程 | owner | critical | 位置 |
|---|---|---|---|---|---|---|
| `delegate.acp.pool-sweep:<flavor>-<n>` | `<后端名>` 委派进程池回收 | memory / low | interval 默认 60 秒 | `pool:<flavor>-<n>` | 否 | `delegate/acpPool.ts:1152` |
| `delegate.acp.watchdog:<n>:<sid>` | `<后端名>` 委派运行看门狗 | observe | 原生 timeout：首包、输出、工具停滞 | `session:<sid>` | 否 | `delegate/acpPool.ts:1573` |
| `delegate.claude.run.watchdog:<runKey>:<uuid>` | Claude 委派运行看门狗 | memory / low | delay：无输出 10 分钟（有工具在跑 30 分钟），有输出即 `reschedule` | `delegate:<runKey>` | **是** | `delegate/claudeBackend.ts:1026` |
| `delegate.claude.compact.watchdog:<sessionId>:<uuid>` | Claude 委派压缩看门狗 | memory / low | delay：无输出 10 分钟，有输出即 `reschedule` | `session:<sessionId>` | **是** | `delegate/claudeBackend.ts:1356` |
| `delegate.codex.pool-sweep:codex-<n>` | Codex 委派进程池回收 | memory / low | interval 默认 60 秒 | `pool:codex-<n>` | 否 | `delegate/codexAppServer.ts:978` |
| `delegate.codex.watchdog:<n>:<threadId>` | Codex 委派运行看门狗 | observe | 原生 timeout：首包、输出、工具停滞 | `session:<threadId>` | 否 | `delegate/codexAppServer.ts:1309` |
| `delegate.engine.watchdog:<uuid>` | 引擎委派运行看门狗 | observe | 原生 timeout：首包、输出、工具停滞；待答与压缩暂停 | `session:<sid>` | 否 | `engine/host/delegateBackend.ts` |
| `delegate.job.watchdog:<toolUseId>` | 委派任务运行与收尾看门狗 | observe | 原生 timeout：时限、告警、收尾倒计时 | `delegate:<conversationId 或 toolUseId>` | 否 | `delegate/jobs.ts:2618` |
| `delegate.pi.idle-watchdog:<sessionId>:<uuid>` | Pi 委派运行看门狗 | memory / low | delay 30 秒（取它与无输出时限的较小值），`setNextAt` 续排 | `session:<sessionId>` | **是** | `delegate/piBackend.ts:617` |
| `delegate.quota-expiry:<n>` | 委派额度记录到期 | memory / low | once：最早到期时刻（至少 1 秒后），有订阅者时才登记 | `delegate:quota` | 否 | `delegate/quota.ts:192` |
| `delegate.remote.ws-reconnect:<taskId+turn>` | 远端委派进度连接重连 | network / low | delay 退避 2 / 5 / 15 / 60 秒 | `delegate:<taskId>` | 否 | `delegate/remote.ts:478` |

### session

| job id | 标题 | lane / cost | 排程 | owner | critical | 位置 |
|---|---|---|---|---|---|---|
| `session.agy.background:<uuid>` | 同步 agy 后台委派状态 | memory / low | interval 500 毫秒，有后台委派时 | `session:<sid>` | 否 | `engine/agy/index.ts:307` |
| `session.pi.background:<uuid>` | 同步 Pi 后台委派状态 | memory / low | interval 500 毫秒，有后台委派时 | `session:<sid>` | 否 | `engine/pi/index.ts:353` |
| `session.pi.progress:<uuid>` | 推送 Pi 工具进度 | observe | 工具调用期间原生 interval 500 毫秒 | `session:<sid>` | 否 | `engine/pi/bridge.ts:132` |
| `session.codex.watchdog:<uuid>` | Codex 主会话事件看门狗 | observe | 原生 timeout，按事件更新 | `session:<sid>` | 否 | `engine/codex/index.ts:347` |
| `session.claude.idle-compact:<id>` | Claude 闲置预压缩看门狗 | observe | 注入的 timeout：最后回复 + 缓存 TTL（1 小时）− 10 分钟 | `session:<id>` | 否 | `claude/idleCompact.ts:65` |
| `claude.retryPoll` | 限流/额度到期自动重试 | memory / low | interval 默认 60 秒 | `claude` | 否 | `claude/manager.ts:5869` |
| `session.claude.limbo:<uuid>` | Claude 回合收尾等待 | observe | 原生 timeout：20 秒，忙时 15 分钟 | `session:<sessionId>` | 否 | `claude/runner.ts:3129` |
| `session.claude.idle-reclaim:<sessionId>:<uuid>` | Claude 会话空闲回收 | memory / low | delay 默认 30 分钟 | `session:<sessionId>` | 否 | `claude/runner.ts:3243` |
| `session.auto-unpin:<n>` | 自动取消会话置顶 | disk / low | once：最早置顶时间 + 15 分钟 | `session:pins` | 否 | `pins.ts:212` |
| `session.translate.acp.prewarm:<accountId>:<n>` | ACP 文本运行器定期预热 | process / medium | interval 60 秒 | `account:<accountId>` | 否 | `translate/acpRunner.ts:165` |
| `session.translate.codex.prewarm:<accountId>:<n>` | Codex 文本运行器定期预热 | process / medium | interval 60 秒 | `account:<accountId>` | 否 | `translate/codexRunner.ts:34` |
| `session.translate.restart:<n>` | 翻译待命进程重启 | process / medium | delay：指数退避 | `session:translate` | 否 | `translate/engine.ts:249` |

### browser

| job id | 标题 | lane / cost | 排程 | owner | critical | 位置 |
|---|---|---|---|---|---|---|
| `browser.cast.visibility:<uuid>` | 浏览器可见标签轮询 | observe | 原生 interval 1 秒 | `observe` | 否 | `browser/cast.ts:914` |
| `browser.keepLogin.check:<id>` | 按绑定账号只读核验 | network / medium | nextAt，暂停、冷却和锁定时受限 | `browser.keepLogin` | 否 | `browser/keepLogin.ts` |
| `browser.idle:<profileId>` | 关闭空闲浏览器 | process / medium | once：最后一次 `touchIdle` + 空闲时限（默认 60 分钟） | `browser:<profileId>` | 否 | `browser/manager.ts:582` |
| `browser.upload.cleanup:<profileId>:<uploadId>` | 清理过期上传文件 | disk / low | once：最后一次写入 + 1 小时 | `browser:<profileId>` | 否 | `browser/manager.ts:1163` |
| `browser.children.poll:<profileId>` | 浏览器子进程和标签轮询 | observe | 原生 interval 2 秒 | `browser:<profileId>` | 否 | `browser/manager.ts:1630` |
| `browser.takeover.poll:<profileId>:<targetId>` | 轮询网页接管按钮 | memory / low | interval 500 毫秒 | `browser:takeover` | 否 | `browser/takeoverOverlay.ts:89` |

### mail

| job id | 标题 | lane / cost | 排程 | owner | critical | 位置 |
|---|---|---|---|---|---|---|
| `mail.digest` | 定期邮件整理 | agent / high | nextAt：按设置的每日/每周整理时刻（北京时间），关闭时为 null | `mail` | 否 | `mail/digest.ts:333` |
| `mail.digest.catchup` | 启动补做邮件整理 | agent / high | once：启动 2 分钟后，仅当最近周期缺失 | `mail` | 否 | `mail/digest.ts:382` |
| `mail.imap.idle:<accountId>` | 关闭空闲 IMAP 连接 | network / low | once：最后一次使用 + 空闲时限（至少 5 分钟） | `imap:<accountId>` | 否 | `mail/imap.ts:364` |
| `mail.sync` | 邮箱增量同步 | network / medium | nextAt：上一轮结束 + 设置的 `syncMinutes`；为 0 或无账号时 null | `mail` | 否 | `mail/sync.ts:189` |

### account

| job id | 标题 | lane / cost | 排程 | owner | critical | 位置 |
|---|---|---|---|---|---|---|
| `account.<backend>.reset-probe:<accountId>`（无 backend 时省略该段） | `<后端>` 额度重置探测 | process / medium | once：探测状态机给出的下一时刻 | `account:<accountId>` | 否 | `accounts/reset-probe.ts:241` |
| `account.checkin:<n>` | 每日自动签到 | network / low | nextAt：`nextAutoAt`（北京时间 08:00–10:00 随机开始，按账号间隔重排） | `account:checkin` | 否 | `checkin/service.ts:943` |

### collab

| job id | 标题 | lane / cost | 排程 | owner | critical | 位置 |
|---|---|---|---|---|---|---|
| `collab.mailbox.redispatch` | 重分发协作信箱收件 | disk / low | once：默认 30 秒后 | `collab.mailbox` | **是** | `collab/mailbox.ts:355` |
| `collab.mailbox.retry:<peer>` | 重试协作信箱投递 | network / low | once：该条邮件的 `next_at` | `peer:<peer>` | **是** | `collab/mailbox.ts:415` |
| `collab.peers.refresh` | 刷新协作对端 | network / medium | interval 默认 30 秒（启动时先直接刷一次） | `collab.peers` | 否 | `collab/peers.ts:85` |

### tailnet

| job id | 标题 | lane / cost | 排程 | owner | critical | 位置 |
|---|---|---|---|---|---|---|
| `tailnet.identity.refresh` | 刷新本机 Tailscale 身份 | process / low | interval 30 秒 | `tailnet.identity` | 否 | `index.ts:49` |
| `tailnet.watch` | 巡检 Tailnet 节点连接 | process / high | nextAt：首巡 60 秒，之后每分钟刷新 netcheck 并执行直连自愈 | `tailnet.watch` | 否 | `tailnet/watch.ts:223` |
| `tailnet.keepalive` | 保持 Tailnet 节点直连 | process / high | interval 25 秒（保活开启时） | `tailnet.watch` | 否 | `tailnet/watch.ts:253` |
| `tailnet.idleProbe:<n>` | 探测闲置 Tailnet 节点 | process / high | nextAt 恒为 null，登记后 `runNow`，跑完注销 | `tailnet.watch` | 否 | `tailnet/watch.ts:381` |

### vault

| job id | 标题 | lane / cost | 排程 | owner | critical | 位置 |
|---|---|---|---|---|---|---|
| `twofa.sync` | 双重验证旧仓库同步 | network / medium | interval 1 小时（未启用 vault 时） | `twofa` | 否 | `twofa/index.ts:532` |
| `vault.key.request` | 重发保险箱密钥请求 | process / low | interval 60 秒，最多 30 分钟 | `vault.peers` | 否 | `vault/peers.ts:332` |
| `vault.sync` | 保险箱远端同步 | network / medium | interval 1 小时 | `vault` | 否 | `vault/service.ts:254` |
| `vault.snapshot` | 保险箱快照与回收站维护 | disk / medium | interval 6 小时 | `vault` | 否 | `vault/service.ts:268` |
| `vault.encryptedSnapshot` | 隐私整库加密快照 | disk / medium | 每日，恢复复核期间暂停 | `vault` | 否 | `vault/snapshotService.ts` |

## 收编约定

- **新增后台定时逻辑走调度器**，不再写裸 `setInterval` 或自递归 `setTimeout`。固定 id 用 `register`，按对象创建的用 `upsertKeyed(job, key)`（实际 id 为 `<job.id>:<key>`）。新增或改动任务同步更新上表。
- **频率、开关、首轮延迟沿用原值**。首轮与周期不同时用 `nextAt` 表达（`components.check`、`tailnet.watch`）。原来启动即执行的，保留登记前的直接调用。
- **开关回查模块设置**：可用 `enabled()`（返回 false 时本次不执行，任务保留）；现有任务多数是在 `run` 里检查，或让 `nextAt` 返回 null 挂起，设置变更后调 `scheduler.wake(id)`（`mail.digest`、`account.checkin`）。
- **owner 与销毁**：销毁对象时注销它的任务。owner 是该实例独占的可用 `disposeOwner(owner)`；`session:<id>`、`account:<id>`、`browser:<profileId>` 这类由多处共用的，按返回的 id `unregister`，否则会连别人的任务和观测条目一起删掉。
- **重置截止时间**：先 `unregister` 旧 id 再 `upsertKeyed`（`browser.idle`、`mail.imap.idle`、`collab.mailbox.retry`）。同 id 直接覆盖会保留旧条目的运行态，若旧的还在跑，新触发按 overlap 被跳过。只改时间、run 不变时用 `scheduler.reschedule`（Claude 委派看门狗）。
- **critical**：拒绝 `pause()`，并忽略持久化的暂停态。它不提高车道优先级，不绕过 `enabled()`，停服时同样停止。
- **observe**：只在面板展示，原定时器照旧运行；定时器清掉时配对调 `unobserve`。用于强实时轮询与心跳、走注入定时器的逻辑、停服排空期间仍须生效的看门狗。
- **车道并发上限**（`engine.ts` `DEFAULT_LANE_LIMITS`）：process 2、network 4、disk 2、memory 不限、user 3、agent 1。满了按 FIFO 排队。
- **测试**：登记的任务要在 `scheduler.startForTest()`（等同 `start()`）之后才会排程。用假定时器时先 `vi.useFakeTimers()`，再启动模块和调度器，用 `vi.advanceTimersByTimeAsync` 推进；`afterEach` 里 `await scheduler.shutdown()` 再 `vi.useRealTimers()`。写法见 `mail/archiveBatchDigest.test.ts`、`collab/mailbox.test.ts`。`scheduler/fixtures.ts` 只提供用户任务 spec 构造函数，不负责启停。

## 踩坑

- **单次任务跑完仍留在列表**：`once` / `delay` 触发后引擎只清 `nextAt`，不删条目。按对象创建的要在 `run` 或清理路径里 `unregister`（`collab.mailbox.retry`、`tailnet.idleProbe`）。
- **测试间串任务**：`shutdown()` 只停排程，不清登记；单例上的任务会在下次 `start()` 重新排程。模块自己的 `stop` / `dispose` 要注销。
- **暂停态按 id 持久化**：`unregister` 不清它，同 id 重新登记后仍是暂停。
- **业务注入时钟与调度器时钟不同**：`once.at` 和 `nextAt` 返回值按调度器时钟解释，模块用自己的 `now` 时要换算成「调度器当前时间 + 延迟」（`mail.digest`、`delegate.quota-expiry`）。
- **看门狗停服后失效**：调度器关闭会停掉排程。ACP / Codex 首包与输出看门狗因此保留原定时器，只做 `observe`（7ec9b323）。
