---
paths:
  - shared/src/keepLogin.ts
  - server/src/browser/keepLogin.ts
  - server/src/browser/keepLoginRules.ts
  - server/src/browser/keepLoginPage.ts
  - server/src/browser/profileMatch.ts
  - web/src/core/api.ts
  - web/src/ui/login/loginClient.ts
---

## 概要

- **共享协议**（`shared/src/keepLogin.ts`）：定义统一登录态 `KeepLoginItem`（`status: 'in'|'out'|'unknown'|'mismatch'|'error'`、`conflictDetails`、毫秒级 `attemptAt`/`confirmedAt`/`cooldownUntil`/`nextAt`、规则来源与版本 `ruleSource`/`ruleVersion`、局部更新 `KeepLoginInput`）及结构化站点规则类型 `KeepLoginRuleSpec`、`KeepLoginRuleVersion`（含 `mergedParents`）、`KeepLoginRuleHistoryResponse`、`KeepLoginRuleProposeResponse`。
- **只读判定与规则引擎**（`server/src/browser/keepLoginRules.ts`、`server/src/browser/keepLoginPage.ts`）：`settledPage` 仅从导航/页头可见控件提取当前身份信号，不读 Cookie、表单密文或正文任意邮箱；`evaluateWithRule` 常规检查零模型调用，禁止公开主页或跨子域误判；`validateRuleSpec` 强制字段白名单、精确主机、安全正则（防 ReDoS）与禁硬编码邮箱；`resolveSiteRule` 解析用户 > 内置 > 通用规则并输出 `fallbackSource` 及多头分叉收敛（`mergedParents`）；`buildSanitizedEvidence` 与 `buildFixedSimulatedSamples` 确保规则回归仅使用服务端脱敏证据与固定四分支安全模拟样例。
- **统一检查与调度服务**（`server/src/browser/keepLogin.ts`）：`KeepLoginService` 通过隐私库 `LoginStoreLike` 读写账号行、分组、迁移报告与规则，彻底移除旧自动登录、凭据选择与 Cookie 倒计时；冲突优先于缺失本机映射并透出 `conflictDetails`；旧数据迁移完成前暂停自动调度，手动检查和人工登录观察仍可用，快照离线复核期间同时阻止调度与检查；排队检查发起前复核绑定与规则修订；24 小时确认到期自动广播 `browser.login.changed`；`verifyId` 强校验当前候选 `candidateUserId`；`rulePropose` 接收 `{expected,marker,parent}`，仅用户主动请求时经服务端模型路由生成结构化建议（零私密原文），失败时仅保留本机内存草稿，锁定立即清除，成功自动生效；`ruleRollback` 支持 `merge: true` 合并分叉并做四分支回归校验；`proposeRuleForAgent` 供主会话复用同一非敏感入口。
- **AI 身份推荐**（`server/src/browser/profileMatch.ts`）：`resolveProfilesForUrl` 直接消费服务端 `KeepLoginService` 统一结果，仅推荐 24 小时内自动核验一致且无冲突/分叉/冷却的唯一身份；手动确认不作为 AI 自动选用依据。
- **路由与客户端**（`server/src/http.ts`、`server/src/server.ts`、`web/src/core/api.ts`、`web/src/ui/login/loginClient.ts`）：提供 `POST /api/browser/keep-login/action`、`GET /api/browser/keep-login/migration`（仅返回统计、来源、站点、身份与原因）、`POST /api/browser/agent/login-rules/propose` 与 `POST /api/vault/snapshots`（同源会话鉴权转调 `snapshotService.request`）；移除旧 `/login` 与 `/credentials-candidates` 路由；`LoginClient` 保留 `list/groups/saveGroups/check/upsert/subscribe` 并新增 `action`，`api.ts` 新增 `keepLoginAction`、`keepLoginMigration`、`vaultSnapshots`。

- 人工登录 `open` 按账号登记 15 分钟观察。合并 1.5 秒内及在途的标签通知，排除辅助页；观察期间每 3 秒读取当前目标页头身份信号，不依赖标签栏元数据变化，页面首次未加载完成或同网址 SPA 登录完成后都能重新判定。按目标、网址、文档开始时间和页头身份信号去重。未确认时仅在变化后重试，从 5 秒开始指数退避，每次人工登录最多自动核验 5 次。主动再查仍受冷却、接管和绑定检查约束。成功、手动确认、暂停、换绑、锁库和停服均清理失效任务，通过取消信号阻止迟到结果写入。

## 踩坑

- POST /api/vault/snapshots 同时校验同源界面会话和当前请求的隐私解锁状态。服务端再次检查锁定状态，恢复完成前需在本次离线复核中成功读取差异。
- `KeepLoginService.checkNow` 的前置校验通过返回 rejected Promise 而非同步抛出，保证调用方统一按异步错误处理并保留同账号 `inFlight` 去重。
- `onProfileDeleted` 只能调用 `keepLogin.removeProfile` 清本机映射，绝不修改共享隐私条目里的逻辑绑定。

## 关键变更

- 全面切换为隐私库 `loginStore` 驱动的只读登录态判定、受保护规则版本（服务端模型建议 + 脱敏回归 + 分叉合并）、迁移报告暴露与快照恢复联动门禁，彻底下线自动登录与 Cookie 续期逻辑。
