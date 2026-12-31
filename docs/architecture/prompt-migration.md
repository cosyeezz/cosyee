# V2 提示词迁移台账

阶段二工作树基线；行号按迁移前版本，除注明外相对 `server/src/`。R=运行可达，P=预览可达，L=遗留待核实。可达不证明已投递。工具与参数见[明细](prompt-migration-tools.md)。业务保留权限、事实和持久化；表中迁移指迁文案与注入选择，不是迁走业务状态机。

|来源|接收者、机会、限制与出口|目标与对照验证|
|---|---|---|
|systemPrompt/assemble.ts:89-139、runtime.ts:83-131、engine/host/appResources.ts:174-203|RP 主启动，临时跳过，用户来源才取执行模式；委派要求 AgentList、AgentStart 和有效角色|主责常驻；执行策略独立。禁角色只去委派及 Ultra，不丢职责|
|delegate/agents.ts:437-450,494-518,593-612、texts.ts:343-379,541-558、turn.ts:150-160|RP 本地、覆盖、远端角色过滤禁用后主摘要和子指引；恢复再查|委派角色归一；改职责两端核对，禁用不可启动|
|engine/host/delegateBackend.ts:1540-1578,1673-1677、delegate/turn.ts:355-375、skillInject.ts:205-216、job.ts:340-360|R 授权子任务首条上下文、技能与只读限制，追加 steer 可合并|拆任务与纠偏；新任务完整，追加不重放，旧属主拒绝|
|claude/searchStreak.ts:381-399、delegate/texts.ts:237-242、updates.ts:323-343、format.ts:142-176、claude/manager.ts:3193-3205|R 连查阈值触发重判；耗时或令牌超限给存活主代理，账号不符跳过|委派提醒；写入重置搜索，禁用或重复不发，核查被跳过时 warned 消费时机|
|delegate/notifications.ts:129-153、仓库 shared/src/protocol.ts:3357-3372、session/coordinator/entries.ts:236-269、delegate/tools.ts:235-263|R 结果保存后给主代理引用，读取复核属主，末页清未读|通知和读取回执分开；落库失败不发，分页未完不清，撤权后复查|
|delegate/resume.ts:119-200、format.ts:44-49、notifications.ts:172-223|R 子会话接续或重建首任务；主只补活跃与未读引用|委派恢复；重启已读不重放、缺技能阻断；正文 digest 待证，不删除|
|notes/prompts.ts:3-43、engine/host/decisions.ts:53-80、appResources.ts:181-202|R 获准主会话接手附路径，追加后超长提醒，P 不全|纪要；测 2000/2001、再增 499/500、撤权；独立整理与压缩前模板 L|
|systemPrompt/assemble.ts:176-211、runtime.ts:115-130、capabilities/bridge.ts:40-45、session.ts:639-656|R 主可搜索才见发现指引，旧静态段被过滤|技能；保留外部引用，已加载不重复，禁搜不推荐|
|engine/host/mainEngine.ts:430-447,1033-1039、session/coordinator/retry.ts:31-43,325-339|R 主压缩后普通原件或独立续接；重试按原因及 ready|压缩和重试各自维护；暂停不重跑，待回应不重试|
|engine/consumers/cards.ts:146-159,192、claude/manager.ts:1915-1924|L 历史确认、纠正、取消|保留旧卡，不据历史重启常驻意图确认|
|claude/runnerTypes.ts:180-183、systemPrompt/assemble.ts:165-174|RP 开启且脚本存在才上报|自我优化；缺脚本不推荐，上报不授予编辑权|
|collab/sessionMsg.ts:293-320,407-422、claude/manager.ts:3284-3288|R 普通入站给接收者来源，发送方收受理或失败，交接只信本机|跨机；拒绝伪交接，重复去重，受理不等于完成|
|hello/global.ts:7-41、evolve/userAssets.ts:180-243、apply.ts:501-523,608-676,728-778,967-980|RP 主子偏好按标签，list 可能同步，写前核对旧值，用户冲突留 next|复用文件历史；纯预览禁用 list，验证冲突、并发与回退|
|仓库 web/src/ui/evolve/PromptTab.tsx:73-121,378-380、PromptPref.tsx:31-65；http.ts:2291-2346,2394-2408,2458-2499,4485-4510,4549-4561|P 编辑和预览权限不同，旧代理白名单不含 prompt-preview|分维护与请求视图；测试普通、代理、越权、无写预览；架构图非像素定稿|
|systemPrompt/preview.ts:90-174、main.ts:19-80、delegate.ts:88-131、claude/manager.ts:3248-3281|P 主有实际路线仍可能是预设工具；子静态角色和任务；历史可能重拼|标示记录/重建/未知，禁将 P 当实发；对照权限及回读|

## Driver 与证据

路径相对 `server/src/engine/adapters/`，均 R，保留协议转换。Claude `claude/cli.ts:145` 追加文本；Pi `pi/driver.ts:144-159` 追加文件；Codex `codex/driver.ts:212` developerInstructions；Agy `agy/protocol.ts:260-264` 元数据；Kiro `kirocli/protocol.ts:31-56` 自定义代理；DSH `dsh/profile.ts:226-230` 插件系统段；CodeBuddy `codebuddy/protocol.ts:45-58`、`acp/driver.ts:175-177,613-616` 超长可能降级为消息前缀，必须标真实位置。`engine/runtime/session.ts:834-876,1843-1867` 区分提交、受理与确认，`operations.ts:160-169` 安全重启。逐引擎核对实际载荷与来源；无可见回执标未知，撤权即时拒绝，已受理事件不重放。此表不是七引擎实测报告。
