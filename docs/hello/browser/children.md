---
paths:
  - server/src/browser/caller.ts
  - server/src/delegate/acpPool.ts
  - server/src/delegate/codexAppServer.ts
  - server/src/browser/children.ts
  - server/src/browser/manager.ts
  - server/src/browser/skill.ts
  - web/src/ui/browser/useBrowserStream.ts
  - web/src/ui/browser/BrowserTabs.tsx
---

## 概要

- 问题：并行子代理共用主会话（`--session cosyee`）的一个活动标签页和一份 @eN ref 表，按键串页、ref 互相作废；单会话加锁也不行（`batch "tab X" "press"` 都会串）。
- 调用方标识：`caller.ts` 的 `browserCallerOf(taskId)`，taskId = 委派的 conversation_id（`BackendRunOptions.taskId`），非法字符 / 超 24 字符就哈希成 `t<14 位 hex>`；`browserCallerEnv` 生成 `COSYEE_BROWSER_CALLER`。已注入：Claude 后端（claudeBackend.ts）、Pi 后端（piBackend.ts，只注入跑委派的进程）。ACP 池（agy / codebuddy / dsh / kirocli）：每个后端进程 spawn 时生成进程级 caller（`newProcessCaller()`，`p` + 10 位 hex），注入该进程环境的 `COSYEE_BROWSER_CALLER`（acpPool.ts）；codebuddy / dsh / kirocli 每进程一个会话（maxPromptsPerProc=1），等同按任务隔离，agy（默认 4 个会话共进程）和同进程内并发的任务仍共享同一个 caller。Codex app-server：codex 的 shell 只继承 `shell_environment_policy`，进程环境变量到不了命令里（实测），所以进程级值用启动参数 `-c shell_environment_policy.set.COSYEE_BROWSER_CALLER="p…"` 传；另外 thread/start、thread/resume 的线程级 config 里按任务传入同名键（`browserCallerConfigParam`，实测线程级覆盖进程级），Codex 因此按任务精确隔离，进程级值只是没有 taskId 时的兜底。释放：jobs.ts finally 先 `releaseBrowserCaller(conversationId)`，再对池化后端用 `processFor().browserCaller` 释放进程级 caller——仅当本任务独占该进程（exclusive）才释放；ACP / Codex 进程退出或空闲回收（shutdown）时也释放。限制：Codex 的 userShell 路径已实测，模型自己发起的 shell 命令因额度耗尽未能实测，按同一策略推断；agy 同进程并发任务共享标签页。主会话不设。
- 包装脚本（skill.ts wrapperScript）：`COSYEE_BROWSER_CALLER` 非空且不是 profiles/sites/skills/close/install 时，先问主会话 `get cdp-url`（不会启动浏览器），没有就用面板一致的启动参数 `tab list` 拉起主会话再问；仍拿不到就读 profile 目录里的 `DevToolsActivePort`（Chrome 活着但 agent-browser 守护进程卡住时仍可用，首行端口、第二行 `/devtools/browser/<uuid>`）拼出地址。只接受 ws://127.0.0.1 / localhost，否则退出码 5 报错，不回退共享会话。然后 `exec $BIN --namespace cosyee --session <身份会话>-c-<调用方> --cdp <地址> --pin-tab --idle-timeout 1h "$@"`（不再传 --profile / --args / UA），并在 `<数据目录>/callers/<子会话名>` 登记。
- 守护（manager.ts BrowserSession，不依赖面板）：构造时起常驻 2s 定时器（unref）调 `refreshChildren`，没有已登记且存活的子会话时只读一次登记目录、不发命令、不启动浏览器；BrowserManager 另有定时器，登记目录非空就把各身份的 session 建出来（服务重启后 session 对象是懒创建的）。主会话是否在跑用 `mainAlive()`（started 或 daemon pid 存活），窗口登录（this.win）期间不跑。有子会话期间 `ensureWatch` 连浏览器 CDP（get cdp-url 的 ws 地址）订阅 `Target.setDiscoverTargets`，收到 page 类型 `Target.targetCreated` 后去抖 200ms（让子会话先 pin）触发刷新；轮询兜底，子会话全没了 `stopWatch` 断开。每轮更新 `lastMain`（主会话活动页不属于子代理时记下）。
- 归属（children.ts classifyOwned）：子会话 tab list 里的活动页就是它 pin 的页，即使主会话 tab list 里也有（被接管）也归它；唯一例外是 `mainKeep`（= lastMain，已确认归主会话的页）。弹窗用 CDP `Target.getTargets` 的 openerId 追到子代理页；结果粘性。子代理页从推流 tabs 消息里滤掉，另发 `cosyee_children` 消息，前端标签栏加「子代理」小标记。点子代理标签只切面板看的上游（`setViewing`：改连子会话 `stream`），不会对子会话发 `tab <id>`（会改掉它绑定的页）；输入事件转发到当前上游。看子会话时推流的 tabs/url 消息不转发，主会话标签页由 `cosyee_children.main` 带。
- 弹窗被主会话接管（target=_blank）：主会话把它变成活动页；`refreshChildren` 发现主会话活动页属于子代理就 `tab <lastMain>` 切回（没有 lastMain 就切到第一个不属于子代理的页），推流 tabs 消息里也过滤掉它；推流里活动页换成未知页时立刻触发一次刷新。只有整窗没有可切回的非子代理页（切不回去）才 `onTabConflict` 上报，能自动切回属于正常流程。
- 清理：`jobs.ts` 一轮 backend.run 的 finally 调 `releaseBrowserCaller(conversationId)` → server.ts 接的 `BrowserManager.releaseCaller` → 对该调用方在各身份的子会话：经 CDP `/json/close/<id>` 关掉它绑定的页和弹出的页，再 `close` 子会话、删登记。子会话 daemon 已不在（pid 文件）就只删登记，不发命令（对死会话发命令会把它重新拉起）。

## 踩坑

- 对附着会话 `close` 只结束会话，不关它开的标签页，必须先关标签。
- 子会话的 `tab list` 列出整个浏览器的页；主会话的 `tab list` 通常也看得到被它接管的子代理页，只有子会话自身 pin 住的页才不在主会话列表里。所以不能把子会话列表直接当「它的页」，归属要靠 `classifyOwned`（活动页 + mainKeep + openerId）。
- `--pin-tab` 会话首条命令不是 open / tab new 会自己开新空白页；任何对不存在会话的命令都会重新拉起会话，面板轮询前先查 pid 文件。
- agent-browser 0.45 实测：主会话（启动 Chrome 的 owner daemon，加不加 `--pin-tab` 都一样）会把浏览器里任何新建的 page target 变成自己的活动页——CDP `PUT /json/new`、子会话页面 `window.open`、子会话 `tab new` 都会。
- 新页若被某个子会话 pin 住，主会话后续命令全部失败：`CDP error (Runtime.evaluate): Target closed: CDP session <id> detached`，直到对主会话执行 `tab <别的页>` 才恢复；所以守护必须尽快切回，且不能靠面板开着。
- 子会话首条命令（会话刚启动建自己的标签页）两次实测都没有劫持主会话，劫持多发生在后续 tab new / 弹窗。
- 旧归属规则是「子会话活动页且主会话没有」：被接管的页出现在主会话 tab list 里，就不认是子代理的，releaseCaller 关不掉、标签页泄漏；面板没开时守护不跑、lastMain 也没值。已改为被接管也归子会话，mainKeep 例外。
