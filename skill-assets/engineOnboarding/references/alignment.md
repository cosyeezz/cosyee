# cc 主会话对齐清单

每行用相同输入跑 cc 和目标引擎，记通过、差异、失败或未测，附事件和历史证据。表格以源码为基线，实测范围另列。

用临时 WS 驱动脚本按 shared/src/protocol.ts 的 ClientMsg 发消息。先 POST /api/sessions 建草稿，订阅该 sid，再 send，按事件等待卡片、回复、工具结束和轮末。记录应用 sid、原生 id、消息 uuid 和 toolUseId。对照 WS 与 jsonl 的最终消息，流式增量不应变成重复历史。重新打开查历史、activity 与状态点。脱敏留证，勿记录桥令牌。

| cc 验收场景 | `agy` | pi | codex | 已知差异与判据 |
|---|---|---|---|---|
| 启动首轮 | acp 进程 initialize → session/new，传 cwd 和 HTTP 桥 | RPC 进程指定 --session 文件和扩展 | 每会话独立 app-server，thread/start 传 developerInstructions 与桥 | 分别绑定原生 id、绝对路径，区别于应用 sid |
| 续接 | session/load，connected 前忽略回放 | 同一原生文件重新启动 | thread/resume 同一 threadId，只读宿主转录 | 旧消息不重复，能引用前文 |
| 历史分页、回收 | TranscriptStore 写应用记录 | 同一 Store，另存原生文件 | 同一 Store，原生 rollout 在账号 CODEX_HOME | Sessions.list 合并两棵目录，locate 找原记录 |
| fork | session/fork 整会话 | clone 全量，按用户消息顺序映射 entryId 后 fork | thread/fork 整轮，独立短命进程执行，退出后新会话 resume | 先原生分支再复制历史，前者不支持中间分叉 |
| rewind | caps.rewind=false | fork 换回原路径、截断历史 | thread/revert 整轮，插话作目标返回 400 | 前者隐藏入口，后者验预填与失败回滚，cc 原生支持 |
| 流式文本、思考、工具 | turn.ts 转 session/update | events.ts 转 RPC 事件 | events.ts 转 item/* 通知 | CcShaper 统一增量和终态，工具开始与结果按 id 配对 |
| 图片 | promptBlocks | prompt.images | localImage 绝对路径 | 检查图片实际传入，不能只看路径回显 |
| 插话 next | 当前轮再发 session/prompt | RPC steer | turn/steer | 前者等待多个请求完成，压缩中不可插话 |
| 打断 | session/cancel，超时终止本会话进程 | RPC abort | turn/interrupt，5 秒无收尾关闭本会话进程 | 检查工具收尾和卡片取消，旧轮未停不并发派发 |
| 排队与撤回 | EngineCore 调 ACP 驱动 | EngineCore 调 RPC 驱动 | EngineCore 调 app-server 驱动 | 核对 held、撤回和发送顺序，错误停止保留队列 |
| 计划模式 | PreToolUse 和 ACP 权限检查 | 扩展 tool_call | 原生审批 + 宿主 tools/call gate | 共用 planReason，读通过、写拒绝 |
| 方案卡 | ExitPlanMode 即时出卡（immediate），答复经隐藏续轮送达 | ExitPlanMode 等待答复（immediate: false），工具结果带回反馈 | ExitPlanMode 等待答复，工具结果带回 | `agy` 驳回后模型先结束当前轮，下一轮收到反馈再提交；pi 与 cc 一样在工具结果里带回 |
| 意图确认卡 | confirm_intent 延后回注 | 等待结果 | 等待结果 | 测确认、修正、超时，按卡片 id 只结算一次 |
| AskUserQuestion | 延后回注答案 | 等待答案 | 桥工具等待答案；原生 requestUserInput 也出卡 | 测单选和多选，先排除 disabledTools |
| 编排 MCP | HTTP bare，按开始顺序关联委派进度 | WS 转 engineRpc，直接传工具 id | HTTP bare，桥设 default_tools_approval_mode=approve | 测 delegate、结果、停止、session_send，检查并发归属与禁用工具 |
| 轮间注入 | PreInvocation 消费待注入内容 | 扩展 nextTurn 或 steer | thread/inject_items，失败回退输入前缀 | 核对隐藏消息不冒充用户，cc 轮间注入纪要，两者压缩后才回注纪要 |
| 系统提示 | systemPrompt.append | --append-system-prompt | developerInstructions | 核对工具前缀、工作规则和 MEMORY.md |
| skills | mcp_cosyee_Skill | Skill | mcp__cosyee__Skill | visibleSkills 决定可见范围，禁用项不可调用 |
| 压缩 | usage_update 达 firstThreshold，轮末启动清单，/compact 成功合成边界 | RPC compact，原生压缩事件 | thread/compact/start，turn/completed 成功且无 error 才写边界 | 分测手动、自动、闲置触发和失败。request_compaction 只提交 focus，检查 compact_boundary 与一次回注 |
| 账号 | 独立账号目录 | PI_CODING_AGENT_DIR | 独立 CODEX_HOME | 验默认、指定和失效账号，不写 cc 账号表 |
| 换号 | copyAgyConversation 到目标目录 | 复用原生文件 | 复制 rollout 到目标账号后 thread/resume | 排空后改绑定并 loadSession，验失败回滚 |
| 交接 | 新 sid 继承引擎，校验目标账号 | 同样建新绑定 | 交接键 codex:<accountId> | 核对交接内容、纪要、待发消息，不沿用旧 nativeId |
| 额度 | 账号额度与 agyQuotaError | quota:null，按错误识别 | account/rateLimits/read | 两者都验 rate_limit 停止和队列保留，pi 无余额查询 |
| 账本 | AgyUsageAdapter 读 prompt_response | PiUsageAdapter 读事件 | CodexUsageAdapter 读 tokenUsage | CachePoint 经 onUsage 写 main 层，核对账号、sid 和去重，缺失用量勿推算 |
| 模型切换 | set_model、thought_level | set_model 分传 provider 与 modelId | 下一轮 turn/start 传 model 与 effort | 查实际生效值和下轮配置，跨账号刷新不能串表 |
| 状态点 | EngineCore 驱动状态、阶段和等待 | 同一组 hooks | 同一组 hooks | 对照执行、待处理、出错、未读及清除时机 |
| activity | 查宿主 jsonl | 查宿主 jsonl | 查宿主 jsonl | 核对委派、技能、工具次数，双前缀会影响统计 |
| 浏览器页签 | 进程继承 extraEnv | 进程继承 extraEnv | 进程继承 extraEnv | 检查 COSYEE_SESSION_ID 和 COSYEE_BROWSER_CALLER，双会话交叉开页验归属 |
| 重启恢复 | 按绑定加载，另有空闲断线重试 | 按绑定重开文件 | 按绑定 thread/resume | 检查 recoverInterrupted 对符合条件的中断轮发 continue，空闲不误发 |
| 控制面板 | controlRequests 为空 | controlRequests 为空 | 仅 get_context_usage | cc 六类控制请求不能照搬，按能力隐藏不支持的操作 |
| POST /api/defaults | 账号模型表校验 | 账号模型表校验 | 账号模型表校验 | 支持的模型 200，不支持 400；cc 不校验模型 |
| 断线重连 | 同一 replay | 同一 replay | 同一 replay | 重连订阅后事件回放，历史不丢不重 |
| 卡片阻塞超过 120 秒 | 即时出卡，不阻塞 | 阻塞等待 | 阻塞等待，桥超时 1800 秒 | 超过首次进展看门狗后仍能拿到答复 |

## 实测记录

2026-12-12，codex 0.177.3，gpt-6-luna low。33 行中 28 行通过。历史回收、跨账号换号（仅一个账号）、额度耗尽停止为部分通过；低 effort 未出思考流，记差异；AskUserQuestion 因全局工具配置禁用未测。实测修掉三处缺陷：桥工具被原生 MCP 审批拒绝、fork 后写锁冲突、按账号用量漏掉非 cc 引擎。同一轮两条消息间隔很短时，后一条按插话并入，只回复最后一条，与 cc 一致。`agy` 基线因账号额度用完未测对话类项。
