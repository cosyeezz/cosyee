---
paths:
  - web/src/app/useSessionStream.ts
  - web/src/app/useSessionAccount.tsx
  - web/src/ui/header/HandoffDialog.tsx
  - web/src/ui/flow/HandoffNotice.tsx
  - web/src/core/api.ts
  - web/src/app/MainApp.tsx
  - web/src/ui/flow/FlowSkeleton.tsx
  - server/src/server.ts
  - server/src/http.ts
  - server/src/session/transcripts.ts
  - server/src/engine/shared/history.ts
  - web/src/ui/flow/Markdown.tsx
  - web/src/ui/flow/mermaidDiagram.ts
---

## 概要

- 打开会话：`useSessionStream` 先 `socket.on` 挂监听（未载入时 event/replay/status 排队），再 `socket.send` subscribe，同时 `loadHistory` 调 `api.history` 拉首页；finally 以普通优先级提交 `loading=false`，pending 超过 200 条时分片（100 条一片、setTimeout 让出）应用。
- 缓存命中即显示：`historyCache` 命中时首次提交就用缓存 conv、`loading=false`，再带 `since` 后台校验；unchanged 不动，changed 按 `keepOlderTurns` 静默替换并重放校验期间的 `validationBuf` 与 `applyJobs`；校验中发现会话在跑则补一次不带 since 的拉取（不出骨架）。已知在跑时请求不带 since，避免串行两次。
- 服务端历史增量解析：`session/transcripts.ts` `getParsedHistory` 缓存 offset / lineNo / 头 4KB 指纹 / `HistoryFilter` 实例，文件只追加时从 offset 续读（256KB 块按换行切，半行留到下次），截断或头部变化整份重读；按估算字节 300MB LRU；同文件串行，inflight 结果须覆盖调用方 stat（`coversStats`），否则续解析——防止旧内容贴新 version。`parsedHistory()` 供 activity 复用。
- 服务端摘要扫描：`session/transcripts.ts` `scanFile` 按 `mtimeMs + size` 持久化缓存到 `session-scans.json`（写 `SCAN_CACHE_VERSION = 3`，兼容读 `v2` 并仅跳过 `v2` 中 `size > WINDOW * 2` 且 `hasMessages=false` 的可疑条目）。普通大文件（`> 128KiB`）先走头尾各 64KiB 窗口快路径并丢弃跨界截断行；仅在 `!scan.hasMessages` 时通过 `scanFallback` 以 256KiB 分块 + `LineSplitter` 补扫完整记录并沿用 `scanLines` 判定，识别到消息及用户标题或超出 512KiB 附加预算即提前停止，再与 `tail` 合并并保留原有 `scanRangeForTalk` 回退（未读到 EOF 时）。
- 会话列表热查：每次重读两根目录、过滤可见性、查标题库和动态字段；同一监听下已核验且没收到变更的文件直接复用。超过 1 秒后先返回列表，再合并同目录的过期核验，目录串行、文件并发最多 4，不轮询。漏事件时这次可能看到旧值，后台核验完成后下次可见；已送达的事件当次前台核验，无文件名时核验整目录。UNC 路径和监听失败仍逐文件查。列表与定位共享最多 64 个目录监听，淘汰、报错或退出时 `flushScanCache` 释放监听并中止后台核验，定时落盘不释放。后台写回前复核监听代次与缓存条目身份，避免覆盖前台新结果。Windows 首次读取也可能触发通知，核验时用内存里的 `ino`、`ctimeMs` 辅助识别同大小、同修改时间的覆盖，不写入扫描缓存。
- Markdown：`renderMarkdownCached` 模块级 LRU（500 条 / 2M 字符），键含 hasBaseFile、hlVer 和文本，重挂载直接命中。
- Mermaid 代码块由调用方防抖、处理过期结果和失败时的源码回退。`mermaidDiagram.ts` 的 `renderDiagram(text, dark)` 按需加载 Mermaid，串行初始化主题并渲染，避免并发串色。strict 模式下禁用 HTML 标签布局，中文嵌套分组和 `<br/>` 换行使用 SVG 文本。渲染前拒绝配置覆盖、交互和外部资源，结束时清理测量容器。用 viewBox 宽高替换百分比尺寸，透明 SVG data URL 供预览和大图共用。
- 骨架：`MainApp` 以 `view.loading` 驱动 `useFlowSkeleton`，phase 只由 loading 推导；`FlowSkeleton.tsx`。
- 预取：`selectSession` 点击即 `api.prefetchHistory(id, cwd, since?)`，有缓存时带缓存 version；按 cwd+id 多槽（最多 8，15s TTL 到期 abort），since/turns/limit 一致才单次消费，点当前会话不预取（`api.ts`）。
- WS：`Socket.connect` 只在 onclose 后指数退避重连，`onReconnect` 触发 `loadHistory(quiet)` 后台补拉。重连时清除上次连接的 `waiting`，将委派快照标为未同步。旧委派列表仅供显示，不用旧数据判断能否交接。服务端 `HEARTBEAT_MS=30_000` 每 30s ping，上轮无 pong 即 terminate（`server.ts`）。
- 客户端 `req` 是 fetch，支持可选 signal，只有预取有超时；没有应用层心跳。

### 交给新会话

- `useSessionAccount` 只读与原会话 ID 一致的实时状态。以交接进度的 `remaining` 为准，发起前看本次连接的 `delegates` 全量快照，尚未收到时仅用本次连接中大于零的 `waiting.delegates`。状态仅用于提示，主轮执行中、排队、后台工作、压缩、切号、待确认或已有交接均可提交。
- 侧栏其他会话的状态点不能区分主轮和委派，只显示通用提示。提交返回 `wrapping` 时引导去原会话查看进度或取消，即使返回值是 0 也表示仍在等待。账号、模型和流程见[交接设置](../accounts/handoff.md)。
- `useSessionStream` 按 `sessionId` 接收 `handoff` 快照。订阅和重连补发，`info: null` 清空，历史重放不覆盖进度。`HandoffNotice` 在原会话显示剩余子代理数，`wrapping` 且 `remaining=0` 时显示「等待主会话到达安全点」。等待没有倒计时，期间可以取消，取消失败可重试。整理时不可取消，失败显示原因，成功后可打开新会话。
- 预览可用 `?dev=shell&handoff=delegates`、`idle-delegates`、`other`、`background`、`compressing`。提示条用 `?dev=flow&handoff=all&stop=none&prompt=none&queue=0`，其中 `handoff=main` 单独查看只等主轮。两页都可追加 `&handoffFail=1`，分别模拟首次提交或取消失败，第二次操作成功。

## 踩坑

- 手机锁屏 / 切后台回来打开会话，骨架屏久不消失 → 初判是 history 请求悬挂（req 无超时）且 WS 无应用层心跳，但未在手机复现；实测 `/history` 6.7ms，怀疑手机走中继加首屏排版开销 → 落地修复为点击即预取历史首页，数据常早于骨架出现（3c53401）。请求超时与应用层心跳至今未加。
- 断线重连白屏 / 少一轮：自动续轮 replay 不带 cosyee_user，被 `applyReplay` 丢掉最后一轮（`reducer.ts`）→ 重连后台补拉历史、空历史报错、只重开最后一轮（1d86cc0）。

- Skill 面板发起阶段（如结构检查「重新检查」）后右栏显示「加载会话失败：会话不存在」→ 右栏按已有会话打开（`fresh: false`）先拉历史，CLI 进程已起但会话 jsonl 还没写出来，`historyVersioned` 抛 404 → `GET /api/sessions/:id/history` 遇 404 且 `manager.hasLiveRunner(id)` 时返回 `{ entries: [] }`，内容随 WS 实时事件到达。
- 超长单行消息会话（如两条 164KB `user` 夹 `custom-title`）在列表消失且删除报 404 → 头尾 64KiB 窗口将跨界行截断丢弃，误判 `hasMessages=false` 并写入旧扫描缓存，`POST /api/sessions/:id/delete` 取不到摘要但文件存在又不满足幽灵会话条件 → `scanFile` 在 `!scan.hasMessages` 时走 `scanFallback` 分块补扫，写 `v3` 缓存同时兼容读 `v2` 并跳过 `v2` 中 `size > WINDOW * 2` 且 `hasMessages=false` 的条目，保持原有删除规则不变。

## 关键变更

- 3c53401：预取放在 `selectSession`，不等渲染提交与订阅 effect，模拟手机点击到内容 1670ms → 909ms。
- a676f4e：历史首页只取一页，是 `loadHistory` 分页的基础。
- 4c5b545e：切换提速。调研结论：瓶颈不在网络 / WS（每次切换 WS 仅约 7 条），而在缓存命中仍等往返、服务端每次 miss 整份重读 jsonl（60MB≈0.3–0.4s 同步 JSON.parse）、多接口重复全量扫描。60MB 会话追加后 history 249→14ms、activity 274→5ms。骨架时长（280ms 延迟淡入、360ms 淡出）刻意未改。

- Markdown 共用解析由 ui/flow/Markdown.tsx 提供。用户与助手消息、文件预览和备忘录共用 GFM、中文标点及代理地址识别，只有会话消息解析会话引用。代理地址以完整文本展示并提供复制，代码和已有链接不再嵌套识别。
