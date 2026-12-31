---
paths:
  - shared/src/pricing.ts
  - server/src/pricing.ts
  - web/src/ui/sidebar/AccountQuota.tsx
  - web/src/ui/ledger/
  - web/src/usageService/
  - web/src/ui/toolbox/ServiceTools.tsx
  - web/src/ui/observability/HealthPanel.tsx
  - server/src/accounts/codebuddy.ts
  - server/src/checkin/
  - server/src/engine/adapters/codebuddy/requestUsage.ts
  - server/src/ledger/service.ts
  - server/src/autoUsageBooks.ts
  - server/src/usageService/
---

## 概要

- `MAIN_ENGINES.ledger` 分开声明账本计费来源、委派请求编号作用域、旧采集缺失量和积分单位。先确认账号存在再查计费；Codex 缺写缓存只在估价时按零并保留警告，Pi 缺推理量，Kiro CLI 仅报积分时各 token 量未知。CodeBuddy 积分单列，不按账号族推断。

- `openAutoUsageBooks`（`server/src/autoUsageBooks.ts`）管理总用量账本：实时用量始终只写新账本（`usage-v2`），不再有旧账本写入或开关；旧账本文件 `usage-ledger.sqlite` 保留并仅作只读，服务启动后在后台自动导入，失败可重试。新账本打不开时报「用量账本不可用」，不影响启动与对话，也不回写旧账本或补记。
- `useServiceTools` 独立查询 `usage-v2`、`observability` 的 status，在工具箱展示「用量」「系统健康」。总用量的明细优先沿用选中账号，否则取当前会话账号；`httpPort` 查询新账本。健康面板可见时每 5 秒刷新概览和最近告警，支持确认及静音一小时。

- 模型价格表：共享层 `BUILTIN_PRICES` 保留历史型号，`modelKey` 归一别名，服务端定期抓取 Claude 官方价合并。GPT 的 30 分钟 / 12 小时写价近似映射到 `write5m` / `write1h`，未列写价时按输入价。设有长上下文档的 GPT 输入含缓存读写超过 272,000 token 时，整次请求按长档计费。

- 进度条：委派帧 `_meta.usage.quota` → `CodeBuddyUsageAdapter`/`noteQuota` → `GET /api/codebuddy-accounts` 的 `quota` → `CodeBuddyQuotaView`/`QuotaBoard`；积分组来自 WorkBuddy `get-user-resource-summary` → `CheckinService.getBalanceSnapshot` → `credits` → `creditWindows`/`creditBriefWindow`。
- 积分明细：委派 `usage_update` 的 `cost.amount`/`_meta.usage.credit(s)` → `CodeBuddyUsageAdapter` 写 `CachePoint.credits` → `recordDelegateUsage`/`ledger.windows` → `GET /api/ledger/windows` → `WindowRow`/`BreakdownTable`。仅委派入账，主代理经网关按 Claude 记、无 credits。
- 金额：`CODEBUDDY_CNY_PER_CREDIT`（¥0.05/积分）→ `formatCodeBuddyCny`/`cny` → 账本「N 积分 ≈ ¥x」、卡片与总览。

- WorkBuddy 自动签到由统一调度器串行唤醒。北京时间 08:00–10:00 内随机开始，发出请求后按账号间隔重排，午夜后按新的一天重新规划。

## 踩坑

- 总用量切账期后被旧刷新结果或错误覆盖：`UsageOverview` 将刷新、重试、迁移完成统一为递增 `revision`，和 `range` 共用一个 effect，清理后旧回调失效。预选账号、树选和构成下钻的账号/模型在新账期缺失时，`withPinned` 只为导航和缺失节点补零值路径，标题与高亮不回退「全部」；原始汇总和构成不变，切回优先用当期真实节点。额度窗口跟账号走，不按统计范围清零。

- 账号进度条重启后消失 → 观测只在内存，且旧逻辑要求帧带 messageId → 持久化 + 启动读回 + transcript 回填（3b8f779）。
- 模型额度耗尽后卡片没有该模型 → 只有成功用量帧才记观测 → 6004 按模型分池、解析中文重置时刻并记 100% 观测（aa997d8）。
- 积分条不出现 → 旧接口无 `CreditGroups` 或组 `total=0`（余额与金额仍显示）；无 `credits`（未登录/接口一直失败）时整块显示「暂无积分信息」（8e44f08）。
- 总用量「全部」请求卡把 CodeBuddy 积分与 Kiro credits 相加并统一写成「credits」→ `overviewModel.creditSplit` 按后端拆开，CodeBuddy 写「积分 ≈ ¥」、Kiro 写 credits。
- 总用量 CodeBuddy 等效花费开始记积分后骤降为 $0 → summary 对积分请求强制记 0；改为模型有定价就照价折算，无定价记 0 且不算未计价。
- 账本无积分明细 → 仅 `cost.amount`/`credit>0` 才记，免费模型 `credit:0`、`original_credit` 不计；无额度快照就没有窗口（8e44f08）。带积分委派一度被当成 Kiro（4c58362）。

## 关键变更

- 缺 `reset_at` 时账本按北京日零点兜底切窗（8e44f08），真实重置以 `reset_at` 为准。
- 金额仅按加购价折算，不代表实付（免费积分实付为 0），不折美元（8e44f08）。
- 总用量面板（`ledger.summary`）的花费是按价格表折算的等效花费，积分请求也照价折算；额度窗口（`windows.ts`）仍按实际计费口径，积分请求不折美元，两处口径有意不同。
