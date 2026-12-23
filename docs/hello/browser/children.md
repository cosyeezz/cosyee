---
paths:
  - server/src/browser/caller.ts
  - server/src/browser/ownership.ts
  - server/src/browser/permissions.ts
  - server/src/browser/manager.ts
  - server/src/browser/skill.ts
  - server/src/browser/cli.ts
  - server/src/browser/vm/guest.ts
  - server/src/browser/vm/protocol.ts
  - server/src/browser/vm/session.ts
  - server/src/browser/tabView.ts
  - server/src/delegate/jobs.ts
  - server/src/delegate/acpPool.ts
  - server/src/engine/adapters/codex/common/resources.ts
  - server/src/engine/host/piLaunch.ts
  - server/src/delegate/codexAppServer.ts
  - web/src/ui/browser/useBrowserStream.ts
---

## 虚拟机模式的差异

- `cosyee-browser` 经 `/api/browser/agent/vm` 使用代理令牌；caller 必须能反查且不能是用户。支持 `open`、`tabs list/give`、`tab new/close/<页签>`、`click x y`、`keyboard inserttext`、`screenshot <新文件.jpg>`，不发调试地址。只列自己的页签，活动页按调用方保存。移交复用权限矩阵，释放时重新核验 origin，失效则归用户。
- 非用户新建页按 kind、caller 分配独立 Chrome BrowserContext，同源 Cookie 与存储不共享，最后一页关闭释放上下文。移交不重载原页，不迁移其站点数据。

## 概要

- 主会话用 `sessionCallerOf(sessionId)`，委派用 `browserCallerOf(conversation_id)`，均以 `COSYEE_BROWSER_CALLER` 注入。ACP 池与 Codex app-server 有进程级 caller。Codex 通过 `shell_environment_policy.set` 注入，线程级任务标识覆盖进程级标识。agy 同进程并行任务仍共用进程级 caller。新引擎的七种委派都是任务级：Codex、Agy、Pi 与 ACP 三家由 `engine/adapters/codex/common/resources.ts` 的 `identityEnv` 生成会话号、任务号和 caller，须与 `DelegateJobs` 登记一致。定时任务接管旧委派会话（`host/legacySession.ts`）传 `taskId = runId`、无父会话号时省略 `COSYEE_SESSION_ID`，每次启动前更新任务号；缺任务号的委派与非 Claude 自动化均退回委派级 `browserCallerOf(sessionId)`（绝不退回会话级 `s…`），ACP 三家自动化同样注入；后续经 `DelegateJobs` 续接并通过 `readId` 核对归属后整体回填父会话号与任务号。Pi 启动时先用自身会话号核对归属，`host/piLaunch.ts` 核对后先剥离宿主进程继承来的会话号、任务号和 caller，再写入本次的值（委派写发起会话，缺父会话号时省略）。Claude 在 `host/localProcess.ts` 注入。无标识的旧进程和外部命令使用 `main`。
- 同一身份的任务新建和主会话恢复均使用后台标签，不主动切换原生活动页。Chrome 选择已有窗口，关闭整窗会同时关闭其中的任务页。归属和释放按 targetId 区分。恢复按当前页优先，最多 5 个 HTTP(S) 地址，全部失败保留清单，部分成功后跳过失败项，避免重复建页。
- `ownership.ts` 每个身份保存页签所有者、借出方 `origin`、各调用方当前页、已见 targetId、暂停集合及主会话待恢复快照（原 target、网址、暂停状态，当前页优先，最多 5 个 HTTP(S) 页，暂停页不足安全网址时使用 about:blank 占位）。无归属记录的页签归用户。仅首次见到的弹窗沿 `openerId` 继承归属。CDP 快照清理以请求发起时的序号为界，保护随后登记的页签和当前页。
- `manager.ts` 同一身份串行移交，保留原 target，不重载页面。中转按目标排空在途命令（最多 2 秒），原会话切到保留页或 `close`，改归属后旧连接收到 detach/destroy，新连接收到 create。失败恢复归属和当前页并反向通知。`take` 主动切页。`give`、面板分配和自动归还保留已有活跃页的接收方当前页。自动归还给离线会话后，下次拿 CDP 地址时合并并发请求，用 `--no-pin-tab tab <id>` 绑定原页。
- `cosyee-browser tabs list|give|take|view` 走 `/api/browser/agent/tabs`，使用 `x-cosyee-agent-token`。`give` 接受主会话 id、委派 conversation_id、`parent`、`user`，`bound: false` 时接收方可手动 `cosyee-browser tab <targetId>`。`view` 支持 text、snapshot、screenshot，临时直连 CDP 附着，结束即分离，文本最多约 5 万字。截图路径以命令调用目录解析，Git Bash 用 `cygpath` 转原生路径。列表和操作入口均排除保活和后台内部页。
- `permissions.ts` 区分面板和代理接口。面板用户可移交全部页签，代理接口的 `main` 只能给出自己的未暂停页。主会话可分配或接管自己、用户和自己的委派的未暂停页。委派不能接管他人的页，只能将自己的未暂停页给父会话或同父委派。各方均可只读查看其他页。
- `delegate/jobs.ts` 按代次核对登记后释放委派及独占进程的 caller，归还完成再注销。强停后的残留子进程检测只上报不结束进程；Codex 共享进程用 `processFor().sole()` 判断本次租用是否一直独占，租用时已有人共用或之后又给过别人都放弃上报；Codex 只在强停时检测，回合结束（含报错）后不检测。Codex 与 Agy 首个工具还没执行完就强停时，没有首次工具时间，也不检测。借页沿用最初 `origin`，归还时原主人已不存在就交给用户。自己开的页关闭，已交出去的页保留。主会话永久删除才释放，Chrome 未运行时也清理落盘待恢复网址。

## 踩坑

- `agent-browser close` 会结束附着守护进程，Chrome 页签仍在。仅断 CDP 会留下旧守护进程的页签绑定。旧登记文件仍在时，移交前尽力向断连守护进程发 `close`。
- 默认 `--pin-tab` 在冷启动时可能创建空白页。先用 `--no-pin-tab tab <id>` 绑定存活页，再用 `--pin-tab tab list` 恢复固定模式，避免发现新页时切走当前页。合成事件触发的自动附着和初始化指令也不更新服务端记录的当前页。
- 弹窗移交后仍带原 openerId。持久化已见集合，防止轮询和重启后重新继承。清理委派不能凭 openerId 关闭已交给用户的页。
