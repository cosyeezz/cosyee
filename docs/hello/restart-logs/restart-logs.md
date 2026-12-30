---
paths:
  - .github/workflows/release.yml
  - client/scripts/release.mjs
  - client/src-tauri/src/logs.rs
  - client/src-tauri/src/priority.rs
  - client/src-tauri/src/lib.rs
  - client/src-tauri/src/tailnet/component.rs
  - client/src-tauri/src/local.rs
  - client/src-tauri/src/manage.rs
  - server/src/processLog.ts
  - server/src/index.ts
  - server/src/rebuild/
---

## 概要

- 文件位置（都在 `~/.cosyee/`，`COSYEE_HOME` 可改）：`server.log` 是当前这次服务进程的 stdout/stderr（客户端启动时重定向，路径不变）；`logs/server-<YYYYMMDD-HHMMSS>.log` 是上一次进程的输出，时间取旧 `server.log` 的修改时间（约等于上次进程最后写入的时刻）；`logs/client-jobs-YYYYMMDD.log` 是客户端任务日志，按天追加。
- 轮转：`local.rs::spawn_server` 在 `File::create(server.log)` 之前调 `logs::rotate_server_log`，把旧文件移进 `logs/`，同名（同一秒）自动加 `-1`；移动失败只忽略，不阻止启动。
- 7 天清理：`logs::cleanup_dir` 在每次轮转和每次任务开始时执行，只删 `logs/` 下修改时间超过 7 天、前缀为 `server-` / `client-jobs-` 且后缀 `.log` 的文件，其它文件不动。
- 客户端任务日志：`local::log`（含 `== 步骤` 行、失败原因）每条都带本地时间戳追加写盘；`begin_job` 写「任务开始 kind=… 来源=…」，`finish_job` 写结束 / 失败原因，`stop_inner` 写「停止服务端 来源=…」。来源由 `manage::handle` 用线程局部 `logs::set_origin` 标注（本机守护进程回环 / 远程 tailnet / GUI 回环管理端口）；GUI 的 tauri 命令和自动更新没设置，记为「GUI/客户端进程内」。写盘失败静默忽略；`cfg!(test)` 下不写盘。
- 服务端进程记录：`server/src/processLog.ts` 由 `index.ts` 在 `main()` 之前安装，往 stderr 写带 ISO 时间的「启动 pid / node / version」、`uncaughtExceptionMonitor` 的异常堆栈（只观察，不改崩溃行为，不注册 `uncaughtException` / `unhandledRejection`）、`exit` 事件的退出码；`index.ts` 的 `shutdown` 里调 `logShutdownRequest(sig)` 记一行「收到退出请求」（SIGINT / SIGTERM / SIGBREAK / POST /api/shutdown）。
- rebuild：`server/src/rebuild/orchestrator.ts` 校验源码目录 → 调本机客户端暂存编译（build-staged）→ 原子写 `restart.json`（状态目录）→ 响应后排空并 restart-staged 切换重启；新进程启动时读取并删除 `restart.json`，版本变了判成功；版本没变（回退）则短超时向客户端 `/status` 查失败原因，回报「新版本启动失败，已回退到上一版。原因：…」，查不到则提示看客户端日志。

## 重启后恢复

- `server/src/session/coordinator/startup.ts` 先在本机引擎就绪时迁移旧消息并打开信箱，代理就绪后再恢复旧会话。恢复失败从 1 秒开始加倍重试，最多间隔 60 秒，关闭取消等待；成功安排后才恢复委派、扫描协作消息和补发重启通知。独立补发、排空失败和切换失败通知按重启记录编号派生消息编号，经协调器受理；已并入续接的通知不再单发。
- 首个立即恢复，其余每秒一个。`recovery.ts` 复核实例、绑定、模型、待答、停止记录和回合身份；待答不自动续跑。只剩重启暂扣时直接投递，不编造回合。投递结果不明且历史无法确认时等用户选择，不自动重发。

## 重启前排空

- `server/src/session/coordinator/drain.ts` 的 `DrainController` 先暂扣新消息，再并行等待主会话和委派。主会话重启和换号共用 `DrainGate`；取消全局排空不会解除独立换号的等待或暂扣。信箱先加新扣再解旧扣，未决回执不重投。
- `drainPolicy.ts` 决定安全点。空闲、待答立即就绪；纯文本允许自然结束，生成宽限 20 秒，此后每秒复查。工具结果落地且没有其他工具运行才暂停。换号等后台不因宽限强停；总时限默认 180 秒，到时保留生成或工具阶段和工具编号。交接撤卡、等工具结束再中断，不走强停计时器。
- `index.ts` 按引擎、信箱和流程事实算阶段。停止命令直达引擎。关停时仍在等安全点的请求按取消处理，不算空闲或排空成功；换号、交接和额度压缩不再向前执行。关闭时释放内存中的闸门和监听，磁盘上的排空记录留给下次启动。

## 客户端分端发布

- `release.yml` 手动触发：`platforms=auto` 按各端标签后的改动选择，`all` 全选，显式列表（如 `windows`）只选指定端，即使其他端也有改动。仅 main 且 `publish=true` 才正式分端发布。`v*` 标签仍走合并全端发布。

## Windows CPU 调度

- `priority.rs` 在 GUI 启动时设置 High，`--daemon`、本机 Node 服务和内置 tsnet 设 AboveNormal。只按本次启动的进程句柄设置，不接管已运行的服务，不改系统自启、外部 Chrome 或测试。Windows 普通子进程不会继承这两档高优先级。
- Tauri 窗口就绪时订阅所属 WebView2 环境的 `ProcessInfosChanged` 并读取初始快照，渲染进程 High，其余已知辅助角色 AboveNormal。接口不支持、进程退出或权限不足时跳过。不是常驻轮询，运行时仍可能自行调整优先级。需要新版客户端和对应进程重启才生效。

## 踩坑

- 编译切换时，旧服务开始清理就会让 `/api/running` 返回 503，端口可能仍在监听。部分客户端这时已拉起新版，导致 `EADDRINUSE`。独立包入口在打开状态库前调用 `waitForPreviousServer`，仅在有效的 `restart.json` 和同端口的 `agent-api.json` 同时存在时检查旧 PID，等其退出，最多等原服务的 10 秒退出保护窗口。启动检查保留重启记录供 `prepareStartup` 判定结果。排查时对照旧进程退出时间与客户端的启动时间。此窗口只用于服务重启，与会话交接无关。

- 以前每次启动 `File::create` 直接覆盖 `server.log`，服务中途退出后再被重启，崩溃原因随之消失；现在要查上一次的输出看 `logs/server-*.log`。
- 任务日志 `LOG` 只在内存且 `begin_job` 会清空，页面刷新或下一个任务开始后看不到上一次任务的过程；落盘后看 `client-jobs-*.log`。

## 排查中途退出：先看哪些文件

1. `~/.cosyee/server.log`（若服务已被重启，则看 `logs/server-*.log` 里时间最近的那个）：末尾的 `[process] 退出 code=…`、`未捕获异常` 堆栈、`收到退出请求：…`。没有退出行说明进程被强杀（任务管理器 / Job Object 终止 / 断电），没有任何 `[process]` 行说明服务端版本早于这套记录。
2. `~/.cosyee/logs/client-jobs-<当天>.log`：同一时间点附近有没有「任务开始 kind=restart-staged / start / update」或「停止服务端」，以及来源是谁。
3. 状态目录里的 `restart.json`（rebuild 进行中才存在）和下一次启动的回报文案，判断是否 rebuild 回退。
