# 第三阶段离线候选与接口差异

基线 b6b0dd81，所有提议均未接线。共享 v1 只考虑可选字段，旧读者忽略，不改变原有默认行为。以下分别列出建议、责任人、失败验证及回退。正式分配表版本、写入权及变更冻结路径需双方另行确认。

|目标|建议与归属|失败验证和回退|
|---|---|---|
|SessionEngines、Runtime Store、账号库和协作库|各所有者提供只读版本和来源标识。管理节点以旧绑定版本、交接 ID、目标确认作为切换条件。迁移方先备份再单写切换|故障注入和过期确认，回到原单写者与备份。不保证跨库原子性|
|SessionMessenger.send、DelegateJobs、applicationQueue|协作宿主审定 messageId 在追加、尝试、任务和轮次中的关联，指定唯一发送方。旧调用无关联信息时保持原行为|出队未标记、孤儿 job、双队列及重启仅报告待核。保留原队列，不重复 send|
|EngineSession、deliveryReceipts|驱动提供独立的入箱、处理、原生确认、终态证据及范围，宿主负责撤回、重发和跨库恢复|reserved、确认冲突和 CLI 退出保留未知，回到旧回执读取，禁止推断模型执行|
|ToolDefinition、hosted、appResources、appTools、Capability 目录|宿主审定五新名、mainOnly、权限映射、策略版本、单轮授权、首轮技能及角色可见性。旧别名仅经可信兼容映射。驱动逐一证实原生委派禁用|计划、撤权、过期句柄、子会话绕行失败测试。保留旧工具全集，不热替换活动会话|
|systemPrompt、ResolvedResources|提示服务给出组装标识和片段摘要，驱动另报投递确认与可见性。第六阶段定正文授权、脱敏和留存，第七阶段验收|无回执保持未知，回退现有组装，不重启。禁真实正文和密钥进入日志|
|Manager、HTTP、界面|架构侧接入只读子会话投影、权限和通知时机，不提供子会话独立控制入口|验证用户写入被拒、压缩暂存及空闲唤醒。保留旧入口|

## 基线文件摘要

- shared/src/engine/contract.ts  df2fe1c42a119eb60db80f969d1721483edebdf35a571c2b2562d244108cd8b7
- server/src/engine/contract.ts  2efdbd002265aa323dc90032ac1527ccef7de229c68886fff0976bd395202dec
- server/src/engine/sessionEngines.ts  f5a8508a3472641a3133e2a1b092b9a24bd396fbfd2f64202fd5b0fdfffb12c6
- server/src/engine/runtime/store.ts  e1810cf011e576d50ac785135e900ac22e95cc02199cddaa6cc5c165d5df82b2
- server/src/accounts/database.ts  710a35dc9e200154fdf0e0deb38630493b41a7dddeb3ef218cc4b243eb8778ca
- server/src/collab/db.ts  3e133cdf4e9a93dd622df86d6a25be05e5dd024d15ecd9c04aab08700418d1c6
- server/src/collab/mailbox.ts  ec0b48e995c80232745b3a52a1568782b92ad373028927c00771d319bf36f28e
- server/src/collab/sessionMsg.ts  707bb2f35712aaff7ae4d037f86654c27cafda09c49f2d891a1af81b0fdab830
- server/src/delegate/jobs.ts  9bf941bdc7976a9a459c96e98168f3f2e5c97a1159ce4a6e880769ef7eb0ee21
- server/src/engine/host/applicationQueue.ts  80879ac73e56eea9245eae0425c346078db106bb6ca332124401888676731211
- server/src/engine/runtime/deliveryReceipts.ts  4d9159aa394da6097674c0dd1532894fc08bac9905944b2f83e758543d813bc4
- server/src/engine/tools/session.ts  db1024d4081f9321778f5be98befd7ecbd539b191866972fe654d74ada79d91d
- server/src/engine/tools/hosted.ts  0ce0c10754f596f14c5f0c5da00dd68d23133b25f3eb81367e75d0ae2bdc393c
- server/src/engine/host/appResources.ts  5a56bbfddd2381bf802bdcde78c62bdd39e2347d62877a1391bd8efd809ba9a1
- server/src/engine/host/appTools.ts  e533fc5b16764737cf5825de19b65f1e262f5603be0630944c6b832ae4f03cd4
- server/src/capabilities/catalog.ts  6361bb532d1a2653ff77247ef4d15df7fa493dfab69cfa10adbbb84b8c5f68ba
- server/src/systemPrompt/assemble.ts  56adc7cd8527b7ed5d5433c2655bea6ef49b3e124e31afd40300eb13efef26da
- server/src/claude/manager.ts  d28ef54e6d4da70ad8d3ca89a5e754d196044a221925cd3f3d7f1fef1b6fdade
- server/src/http.ts  45371b5d1013600439d0ed7e841d3f2fa7c90b663da2ad94d86dced0b9558637

## 02760a84 的独立静态复核

主开发1对请求 37c03b8a-1390-4f6f-bdf6-fe1065603434 的结论仅允许带问题进入统一集成设计评审。未批准合入和正式写权。若要求离线契约零阻塞，须先复验前三项。以下行号指原候选 server/src 下文件。

|静态发现|复验或协商要求|
|---|---|
|systemPrompt/phase3.ts 160–166、226–227 授权变更与项目切换同时发生可能绕过绑定检查|组合验证续用拒绝、撤权和静态前缀稳定性|
|delegate/phase3-jobs.ts 121–158、265–276 消息可错误归入其他尝试，旧记录自洽不足以证明目标身份|核对跨任务、尝试、轮次和可信旧映射，非追加消息须明确来源|
|session/index.ts 122–132、169–187 异步汇总可能漏掉新交接|检查 pending 与 cwd、model，原生环境唯一归属另议|
|delegate/phase3-tools.ts 93–100、135–156、195–220 旧续聊参数和前台模式未完全兼容|保留旧入口，明确拒绝不支持的组合，禁止静默改异步。正式权限、注册与原生工具禁用待宿主验收|
|collab/mailbox.ts 206–215、380–406 与 collab/sessionMsg.ts 297–318 存在重启复投窗口，collab/db.ts 397–408 同 ID 异载荷可能误判重复|由原写者验证持久凭证与冲突，执行未知继续待核，不增设投递者|
|storage/index.ts 36–71、79–86、103–136 仅证明夹具行为|跨进程写权、断电一致性、追加责任、孤儿回收与跨库恢复待协调|

评审人核对了 29 项增量及补丁 d226658d，未重算全依赖、执行测试或重放。旧包 cosyee-phase3-X9lPHi 的 15 组运行记录显示守卫 253 通过、dual 条件跳过 1，新增 78 通过，服务端类型检查通过。旧记录不能证明上述反例已排除。新包另附失败及修复后记录。

仍未覆盖真实用户及回执、正文留存授权、跨机、真实账号和 CLI、模型缓存、UI 与生产回退。Claude 中断、Codex 确认与通知、分支和性能限制沿用原结论。

## 54151d4f 复核与旧入口兼容

主开发1只读复核确认前三项直接反例均已修复，Delegate 和 Session 原项关闭。Prompt 拒绝预览后丢失绑定另行退修。旧通知还须验证结果编号，拒绝打开旧结构时应保留原结构。Session 只保证返回时复核，未保证异步读取期间没有短暂的 begin → fail。若需后者须另定交接序号。正式导入、持久投递与写权仍未开放。

下表对应 delegate/jobs.ts 2050–2054、2082–2086、2115–2121、2197 与 delegate/phase3-tools.ts 93–100。旧入口继续保留。无映射的请求不得静默丢参数、默认转后台或通过其他别名绕过授权。

|旧 delegate 参数|隔离映射|正式接入要求|
|---|---|---|
|新建 agent、description、prompt、account_id、cwd、skills|通过参数校验后映射 AgentStart|逐驱动核对账号、技能和当轮授权|
|续聊 conversation_id、description、prompt|可信会话映射后由 AgentAppend 追加 prompt，description 不作为消息|确认原会话与任务归属|
|续聊额外指定 agent 或 skills|不映射|保留旧入口的角色解析与未建立后端会话时的技能处理|
|run_in_background，包括 false|不映射|前台等待保留旧入口语义|
|no_auto_skills|不映射|保留旧入口技能策略|
