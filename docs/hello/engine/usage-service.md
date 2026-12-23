---
paths:
  - server/src/usageService/
  - server/src/autoUsageBooks.ts
  - web/src/usageService/
  - docs/usage/
---
## 概要

现行装配仍由 usageV2 控制：关闭时只用旧账；开启后通过 openOfficialUsageHost 写新账，已有旧账时先双写读旧，手动核对切换后以新账为准，按实际执行身份在独立汇总库撤旧补新。Queries 按调用重新授权，汇总只累计 request，turn 与 reconciliation 仅对账。UsageView 账号与会话共用，通过 httpPort 调用宿主的用量接口。入口在工具箱（`web/src/ui/toolbox/ServiceTools.tsx`）：status 的 failure 为「初始化失败」时停用面板，其他失败保留数据并提示可能不完整。范围最长 730 天，请求明细只留近 90 天，选更长范围时页面说明只有汇总。切换见[用量账本](../accounts/ledger.md)。

维护默认关闭。冷批仅模拟；源终局协议 sourcefinal.ts 仅验证单条命令绑定、正负决定互斥与重开对账，未接 Ledger。待接线入口 autoUsageBooks.ts 的 openAutoUsageBooks 仅使用新账本，启动时由 migration.ts 后台只读迁入旧账，按请求号防重。核对请求和额度快照无缺笔后才写 verified 标记；中断或失败下次重试，历史标记未核对时重新扫描。接口、限制和测试见 [用量服务说明](../../usage/README.md)。

## 踩坑

- 受理事务写暂存行和摘要，消费者核验后同事务落账并删除暂存。启动完成前拒绝受理；受理围栏依赖队列一次 FULL 写两条 INSERT，改变写入形状或操作身份前须验证重放兼容性。
- 受理批次按条数和字节预算拆分，最多百笔共享 FULL 写；冲突回滚后按原顺序拆小重试。等待不代表持久化。
- admission 按 rowid 追加，六位前缀索引只筛候选，所有查询仍须匹配完整摘要。唯一写入口 fenceSql 在写事务中找原行，按归属与版本更新；同批出现相同请求时须逐笔执行，不能在同一 SELECT 中预读旧版本。预留 WAL 的写连接使用 16 MiB 建议缓存、每 96 次提交尝试 PASSIVE。
- 宿主权限变动必须更换 revision 使旧游标失效。查询最后一次读后还会复验明细或汇总桶的实际授权、监控权限及导出权。汇总复验暂存各授权桶键，内存随基数增长。
- 仅实际与配置模型名允许尾缀 `[1m]`。迁入按后端和旧账本请求 ID 标识请求；跨账号多条授权命中、未采集、过期、拒绝均不得猜测关联。
- 过期后的高版本修正只登记 `expired-correction` 待核，不复活明细、不自动改长期总额。committed 表示持久受理，非修正已生效。
- 不要把观测当计量源。可信宿主只转交 `{snapshot:()=>queries.snapshot()}`，不把整个 Queries 暴露给观测。实例阶段积压是 queuePending + dead + summaryPending，archiveBacklog 单列。restricted/unavailable 无数值，不补零；complete 不能证明上游无漏报。
