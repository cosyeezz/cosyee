# Cosyee Usage Service 独立开发启动提示词

> 现状：本文为历史离线开发启动提示词。`server/src/usageService/` 现已落地并由 `server/src/autoUsageBooks.ts` 作为唯一正式用量账本默认启用（详见 [usage-service.md](../hello/engine/usage-service.md)）。

复制以下整段到用户自行创建的开发会话。

```text
你负责 Cosyee Usage Service 的独立离线开发。先核对现状，提交设计与验收方案供用户确认，批准后再实施。主开发的可行性评估只确认可以并行。用户确认方向，常规参数由你根据实测选择。

一、先读材料

工作区 F:/Cosyee。先读 docs/architecture/README.md、handoff-current.md、design-system-prompt.md、usage-and-context.md、storage.md、observability.md。遵循定稿及时落档的规则。设计、授权、实测与待集成分别记录。

参考根 G:/cosyee-tmp-dual-bridge-38c9a39d/integration/
接口及守卫说明 cosyee-capability-delivery-5IBn5G/phase3-interfaces.md
只读源码凭证 cosyee-snapshot-22SuaO/verified.json
Storage v1 只读交付 cosyee-snapshot-tGOQNd/interface-v1/README.md、index.ts、SHA256SUMS
源码 3010 项 b6b0dd81e1a8c27c550a6e1ef3b5b5b92f27042b1eba0523663ba9e70971c4c6
依赖 35935 项 30113fc3cbf1f35e25368477a24b38e8158c3a2f24a7556721be3f6c415b9c3d
Storage 清单 20 项 f80695ec1a1c4ba8f18e23e8100e7817bd3c523f3efe5a581ab6649bbbed410e

Storage 第二次交付 1b3e77ec 隔离功能通过、性能未通过。继续按上述冻结接口离线并行，禁止叠加完整候选补丁。新增 initializeTasks 等能力先核对实际版本，不可用时以模拟边界和待协调项明确标记。不得据此合入、迁移或切换服务。

在授权范围内按接口说明用固定复制器 cap-snapshot-b6b0dd81.cjs 和 cosyee-cap-evidence-b032CU 建独立物理副本，逐项核版。不要叠加其他候选或补丁。在新副本先通过 cap-entry-contracts.cjs 的 mailbox、bindings、dual、agentGate、capability、prompt 六组守卫入口核对基线，历史记录为 253 过、0 败、1 条件跳过。仅将核验后的 Storage 材料复制到自有副本 server/src/storage/v1，按 README 在该目录验证 run.cjs 的 types、core、all。不得在材料目录运行。验证新增 Worker、临时库、文件及回环也处于守卫范围，禁止裸跑。

二、目标与首交

所有模型调用共用同一计量依据。以可核实的单次实际请求为基础，做到字段全面、计费可解释、统计可复算，采集不能拖慢交互。首交版本化请求和不可变计量事件契约、各来源字段能力矩阵、归一化和修正规则、价格版本、临时库仓储、可替换查询、模拟数据及共用详情页方案。先给示例和契约测试，使其他模块能并行。建议业务代码放 server/src/usageService/，UI 独立隔离。共享路径先协调。

三、身份和计量

区分逻辑调用、尝试、requestId、带命名范围的提供方请求键、不可变 eventId 和跨库消息 ID。本地合成键注明来源。记录实际执行 Session、父任务、轮次、操作、机器、账号、引擎、用途、配置与实际模型、推理强度、服务等级、状态、失败、取消、重试及来源粒度。无独立 Session 的辅助或决策请求保留实际执行来源和关联，禁止凭父会话推断归属。

记录总输入、普通输入、缓存读取、按 TTL 写入、未命中、输出、推理、多模态、积分和可用的费用依据。按字段区分实报、精确推导、分摊、估算及未知。按协议确认包含关系，避免重复减缓存或重复收取推理费。命中率按同口径总读量除以总输入。保留脱敏原报数值、单位、归一公式与版本。禁存请求正文、思考正文、完整响应、密钥或原始敏感日志。

区分排队、准备、发送、首响应、首思考、首个非空顶层文本、结束、收到计量、提交及查询可见，记录总耗时、速度、最大流式间隔、观测位置及可用性。请求、工具、轮次分别计时，宿主首字不能冒充供应商首 Token。

核对 Claude 协议帧及 collector、Codex last/total 和迟到通知、Pi message_end、Agy、CodeBuddy、DSH、Kiro，覆盖主子、辅助翻译、标题、关键词、邮件与决策。差额仅作对账，轮级合计不能伪造成逐请求精确值。实际多题一次决策传输只记一次，本地 BM25 不产生模型请求。

四、计费和归属

核对 shared/src/pricing.ts 的 requestCost，覆盖模型档位、缓存、fast、地区和有效期。金额用可复算的精度与舍入规则，保留请求时点不可变价格版本、币种、明细和公式。缺价提醒，不当免费。实报金额、按表估算、credits、官方额度与耗尽推算分列，同一请求不重复累计。

只归实际执行 Session。主 Session 自身不含子消费，展示子代理数、每个 Session 和任务消耗、分模型金额、主子去重总额。工具调用不得重复收费。旧 recordDelegateUsage 可能记父 Session，须核实可信映射。Runtime usages 随 Fork 复制、回退裁剪，均不产生新消费或冲销。

五、持久化和修正

使用临时 usage 库与 Storage v1 TaskQueue。原始计量快速持久化，确认提交后受理，每库一个后台消费者，提交唤醒、休眠、定时兜底、重启恢复。批次事务外做纯计算，事务内完成版本核对、明细和汇总差额、暂存清理、凭据更新。队列按 business、事件 ID、摘要去重，不替代请求版本规则。

更正用新 eventId 指向旧 requestId，设计可信来源、版本、粒度和冲突优先级。允许实报下修或替换估算。同一请求多事件同批、乱序、重放、并发时不得按过期预读更新。未知提交查 receipt/lookup。不确定归属或证据冲突保留待核。stageEvent 和 reconcileEvent 不提供转发器，跨库送达只做受控模拟，待原所有者确认唯一发送方。不得用可丢样的 Metrics 记录消费。

单条结构化明细保留 90 天，长期按期汇总。测试清理后的迟到修正、重放、去重水位与无法精确回补的处理。旧 LedgerStore 现为单写者，旧明细保留 180 天。提交迁移、对账、备份、回退及防双写建议，不实施真实迁移。

六、请求记录与共用详情页

账号 UsageOverview/LedgerPanel 和会话 ContextPanel/UsageSection 共用详情页，入口预置不同筛选。提供按时间、模型、账号、执行 Session 和任务筛选的分页查询、单笔详情、原报与标准值对照、计算公式、价格版本、耗时、异常及缺价、脱敏 JSON 导出。展示统计更新时间和积压。账号官方额度、历史上下文和自身费用清楚区分。查询、详情、导出均按实际机器、账号、会话范围重新鉴权。先交 UI 方案，获批后用合成数据验证隔离界面及交互。

七、验证与边界

使用 mockStore、真实临时 SQLite 及合成 CLI、回环接口，参考 Storage tasks.test.ts、ledger/collect/collect.test.ts、ledger/store.test.ts、delegateUsage、sessionUsage、pricing、决策 wire 和面板测试。覆盖同 ID 异载荷、迟到下修、缺价、价格变更、过载、崩溃、重开、未确认提交、源未清理、主子归属、Fork、回退、留存、脱敏及越权。逐项列未确认数、复算差异及漏报风险。

同机同版同负载交错比较关闭、空实现、持久摄取加后台汇总，叠加观测、详情查询、导出和存储维护。分列冷、热、故障恢复。报告规模、预热、样本、p50/p95/p99、最长停顿、首字、渲染、流式间隔、积压、受理到可见延迟及 CPU/RSS/I/O。目标交互实时、当前统计约 1 秒、全局约 3 秒，超时可见。阈值按方案和实测核定。真实账单、官方 CLI、跨机、物理掉电和长稳未测必须单列。

不修改主仓、参考版、其他副本、Storage v1、旧账本、共享 DTO、宿主、Runtime、Driver、回执、HTTP/WS、server.ts、既有 UI 接线或冻结路径。不得接真实账号、用户文件、模型、服务或生产数据。接口缺口列原哈希、符号、归属、兼容增量、验证和回退，待共同确认。原双引擎独验未通过。禁止自行合入、切库、切服。

八、交付与协作

先报方案，获批后实施。首交接口与示例、验证入口、文件归属、可并行范围。最终交付独立副本、知识文档、清单及摘要、正逆补丁验证、独立复核、性能与故障证据、失败跳过未测项及正式集成条件。定稿及时落档。首次接口交付与最终结论按用户授权回传当前架构会话，交接后先确认实际接收方，不默认发送到旧会话。
```
