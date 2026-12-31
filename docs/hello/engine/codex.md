---
paths:
  - server/src/engine/adapters/codex/
  - server/src/engine/kit/transcript.ts
---

## 概要

主会话、委派、账号测试与纯文本任务均走 [新引擎](local-dual.md)（`server/src/engine/adapters/codex/`，含新引擎 `CodexPool`）。
- 本机 V2 续接核对应用会话、原生线程、工作目录和受管账号目录。换号需要源账号下匹配线程的 rollout，只有内存线程的合成 CLI 无法验证迁移。分支按新应用编号保存文件，原生编号另存。停服时后台池的 close 等待 whenClosed，版本查询仍有单独的退出窗口。
- 合成验证仍观察到同一图片传两份、未回执即退出时普通输入转为已确认。turn/start 回应与通知同批到达也有丢失增量的风险。不要据此重发，先核查回执、原生历史和可见终态。
- 按执行账号的 models_cache.json 和当前模型推断 MCP 默认加载策略，支持搜索或 code_mode_only 时按需访问。缓存缺失时不分类。模型信息不能证明具体工具已加载，不标 loaded。

- 适配器在 `server/src/engine/adapters/codex/`（`driver.ts`、`pool.ts`）管理 app-server 进程。最低支持 Codex 0.145.0，探测到 0.144.x 在创建进程前直接提示升级（不再拼可运行但暴露原生子代理的弱参数）。启动与恢复都传 `developerInstructions` 和 shell 会话身份，并固定带原生子代理禁用参数（`codexNativeSubagentArgs` 按版本分层：支持的 >= 0.145.0 版本都传 `-c features.multi_agent_v2=false`、线程上限 1 与 `-c agents.enabled=false`；`-c features.multi_agent_v2.disable_native_tools=true` 仅在 >= 0.163.0 传；探测不到版本时先只传前三项，见下条）；保留原来的 `-c tools.experimental_request_user_input.enabled=false` 策略，主会话通过 Cosyee 桥的 AskUserQuestion 提问，不开放原生 request_user_input。nativeId 保存 threadId，恢复时只读宿主转录，不导入原生 turns。
- 版本确认（`engine/adapters/codex/pool.ts` 的 `CodexPool.open`）：`--version` 探测为空时用共用三项启动，再以 `initialize` 回应 userAgent 里的版本为准，确认后才发 `initialized`。实际版本需要的禁用参数与已传的不同，就关掉进程、用该版本的参数重开一次；低于 0.145.0、仍无版本或重开后又变，一律拒绝并给出诊断。启动和握手报错不重试。接线说明见 docs/engine-v2/wiring/codex-version.md。
- 工具目录按模型区分原生工具差异（`staticEngineTools` 中 `gpt-5.5` 含 `apply_patch`，`gpt-5.4` 等不含），维持 `-c features.hooks=false`、`skills.include_instructions=false` 等禁用项；`fileChange` 映射到 Write 或 Edit，`webSearch` 映射到 WebSearch 或 WebFetch，`commandExecution` 经 `unwrapShellCommand` 保留识别出的 `PowerShell`/`Cmd`/`Bash` 展示名（`rawTool` 仍为 `exec_command`），`imageView` 独立映射到 `view_image`（不再折叠进 Read）并作为原生必需工具锁定（`engine/adapters/codex/items.ts`、`engine/kit/catalog.ts`）。
- 协议通知经 `engine/adapters/codex/items.ts` 转为统一引擎事件，TranscriptStore 与 Agy、Pi 共用落盘规则，用量经 `engine/host/usageLedger.ts` 写入账本。`get_context_usage` 取最近一次 `last.totalTokens` 和 `modelContextWindow`，缺数据时返回空对象。
- 交接设置按 codex:<账号 ID> 保存。Claude 仍读写原账号键，避免 default 互相覆盖。
- Manager 通过 CodexAccounts 绑定账号，按账号缓存 model/list，额度读取 `account/rateLimits/read`（迟到或缺少账号代次时不更新当前额度）。换号复用 migrateSession 复制 rollout，恢复失败回滚绑定。工具监控上报 codex。
- 模型档位：`parseCodexModels` / `CodexPool` 过滤隐藏模型，`efforts` 取 `CODEX_EFFORTS` 与模型支持项交集并带 `defaultEffort`；主会话与委派按当前账号模型列表解析强度，支持值保留，选择默认时用当前模型实际默认值，不支持回退该默认，未知模型保留显式值且不下发 `'default'` 占位（`engine/adapters/codex/driver.ts`、`engine/adapters/codex/pool.ts`）。
- 桥按裸名注册，Codex 为工具加 `mcp__cosyee__` 前缀。启动后经 `mcpServerStatus/list` 展开外部 MCP 工具（`mcp__<server>__<tool>`）纳入目录与实时门控；重建时外部 MCP 停用项通过 `-c mcp_servers.<server>.disabled_tools=[...]` 真实卸载，Cosyee 桥停用项按 `bootProfile` 从 `tools/list` 卸载（`engine/adapters/codex/driver.ts`）。卡片阻塞等待回复，超时 1800 秒。原生审批和桥分发共用实时禁用、排空和工具权限检查。文件审批按 itemId 关联已收到的补丁，缺少补丁时拒绝。
- turn/started 后可 turn/steer。图片通过 localImage 传绝对路径。隐藏消息先用 thread/inject_items，失败回退输入前缀，转录仅记用户原文。
- 首次进展、流式空闲、工具执行分别等待 120、600、1800 秒。中断 5 秒无收尾时关闭本会话进程，异常退出后下次发送恢复原线程；压缩期间若在拿到 `turnId` 前取消，置挂起标记保留原 app-server 子进程，待 `turn/started` 后再发 `turn/interrupt`，避免误杀进程丢失压缩态（`engine/adapters/codex/driver.ts`）。
- 用量与 Agy 共用 firstThreshold。主会话手动和工具请求到安全点后直接走 `thread/compact/start`，不传重点。只在对应压缩轮 completed、无错误且未中断时写边界、清用量，不回注纪要。

- historyPoint 用 thread/turns/list 正序分页，按用户消息顺序定位，已有 clientId 时再校对 UUID。分支保留目标前一轮，回退排除目标轮并重建转录写入链。原生回退失败恢复文件备份。

## 虚拟机账号

`guestCodex.ts` 注册设备码和 API 两种登录。本机 ChatGPT 回调不开放给 VM。设备码执行原 `codexLogin` 的文件存储模式，客体摘要按邮箱和工作区计算。API 经二进制 put 写入 `auth.json` 和 `cosyee-api.json`；宿主只留来源和地址摘要用于校验留空编辑，不按密钥查重。客体驱动从配置读取接口地址，令牌续期写回同一个客体 home。

`guestSessions.ts` 将原隔离根下 `sessions`、`archived_sessions` 分别读写挂入 `/home/self/.codex`，不得挂载整个账号目录。历史与迁移仍用宿主根。无引用的旧账号需重新登录；停机不自动开机。验证见 `managerLogin.codex.test.ts`、`vmCodexPi.test.ts`、`guestStore.test.ts`，仓库接入见[客体凭据](../accounts/guest-credentials.md)。

## 踩坑

- Codex 0.179.0 离线 `debug prompt-input` 实测：模型目录的 `multi_agent_version` 会把部分模型切到 v1/v2 并通过 `spawn_agent` 等暴露原生子代理；只传 `features.multi_agent=false` 或 `multi_agent_v2.max_concurrent_threads_per_session=1` 都仍能看到原生工具。主会话和委派 Codex 都补 `features.multi_agent_v2=false`、`agents.enabled=false`（官方禁用多代理工具）与 `features.multi_agent_v2.disable_native_tools=true`，并保留线程上限 1 兜底；`agents.enabled=false` 只关多代理工具，`apply_patch`、shell 等保持可用，主会话仍按原策略关闭原生 `request_user_input`。用户 config.toml 显式打开 `multi_agent_v2`/`agents.enabled` 时 CLI `-c`（禁用参数放在参数末尾）仍能压住。
- Codex 0.144.0 隔离目录离线实测：`agents.enabled=false` 会被当成 `[agents]` 角色表项（AgentRoleToml）导致启动失败，`features.multi_agent_v2.disable_native_tools=true` 也会触发 FeatureToml 解析失败；只传 `features.multi_agent_v2=false` 与线程上限 1 时仍显示 `spawn_agent` 等原生工具，无法保证关闭。因此最低支持版本提升到 0.145.0：主会话与委派池/可用性检查对 0.144.x 都在创建会话前返回升级提示，不再为该版本拼弱参数。`agents.enabled` 自 0.145.0 起存在，`disable_native_tools` 自 0.163.0 起存在（GitHub 标签源码与隔离二进制实测），0.145–0.162.x 用 `agents.enabled=false`，>=0.163.0 再加 `disable_native_tools=true`；未知版本不能按全量启动（0.145–0.162.x 会因不认识第四项而失败），也不能只传三项就放行，要靠握手版本确认。CodexPool 不依赖调用方传 versionOf：默认按 execPath 缓存调用 `--version`（脚本包装器按 node 跑）并复用已有版本探测；额外参数排在固定功能参数之前，防止用户额外参数覆盖禁用项。
- Codex 0.177.3 在 untrusted 下会用 mcpServer/elicitation/request 审批未注解的 MCP 工具，decline 会导致 user rejected MCP tool call。仅给 cosyee 桥设置 default_tools_approval_mode = "approve"，由宿主 tools/call 执行权限检查。普通 elicitation 仍拒绝。
- thread/fork 会加载新线程并占用写锁，thread/unsubscribe 有卸载宽限期。独立 app-server 按源 threadId 从磁盘分支，等进程退出再返回新 ID，避免立即恢复报 active writer。

- thread/compact/start 仅接受 threadId、无原生 focus 字段；驱动兼容分支（主会话不走）把非空压缩重点通过前置 thread/inject_items（developer 消息）注入，不额外起模型轮次。依赖 app-server 支持 thread/inject_items，且实际压缩保留程度取决于服务端压缩模型对 developer 消息的遵循；若前置注入成功但后续 thread/compact/start 失败，该注入条目会留在原生线程中。
- contextCompaction 的协议只含 id/type，不能要求 item.status 为成功。额外收到 failed、declined 或错误一律拒绝，五分钟未完成关闭当前进程。
- thread/fork 的 lastTurnId 包含指定轮，thread/revert 的 beforeTurnId 排除指定轮。插话不能单独截断，两种操作都返回 400。第一轮之前无内容不能分支。历史对不齐时拒绝操作，legacy 线程不支持原生回退。
- Windows 上 `onGone` 早于进程释放工作目录。等待进程 `whenClosed` 后再发退出事件，避免清理临时目录时报 EPERM。
- Codex 回归测试在 `server/src/engine/adapters/codex/{driver,pool,process}.test.ts`。离线验证需避开 live 用例。

## 实测

- 2026-12-12 真机按 engineOnboarding 的 alignment.md 逐行跑完，33 行中 28 行通过；历史回收、跨账号换号、额度耗尽为部分通过，思考流未出现，AskUserQuestion 因全局工具配置禁用未测。卡片阻塞 132 秒后仍拿到答复；压缩后纪要只注入一次；重启后中断轮收到续跑提示，空闲会话不误发。
- 提问卡片回复由 `formatCardReply` 格式化，意图确认与 record_decision 的工具结果在 `engine/host/appTools.ts`，文案与 cc 一致。
