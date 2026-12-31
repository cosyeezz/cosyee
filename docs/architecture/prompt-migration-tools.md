# 阶段二 · 工具与参数迁移清单

[总表](prompt-migration.md)的工具明细。工作树静态核查，行号除特别注明相对 `server/src/`。覆盖普通宿主登记表 **16** 项（含五个 Agent 工具）、管家专用 **8** 项及复用的五工具变体，另列内部钩子。R 表示源码可达，不证明本机已注册、模型见过或执行成功；P 为主系统提示预览；L 为旧入口、静态替代或待清理重复项，未必是死代码。以下取舍为迁移建议，不是新授权。

**使用路径。** 主代理需要把调查交给另一会话，再按证据验收。`AgentStart` 的 “not a result” 和 `AgentResult` 的 “not accepted” 分别阻止把启动和读完当交付。已有子任务需要纠偏时，依据通知中的会话和任务编号追加；改为普通会话时不能带任务编号，也没有委派结果通知。只改标题不改变路由或验收。若只看当前 P，连这两个编号的区别都看不到；若照静态目录猜角色，还可能选择未获准的执行者。

## 共同路径与证据等级

- **已定**：[编写标准](prompt-authoring-standard.md#八类提示词的边界) 13–25、[工程契约](prompt-engineering.md#注册与注入契约)、[委派](delegation.md#五工具契约) 11–17、40 起。按能力维护调用文案和每个 Schema 路径的说明；系统段只保留首次决策，工具可见时才附操作说明与参数。代码保留结构、条件、默认值、执行、权限、身份和状态；统一服务按实际注册名绑定引用，缺映射不推荐，外部定义只引用。具体资产格式、可编辑边界和版本接口待阶段三，不在这里发明。
- **R 普通会话**：`engine/tools/registry.ts:46–208,221–255`（下称 G）及 `engine/shared/agentToolNames.ts:2` 给名称、桥摘要、次序、主子范围、覆盖和预览标记，不是全部模型正文。`engine/host/appResources.ts:28–49,81–121,129–189`（A）先核账号、引擎、目录和来源；普通 definitions 排除临时及非 user 请求，按依赖组装，非 SDK 补 kit，再受策略与 MCP 移除限制。`engine/host/appTools.ts:189–226,268–282,308–388,404–425`（B）另分 worker、管家和正常路径，能力禁用过滤、绑定及执行复核。下文“兼子”仅指 G 未设 mainOnly，不保证子会话有注册或回调许可。读/写/控制是登记分类，不是免审批；常驻/延后为 G eager 基线，不等同驱动曝光。
- **R 注册和调用**：`engine/tools/hosted.ts:14–43`、`engine/tools/session.ts:101–125,150–168,189–213,240–275` 派生模式与权限、筛选定义、检查调用及撤权，未回报的 registered/visible 为未知。`engine/resources/mcp.ts:23–70`、`capabilities/toolRoutes.ts:14–43` 对列表与解析复核，重名不择一。`engine/adapters/claude/resources.ts:49–50` 传 SDK 定义；`engine/adapters/codex/common/resources.ts:93–101,237–240,408–425` 生成 MCP 列表、Agy 加常驻标记；`engine/adapters/acp/resources.ts:250–273` 可改 exposure，`engine/adapters/pi/extension.ts:180–181` 把 inputSchema 交给 parameters。实际名对照仓根 `shared/src/lockedTools.ts:12–39`，不可把 `mcp__cosyee__` 硬拼给所有驱动。
- **P 只有七项**：`systemPrompt/preview.ts:62–108` 用 `agentTools([])` 默认双模式加压缩、追加纪要，按 G 取序，返回名称、说明及可选条件/编辑目标，**没有任何参数**，五工具共用“委派工具启用时”，不等于本轮筛选。子预览 `:111–174` 也不是注册清单。`context.ts:210–224` 则用内置角色和出厂定义序列化同七项含 Schema，不能证明运行覆盖。目标合并到同一无副作用装配，分别展示有效定义、跳过原因、实际回执与未知。
- **L/静态目录**：`engine/host/defaultInventory.ts:83–92` 默认不含隐私库，回查依赖 host.recall；`engine/resources/catalog.ts:14–57`（C）复制压缩空结构、复用纪要和回查结构、以空角色生成 Agent 结构，除纪要外描述来自目录或名字；`engine/kit/catalog.ts:23–53` 使用 G 桥摘要、开关与引擎排除。保留冷启动展示，删除重复结构和冒充运行定义的兜底；不能删除仍给 kit 供定义的路径。

## 1. 委派与普通消息（R、P；主、常驻）

G 80–101；以下行号 M=`delegate/mcp.ts`，工具与字段英文说明同处，`?` 表示可省，条件必填另述；`[]` 表示数组项，花括号展开为同前缀下每个字段。M 40–53 关闭两种模式则空表，拒绝额外字段。A 28–32、100–104 用 delegateJobs 和合格角色开启委派，用 sessionSend 且非只读开启独立；只有后者时仅 Start、Append。B 344–357、`engine/host/agentRoute.ts:5–34` 分流，`delegate/tools.ts:45–77,108–172,198–261` 校验子任务字段、角色、归属和结果。保留五工具为委派单元，普通信箱提供路由事实，不另建同义工具；角色资格不由文案决定。

|工具、位置、权限|全部参数、来源和省略行为|取舍及验证（预期，非实测）|
|---|---|---|
|`AgentList` M54 读，仅委派|无参。列获准角色及匹配资源，不预占、不查进度。|保留发现说明；撤角色后列表和 Start 枚举同步消失，不能用旧角色启动。|
|`AgentStart` M56–86 写|`mode?` 双开/仅委派默认 delegate，仅独立必须 independent；`description` 短标题，`prompt` 自包含目标、输入、限制、交付与验收；`cwd?` 目标可访问目录，省略目标工作区；`account_id?` 授权账号，委派省略自动选。委派必填 `type` 取当前 AgentList，空名单 `not:{}`，`skills?[]` 目标技能名，省略不请求预载。仅独立 `machine?` 默认本机、`engine?` 显式绑定仅 pi、`model?` 目标模型；指定账号、模型或引擎任一须同时给机器、绝对 cwd、账号和模型，独立禁 type/skills。|保留受理不复制上下文，拆出按模式变化的字段；独立分流校验标题后只把 prompt 转 message，不能保证标题落地。测三种组合、空角色、半绑定拒绝、预载以目标回执为准。|
|`AgentAppend` M88–100 写|`session_id` 来自 Cosyee 非 CLI；`message` 本次补充；`mode?` 默认 steer 请求安全点纠偏，queue 排后；`task_id?` 仅 `dlg_` 子会话，原任务纠偏指定，省略新跟进；`machine?` 仅普通会话，省略本机。|保留请求、排队、拒绝区别；跨类型字段、空目标拒绝，迟到纠偏不落到下一任务。|
|`AgentCancel` M88–90,102 写，仅委派|`session_id` 受管子会话，`task_id` 其内原任务。|保留请求不等于停止、不回滚；测错误绑定及已终态。|
|`AgentResult` M103–106 读，仅委派|`result_id` 终态通知的结果号，不是会话/任务号；`offset?` 从零开始，续读照抄上一页返回值。|保留非等待、可含部分成果；核 `delegate/tools.ts:235–261` 坏偏移不清未读，末页才标读，与验收分开。|

**权限反例**：`engine/resources/tools.ts:31–36` 禁 peer 注册五工具，G 子调用 guard 和 B 308 起再拒；`delegate/texts.ts:555` 的禁止转派指引不是权限机制。A 35–46 与 M120 起处理原生子代理禁用，ACP 由驱动负责；须逐引擎核对，不据名单推断封禁成功。

## 2. 能力发现、技能与问答（R，非 P）

|归属、来源、接收条件|全部参数与说明缺口|取舍及验证|
|---|---|---|
|`CapabilitySearch` G48–57，主、读、常驻，A100 需 capabilities；`capabilities/bridge.ts:7–16,24–31`、`capabilities/session.ts:379–398`、B332–334|`query` 自然语言需求，非空至 1024；`type?` tool/skill/all，省略 all。两字段仅结构，无 description。|归能力发现，补字段；查获准项只给 kind/name/description/use，不等于执行或读取正文；测试禁用项、子调用、空查询及私有路由不泄露。|
|`Skill` G59–67，兼子、常驻、未列 hostedPermission；C22,46–57，B335–343，`capabilities/bridge.ts:33–38`|`skill` 已启用技能名；`args?` 字符串，能力路径只验类型，按名取正文，兜底也仅按名读。均无参数说明。|归技能加载；区分桥摘要“加载并调用”和实际返回正文，不能承诺 args 已执行。SDK 不走此宿主分支，有 capabilities 时拒子；测缺失、禁用、带参和无参。|
|`AskUserQuestion` G69–78，兼子、控制、常驻；C23–34；`engine/adapters/claude/session.ts:522`、`engine/adapters/acp/resources.ts:273`、`engine/adapters/codex/common/resources.ts:425`|`questions[]` 1–4 题，项含 `question` 题干、`header` 短标题、`multiSelect` 是否多选、`options[]` 2–4 项；每项 `label` 名称、`description` 选项说明、`preview?` 可省预览。字段无 description，名为 description 的输入不是提示词。|归交互提问，补字段和等待答复语义；SDK、Agy 原生不套桥 Schema。测桥卡片、单多选及取消，原生不重复注册，不把发卡当回答。|

## 3. 纪要、压缩、结果回查（R）

|工具、授权、位置|全部参数与实际约束|取舍及验证|
|---|---|---|
|`record_decision` P；G118–130 主、控制、常驻，A105 有 decisions 或 decisionStore；M34–37 包装 `notes/prompts.ts:46–57`|`text` 从对话提炼一条独立事实，只追加一句，禁替换和额外字段；`engine/host/decisions.ts:40–56`。|归纪要；保留字段，合并超限提醒来源；测多句拒绝、禁整理时 B369–375 不提示不可用工具。|
|`organize_decision` 非 P；G132–143 主、控制、延后，A106 需 decisions，B213–217,362–368 还依赖追加获准；M32、`notes/prompts.ts:59–73`|`action` 无字段说明，read 仅此键，organize 必带 `text` 整理后完整纪要；`engine/host/decisions.ts:58–84` 还要求本会话本轮读取快照。Schema 的 then 未禁止 read 带 text。|归纪要，拆整理原则与操作，补 action 两态；测跨轮、冲突、read 多字段失败后重读，禁追加不可绕过。|
|`request_compaction` P；G103–116 主、控制、常驻，A107 需 decisions 和回调；M25–29|无参；`engine/host/decisions.ts:86–93`、B377–385 受理后仍可能被挡，非已经压缩。|归压缩，保留结束本轮与安全点语义，合并 `notes/prompts.ts:22–23` 引用。测多参、子调用、受阻和真正完成分别记证。|
|`tool_result_search` 非 P；G145–155 兼子、读、延后，A108 需 recall，B359–361；`toolResults/recall.ts:13–26,45–64,87–125`|`id` 截短提示的编号；`find?` 逐行不区分大小写正则，`exclude?` 排除正则，`lines?` 原文行号范围，后三者至少一个，可组合，非只填 id。|归结果回查，保留四项；测跨归属、过期、超额、只给 id 和正常行段。112 行超额提示建议派子代理，改为按真实权限引用，禁委派不推荐。|

**覆盖差异**：G 103–116,221 起仅压缩可覆盖；`delegate/texts.ts:627–663` 解析 `delegate/tools.json`、来源与问题，M188–201、`delegate/schemaOverride.ts:144–180` 校验后套用，不合法退厂，`evolve/apply.ts:150–166` 另验写入。通用校验器能处理已有参数并不表示可增参或改五工具。P 只取有效 description 且关闭报告；A89–107 可用传入快照。迁移保留用户副本、来源和失败诊断；比较合法描述、未知工具、虚构参数和旧快照，核预览无写入，不把旧格式自动扩展到其他工具。

## 4. 隐私库（R，非 P）

G157–208、A109–113、B117–138,387–388：兼子、延后，桥目录受 vaultEnabled，实际需 vaultDeps 和有效策略。V=`vault/mcp.ts:99–135` 将共同安全提示拼入每项说明，拒绝未声明键，字段只有类型没有 description。归隐私库，保留共同禁索密规则，拆出逐字段说明；若请求卡工具不可用，不无条件推荐其名字。测试仅用合成条目。

|工具与证据|全部参数|取舍及验证|
|---|---|---|
|`vault_save` 写 V145–179|`title` 非空标题；`id?` 已有条目号，省略新建；`tags?[]` 追加标签，默认空；`types?[]` 追加类型，新建默认 note，更新默认不增；`note?` 非敏感正文，省略不提交；`params?` 默认空对象，动态键由有效类型定义，只接受已定义非敏感参数。|保留新增/更新及 pendingSecrets，不复制动态键表；测未知 id、敏感键、嵌套对象拒绝，检查保存卡。|
|`vault_search` 读 V107–109,180–185|`q` 用户检索词，`type?` 类型过滤，省略不传筛选值。|保留最多 20 条摘要和首条展示副作用；测空结果不展示。|
|`vault_get` 读 V186–191|`id` 从条目摘要取。|保留非敏感详情，核敏感项仅填写状态，错误编号拒绝。|
|`vault_request_secret` 控制 V75–99,192–213|`id` 既有条目；`keys[]` 该条目类型定义的敏感键名，去重且非空，不是值。|以用户在卡片补填为准，不沿用 G 的“提取”暗示。验普通键拒绝、拒绝/过期/完成；A 使用 immediate:false，待处理卡不等于已填。|

## 5. 管家绑定工具（R 条件分支，非 P）

H=`hub/roleTools.ts`。A144–161、B201–226,308–328：持久 SDK 角色通道替换普通定义，关闭技能、外部 MCP、账号发现；即使 `hub_context` 类别为 read，该通道统一登记 **主、常驻、write**，不能按普通 G 推断。H124–170 核工作区、双负责人、会话、任务版本、阶段、角色和来信；身份不能由模型传入。H26–47 构造嵌套说明、必填和共同隔离/落库回执。下表除 `?` 外均必填，归管家对应操作；保留共享工件与版本字段来源，不向普通主会话推广。工件 `artifact` 每次展开为 `{ref,digest}`：宿主登记编号而非路径、登记摘要原样引用；`wiring[]` 为实际接线，`requirement` 为基线需求版本（H33–38）。

|工具、角色、来源|参数路径、输入依据|取舍及验证|
|---|---|---|
|`hub_context` 双方且有 reader；H149,156–159，`hub/roleReader.ts:6–7,27–36`|`offset?` 默认 0，续页照抄同授权版本 nextOffset；`limit?` 每组页长默认 8。|保留只读、角色差异；空页不等于读完，游标失效重读。|
|`hub_baseline` 分析员 H61–78|`baseline.{goal,criteria[],scope[],simpleFix,singleModule,unchangedContract,rationale}` 分别为目标、验收点、范围、简单修复/单模块/契约未变三项证据判断、依据；`decisionChecks?[]` 无待核可省，项 `{key,reason,replacement}` 旧卡键、适用理由、新同类卡键或明确 null。|保留整份替换；验漏项、重复卡、旧答不当新授权。|
|`hub_ask` 双方 H79–88|`decision.{kind,question,options[]}` 取舍类别（behavior/data/cost/reduction/conflict）、问题背景、至少两个方案；项 `{id,label,effect}` 唯一标识、展示名、影响代价。|区别即时问答，保留原提案复审失效；验不接受代答。|
|`hub_expand` 双方 H89–91|`reason` 新范围或契约变化及原依据失效原因。|保留退回分析；验原基线与复审撤销。|
|`hub_propose` 架构师 H92|`artifact.{ref,digest}`、`wiring[]` 取登记契约及接线。|保留重提换版，旧许可不沿用。|
|`hub_review` 分析员 H93–97|`proposal.{version,requirement,artifact,wiring[]}` 照录所审契约版本、需求版本、工件 `{ref,digest}` 和原序接线；`pass` 覆盖判断、`reason` 依据或缺口。|保留复审非最终验收；验错版或工件不匹配。|
|`hub_submit` 架构师 H98–113|`delivery.{version,requirement,contract,commit,base,summary}` 交回次数加一、需求版本、契约版本（简单路径零）、登记提交、验证基线、实效限制；`delivery.evidence[]` 每验收点一项 `{criterion,wiring,environment,method,result,log}` 原条件、实际接线、环境、方法、pass/fail/untested、日志工件 `{ref,digest}`；`delivery.risks[]` 剩余风险、`delivery.choices[]` 技术选择，均可空但不省。|保留整份交付而非合并许可；验缺证、未测、退修递增。|
|`hub_accept` 分析员 H114–118|`version` 实际交付版，`pass` 逐点证据达标判断，`reason` 证据或退修缺项。|保留通过生成交付卡；验不能把契约版当交付版、未测不能据此报通过。|

**五工具变体**：H50–58,146–148、`hub/assignmentRuntime.ts:15,163–185` 仅 assignments 且 canImplement 时加入第 1 节委派单模五项。List 仍空，Start 仅 `type,description,prompt,mode?,skills?[]`，type 改非空文本而非普通角色枚举，去掉 cwd、account_id 和独立绑定；Append 仅 `session_id,message,mode?,task_id?`；Cancel `session_id,task_id`；Result `result_id,offset?`。复用说明、单独声明范围；核无授权不暴露、有授权也不能自选路由、版本失效不可重放。

## 6. 遗留、外部边界与复验

- `engine/resources/tools.ts:27–35,58` 的 Enter/ExitPlanMode、plan-mode、submit_plan、update_plan 等为退役过滤，不恢复说明或参数；保留旧快照拒绝测试。`engine/adapters/codex/pool.ts:36`、`engine/adapters/codex/common/resources.ts:240,411–422` 的 `cosyee_tool_output` 是 PostToolUse 内部钩子，只声明 object、无命名参数，标 app 可见，不迁为模型操作。客户端是否遵守标记待验。
- `engine/resources/catalog.ts:60–76`、`engine/adapters/pi/catalog.ts:5–13` 是原生名称/摘要，`engine/adapters/pi/tools.ts:7–48` 是显示归一化，不是参数定义。`capabilities/catalog.ts:77,94` 对有 Schema 定义做版本摘要，静态原生可为 null。外部 CLI、SDK 原生问答、第三方 MCP 的实际工具及参数随版本、授权和发现变化，未取得实例清单，不从转录或 UI 反推；只保留供应方、版本、注册名和可见性证据，动态隐私字段同样不固化。
- **后续复验方法**：固定同一会话、版本、角色、模式、能力与策略输入，分别保存脱敏的有效定义（递归比较 properties/items、required、条件、默认、描述）、P、驱动注册或 tools/list、可见性回执、调用拒绝/业务终态。先跑普通双开，再仅独立、只读、子调用、管家和撤权旧句柄；切换 SDK 与 Pi，改标题作不变对照。预览不得执行、发卡、消费通知或清未读。缺任一证据标未知，不用另一层补证。
- 本轮只核工作树，不读取用户覆盖内容、不启动服务、不做真实调用；未验证当前部署版本、各引擎对条件 Schema 的保真、真实注册/模型可见、撤权时序和上述业务案例。阶段三需明确覆盖兼容与缺名处理接口；展示摘要是否独立保留、桥 Skill 的 args 取舍、管家统一 write 分类是否调整待决，不通过迁文案改变行为。
