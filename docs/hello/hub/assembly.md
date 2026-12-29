---
paths:
  - desktop/src/main.ts
  - shared/src/hubTrialGate.ts
  - server/src/hubTrialGate.test.ts
  - server/src/desktop-entry.ts
  - server/src/index.ts
  - server/src/stripTrialEnv.ts
  - server/src/engine/runtime/process.ts
  - server/src/exec.ts
  - server/src/hub/assembly.ts
  - server/src/hub/assemblyRuntimeFlow.test.ts
  - server/src/hub/assemblyChannel.test.ts
  - server/src/hub/assemblyOwnerGate.test.ts
  - server/src/hub/runtimeEntry.test.ts
  - server/src/server.ts
  - server/src/hub/assembly.test.ts
  - server/src/hub/assemblyClose.test.ts
  - server/src/hub/assemblyFailure.test.ts
  - server/src/hub/assemblyReview.test.ts
---

## 概要

普通桌面、开发模式及独立网页均不注入宿主。仅打包桌面主进程处理显式 COSYEE_HUB_TRIAL JSON：enabled=true、host=127.0.0.1、authToken 至少 32 位十六进制、预建空 dataRoot、单 workspace 绝对路径、engine=claude；不得与生产目录重叠。凭据单独走初始化消息。独立和桌面服务首个依赖 stripTrialEnv 清理试用环境变量；引擎和片段派生环境在合并覆盖项之后再次清理，不能只依赖 Electron 主进程。后端复验并拒绝 mergeGit。可信工厂尚未接入，显式试用启动失败也不回落生产配置。

`StartOptions.hub` 仅接受受信进程显式注入的 `HubRuntimeHost`。`assembleRuntimeHub` 在开库前拒绝无 `attachChannel` 或自带 `attach`、`verifiedLetter`、`artifacts` 的宿主，含继承属性。`assembleHub` 的旧裸工具入口只用于隔离夹具。网页默认进入管家的说明随 `mode` 配套实现补丁一并交付，不代表服务已启用。服务器在 `canRecover()` 成立且提供 `opts.hub` 和 `authToken` 时才尝试装配；未装配时合法管家端点返回 503。

- 同一 `hub.sqlite` 上装配任务、前台收件和全局快照版本。每次读取按工作空间授权过滤任务与历史；快照版本绑定实际任务日志、前台版本和授权列表。创建原负责人须向 `OwnerGate` 完整透传 `ensure`，查询和投递只传 `existing`，不能消耗预留。
- 运行宿主必须提供 `runs: RunPort` 和 `proposals: ProposalPort`。总装创建两个采集器和同库 `LocalArtifactRegistry`，绑定本实例的 `id => store.get(id)`。`attachChannel` 第二参 `collect(kind, taskId, workspaceId, handle)` 仅供受信宿主使用，等待观测前后核工作空间授权；关闭即禁止新登记，挂接失败和关闭均释放登记库。函数返回登记后的 `Artifact`，不向模型下发函数或票据。角色命令与网页合并确认共用同一 `reader`，登记及读取均复核最新任务语义，不以宿主授权未变代替复核。
- HTTP 读正文、异步工件采集、合并恢复、角色通道及分页均核对工作空间原授权 symbol；同 ID 重授不继承旧请求。
- 每个实例独立建立 `roleChannel`、`letterScope` 和 `letterProof`。只读 `hub_context` 由 `roleReader` 按角色分页。操作来自宿主登记的原会话、实际回合和调用，不能由模型传入。宿主需在资源解析前登记租约，在驱动提交时复核；仅有通道不代表真实引擎已接通。
- 网页首次提交成功后唤醒定向信件投递。用户批准只进入 `merging`。仅显式注入 `mergeGit` 时，批准或 `recover()` 唤醒 `MergeRecovery`，按不可变日志复核验收和批准；未知结果按原号查证，只有真实终证能写 `merged`。隔离验收仅用合成端口或临时裸仓，不能指向用户仓库。
- 合并恢复器接收 `workspaceGrant(id)` 的原 symbol 或 `false`，撤权再授须重新核验。除自动 `wake()` 外，可信宿主可调用 `reconcileExhaustedFront(id)` 查证耗尽原号；未就绪或已关闭时直接返回已完成的 Promise，不查证。
- `close()` 同步禁止新调用、撤销通道，外部采集和 `drainEvidence` 共用 5000ms 截止期，投递、前台和合并端口仍等待真实回执，再关闭库。配套 `front-stop` 接入后，总装关闭还会调用可选的 `host.front.stop()`，失败报告 `close`；单个角色通道换版不停止问答。持久信件的受理和业务结信分开，恢复不按任务阶段自动派工。

## 踩坑

信箱按持久化的 `managed_sessions` 标记隔离负责人，装配后复核授权与原信再接管；未标记的旧会话不从任务库反推身份。不能把接口存在或合成回归通过当作可切换的证明；不得通过放宽界面认证或普通会话兜底来启用。
