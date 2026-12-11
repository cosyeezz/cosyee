---
paths:
  - server/src/browser/caller.ts
  - server/src/delegate/acpPool.ts
  - server/src/delegate/codexAppServer.ts
  - server/src/browser/children.ts
  - server/src/browser/relay.ts
  - server/src/browser/chrome.ts
  - server/src/browser/cast.ts
  - server/src/browser/manager.ts
  - server/src/browser/skill.ts
  - web/src/ui/browser/useBrowserStream.ts
  - web/src/ui/browser/BrowserTabs.tsx
---

## 概要

- 问题：并行子代理共用主会话（`--session cosyee`）的一个活动标签页和一份 @eN ref 表，按键串页、ref 互相作废；单会话加锁也不行（`batch "tab X" "press"` 都会串）。
- 调用方标识：`caller.ts` 的 `browserCallerOf(taskId)`，taskId = 委派的 conversation_id（`BackendRunOptions.taskId`），非法字符 / 超 24 字符就哈希成 `t<14 位 hex>`；`browserCallerEnv` 生成 `COSYEE_BROWSER_CALLER`。已注入：Claude 后端（`claudeBackend.ts`）、Pi 后端（`piBackend.ts`，只注入跑委派的进程）。ACP 池（agy / codebuddy / dsh / kirocli）：每个后端进程 spawn 时生成进程级 caller（`newProcessCaller()`，`p` + 10 位 hex），注入该进程环境的 `COSYEE_BROWSER_CALLER`（`acpPool.ts`）；codebuddy / dsh / kirocli 每进程一个会话（maxPromptsPerProc=1），等同按任务隔离，agy（默认 4 个会话共进程）和同进程内并发的任务仍共享同一个 caller。Codex app-server：codex 的 shell 只继承 `shell_environment_policy`，进程环境变量到不了命令里（实测），所以进程级值用启动参数 `-c shell_environment_policy.set.COSYEE_BROWSER_CALLER="p…"` 传；另外 thread/start、thread/resume 的线程级 config 里按任务传入同名键（`browserCallerConfigParam`，实测线程级覆盖进程级），Codex 因此按任务精确隔离，进程级值只是没有 taskId 时的兜底。释放：`jobs.ts` finally 先 `releaseBrowserCaller(conversationId)`，再对池化后端用 `processFor().browserCaller` 释放进程级 caller——仅当本任务独占该进程（exclusive）才释放；ACP / Codex 进程退出或空闲回收（shutdown）时也释放。限制：Codex 的 userShell 路径已实测，模型自己发起的 shell 命令因额度耗尽未能实测，按同一策略推断；agy 同进程并发任务共享标签页。主会话不设。
- 包装脚本与拿中转地址（`skill.ts` `wrapperScript`）：不再问主会话 `get cdp-url` 也不读 `DevToolsActivePort`。除 `profiles` / `sites` / `skills` / `install` 外，先清洗 `COSYEE_BROWSER_CALLER`（仅保留 `[A-Za-z0-9_-]`、截断 24 字符），统一向服务端请求 `GET /api/browser/agent/cdp?profile=<id>&caller=<caller>`（`x-cosyee-agent-token` 鉴权，401/403 重读 `agent-api.json` 重试一次）。只接受 `ws://127.0.0.1:*` / `ws://localhost:*` 地址，其他非 200 或连接失败以退出码 5 报错。`CALLER` 非空时 `exec $BIN --namespace cosyee --session "$SESSION-c-$CALLER" --cdp "$CDP" --pin-tab --idle-timeout 1h --input-mode human "$@"` 并在 `<数据目录>/callers/<子会话名>`（`umask 077`）登记；主会话（无 `CALLER`）走同一中转接口但不带 `--pin-tab`。
- 用户操作期间的表现：服务端 `agentCdpUrl(caller)` 先 `waitForAiControl(30_000)`，30 秒内用户未交还控制权则返回 HTTP 409 与提示正文，包装脚本把正文输出到 stderr 并以**退出码 7**退出。对已建立的中转连接，`userControl=true` 期间中转直接拦截所有 `Input.*`（放行 `mouseReleased` / `keyUp` 防按键卡住），返回 CDP 错误 `The user is operating the browser`。
- 独立隐藏窗口与目标隔离（`relay.ts`、`manager.ts`、`chrome.ts`）：中转路径为 `/api/browser/cdp/<token>/<profileId>/<callerId>`。子代理（`callerId !== 'main'`）调用 `Target.createTarget` 时，中转强制改写为 `{ newWindow: true, background: true }`，拿到 `targetId` 后回调 `noteRelayChildTarget` 登记到 `relayChildTargets` 与 `owned`，并调 `chrome.excludeExtraWindows()` 把非主窗口加入 Windows 助手排除列表以保持透明隐藏、不抢焦点。主会话建页前由 `beforeMainCreate` 串行激活主窗口活动标签，确保新标签落在主窗口。中转按 `canSeeTarget` 过滤 `Target.getTargets` / `Target.attachedToTarget` 等事件：主会话看不到保活页、后台页和子代理页，子代理只能看到自己的页。
- 标签归属与面板切换查看（`children.ts`、`manager.ts`、`cast.ts`、`useBrowserStream.ts`、`BrowserTabs.tsx`）：有推流客户端时 `startChildPoll` 每 2 秒调一次 `refreshChildren`（无客户端且无活跃子代理时停表），经浏览器级 CDP `Target.getTargets` 与 `classifyOwned`（结合 `relayChildTargets`、粘性归属、`openerId` 追子代理弹窗与 `mainKeep = lastMain`）算出 `childTabs` 和 `mainTabs`，向面板广播 `cosyee_children`。前端 `mergeChildTabs` 合并主标签与子代理标签，子代理页签显示「子代理」徽标、无关闭按钮、禁中键与右键菜单。点击子代理页签走 `switchTab(targetId)`：设 `viewingChild` 并直接 `cast.setTarget(targetId)` 切换服务端 `Cast` 推流目标，不向 Chrome 发 `Target.activateTarget`；切回主标签时清 `viewingChild` 再 `Target.activateTarget`。
- 清理（`manager.ts` `releaseCaller`）：`jobs.ts` 一轮 `backend.run` 的 finally 调 `releaseBrowserCaller(conversationId)` → `server.ts` 接的 `BrowserManager.releaseCaller` → 对该 caller 在各身份的子会话：先经浏览器级 CDP `Target.getTargets` 沿 `openerId` 追齐它创建的页和派生弹窗，逐个调 `Target.closeTarget` 关闭，再运行 `agent-browser --namespace ... --session <childSession> close`（5 秒超时）结束附着会话，最后删除 `<数据目录>/callers/<childSession>` 登记文件。

## 踩坑

- 对附着会话执行 `agent-browser close` 只结束守护进程会话，不会关闭它打开的 Chrome 标签页，清理时必须先经 CDP `Target.closeTarget` 关页再 `close` 会话。
- `--pin-tab` 会话首条命令若不是 `open` 或 `tab new`，会自己开一张新空白页；对已不存在的会话发命令会重新拉起它，所以清理与轮询不能盲目向死会话发命令。
- 子代理页面里触发的 `window.open` / `target=_blank` 弹窗不会走子代理的 `Target.createTarget` 指令，必须依赖 `Target.getTargets` 的 `openerId` 沿祖先链追回归属，才能在面板正确归类并在 `releaseCaller` 时一并关掉。
