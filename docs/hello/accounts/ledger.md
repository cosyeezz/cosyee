---
paths:
  - web/src/ui/sidebar/AccountQuota.tsx
  - web/src/ui/ledger/
  - server/src/accounts/codebuddy.ts
  - server/src/checkin/
  - server/src/delegate/usage/codebuddyUsage.ts
---

## 概要

- 进度条：委派帧 `_meta.usage.quota` → `CodeBuddyUsageAdapter`/`noteQuota` → `GET /api/codebuddy-accounts` 的 `quota` → `CodeBuddyQuotaView`/`QuotaBoard`；积分组来自 WorkBuddy `get-user-resource-summary` → `CheckinService.getBalanceSnapshot` → `credits` → `creditWindows`/`creditBriefWindow`。
- 积分明细：委派 `usage_update` 的 `cost.amount`/`_meta.usage.credit(s)` → `CodeBuddyUsageAdapter` 写 `CachePoint.credits` → `recordDelegateUsage`/`ledger.windows` → `GET /api/ledger/windows` → `WindowRow`/`BreakdownTable`。仅委派入账，主代理经网关按 Claude 记、无 credits。
- 金额：`CODEBUDDY_CNY_PER_CREDIT`（¥0.05/积分）→ `formatCodeBuddyCny`/`cny` → 账本「N 积分 ≈ ¥x」、卡片与总览。

## 踩坑

- 账号进度条重启后消失 → 观测只在内存，且旧逻辑要求帧带 messageId → 持久化 + 启动读回 + transcript 回填（3b8f779）。
- 模型额度耗尽后卡片没有该模型 → 只有成功用量帧才记观测 → 6004 按模型分池、解析中文重置时刻并记 100% 观测（aa997d8）。
- 积分条不出现 → 旧接口无 `CreditGroups` 或组 `total=0`（余额与金额仍显示）；无 `credits`（未登录/接口一直失败）时整块显示「暂无积分信息」（8e44f08）。
- 账本无积分明细 → 仅 `cost.amount`/`credit>0` 才记，免费模型 `credit:0`、`original_credit` 不计；无额度快照就没有窗口（8e44f08）。带积分委派一度被当成 Kiro（4c58362）。

## 关键变更

- 缺 `reset_at` 时账本按北京日零点兜底切窗（8e44f08），真实重置以 `reset_at` 为准。
- 金额仅按加购价折算，不代表实付（免费积分实付为 0），不折美元（8e44f08）。
