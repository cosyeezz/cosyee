---
paths:
  - server/src/evolve/proposals.ts
  - server/src/evolve/service.ts
  - server/src/evolve/skill.ts
  - server/src/http.ts
  - shared/src/evolve.ts
---

## 概要

- 待审批卡片：evolve 会话提交，用户在面板逐条处理，结论发回原会话。存 `<dataHome>/evolve/proposals.json`（`{version:1, proposals}`，临时文件 + rename 原子写），实现在 `proposals.ts` 的 `ProposalStore`，由 `EvolveService.proposals` 持有；类型 `EvolveProposal` / `ProposalItem` / `ProposalDecision` / `PROPOSAL_VERDICTS` 在 `shared/src/evolve.ts`。
- 卡片字段：id、createdAt、sessionId、target、summary（1-3 行，每行 ≤200 字）、items（id、title、evidence{diff,rules,migration,rendered}、verdict）、issueIds、status（pending / resolved）、decisions、resolvedAt。结论五种：adopt 采纳、adopt_modified 修改后采纳、watch 观察中、to_code 转代码层、reject 拒绝。
- CLI：`cosyee-evolve propose --file <card.json>`，sessionId 取 `COSYEE_SESSION_ID`（缺失报错），输出卡片 id。
- HTTP：`GET /api/evolve/proposals[?status=]`、`POST /api/evolve/proposals`（二者在 `AGENT_EXACT_ROUTES`，agent token 可调）、`POST /api/evolve/proposals/<id>/decide`（只面板，body `{decisions:[{itemId,verdict,note?}]}`，须覆盖全部条目，卡片只能处理一次）。
- decide 后 `deliverSessionMessage({source:'system', mode:'next', msgId:decisionMsgId(卡片id)})` 把 `renderDecisionMessage` 的固定模板文本发回 sessionId；会话已关闭时 Manager 按磁盘 cwd 续接。投递失败不回滚处理结果，响应里 `delivered` 为 ok / not_found / bad_cwd / error。
- 审批钩子：`EvolveService` 构造时 `setApprovalHook`（close 时复位）= 卡片存在 + resolved + target 一致 + 至少一条采纳 / 修改后采纳；apply 改 `@userskill/*` 原件带 `proposalId` 即据此放行。
- 面板刷新：创建与处理后复用 `{t:'evolve', summary}` 广播（没有单独的卡片事件）；面板需重新 GET 列表。

## 踩坑

- `deliverSessionMessage` 的 msgId 必须是 UUID（`requireMsgId`），所以用卡片 id 的 sha256 派生 UUID，同时让重复 decide 投递幂等。
- 生成的 CLI 脚本在 skill.ts 的模板字符串里，换行要写 `\n`，单个 `\n` 会让生成脚本语法错误。

## 关键变更

- 会话内直接批准的旧流程不动；卡片只是自装 skill 原件改动的唯一审批凭证。
