---
paths:
  - server/src/evolve/skillChecks.ts
  - server/src/evolve/skillOpt.ts
  - server/src/evolve/triggerEval.ts
  - server/src/evolve/upstream.ts
  - server/src/evolve/upstream/
  - server/src/evolve/assets/SKILL.md
  - server/src/evolve/skill.ts
  - server/src/evolve/service.ts
  - server/src/http.ts
  - server/src/workspaces.ts
  - server/src/sessions.ts
  - server/src/claude/manager.ts
  - server/scripts/bundle.mjs
---

## 概要

Skill 优化五阶段（`struct` → `cases` → `effect` → `improve` → `trigger`）以收录的官方 `skill-creator` 为上游方法论层、`evolve/assets/SKILL.md` 第十一节为薄适配层、服务端做状态持久化与程序化检查。

- **上游层（`upstream.ts`）**：`server/src/evolve/upstream/skill-creator/` 原样收录官方 `anthropics/skills`（基线 `b0cbd3d`）及同级 `meta.json`，打包脚本拷到 `<out>/skill-assets/upstream/`。运行时优先 `<dataHome>/evolve/upstream/skill-creator/`，不存在或契约无效回退到出厂层。每日定时、`GET /api/evolve/upstream`（距上次超 24h 后台触发）与 `POST /api/evolve/upstream/check` 检查更新；校验必需文件、frontmatter `name: skill-creator` 与适配层引用章节标题，通过则原子替换，不通过保留旧版并上报 `sys.upstream_invalid`（网络失败不报）。测试环境由 `COSYEE_NO_UPSTREAM_FETCH=1` 禁网。
- **程序结构检查（`skillChecks.ts`）**：`runSkillChecks` 产出 9 项 `by: 'program'` 检查（name 格式、description 非空且 ≤1024 无 XML、SKILL.md 正文 ≤500 行、引用只深一层、超 100 行引用带目录、路径正斜杠、脚本在 `scripts/`、MCP 全名启发式、至少 3 个用例）。
- **五阶段状态（`skillOpt.ts`）**：`SkillOptStore` 存 `<dataHome>/evolve/skill-opt/<对象目录>/state.json`，内容哈希按 `SKILL.md` + `references/**` + `scripts/**` 排序 sha256 计算；哈希变化将 `pass`/`issue` 派生为 `stale`。硬依赖锁：`effect` 需 `cases` 为 `pass`/`stale`，`improve` 需 `struct` 做过或 `effect` 为 `issue`。仅支持 `isEvaluableTarget` 中的内置 / 自装 skill（不支持插件 skill）。
- **隐藏阶段会话**：`POST /api/evolve/skill-opt/start` 在 `<dataHome>/evolve/skill-opt/<对象目录>/work` 新建会话并发 `/cosyee:evolve skill:<target> stage:<key>`，经 `StateStore.setSkillOptSession` 记入 `skillOptSessions`。`sessions.list()` 过滤隐藏会话，`summarize()` 附 `hidden: true` 与 `skillOpt`；`Pins` 跳过自动置顶、`onSessionCreated` 不加入工作空间列表。会话回到空闲而阶段仍为 `run` 时，`manager.ts` `dots.onChange` 调 `evolve.onStageSessionIdle` 自动标为 `issue`。
- **触发评估（`triggerEval.ts`）**：`POST /api/evolve/trigger-eval` 复用 `server/src/translate/claudeRunner.ts`（干净空目录、禁用工具/slash/MCP/setting-sources），并发上限 4，输入全部可用 skill 清单（目标 skill 替换为候选 description）判定首加载 skill，返回逐条命中率与总分。
- **CLI 与路由**：`cosyee-evolve` 新增 `stage-result`、`trigger-eval`、`skill-opt`、`upstream`；agent 白名单放行 `/api/evolve/stage-result`、`/api/evolve/trigger-eval`、`/api/evolve/skill-opt`、`/api/evolve/upstream`；`BUILTIN_OVERLAP_SKILLS` 为 `cosyee:evolve` 登记 `skill-creator`。

## 关键变更

- 不用官方 `run_eval.py`：其依赖 `select.select` 在 Windows 不可用且 `claude -p` 会加载真实插件污染触发结果，改为服务端复用 `translate/claudeRunner.ts` 做隔离一次性调用。
- `sys.upstream_invalid` 归到 `skill:cosyee:builtin-skill-creator` 而非 `skill:cosyee:evolve`：`IssueStore.report` 硬性排除 `evolve` 自身目标。

## 自动采用、留出集与触发门槛

- **模型判定 `keep` → 服务端自动写入，可撤销**：`improve` / `trigger` 写回时带 `keep: boolean`（及可选 `reason`）。`keep=true`（且 `improve` 满足留出集验收）时由服务端直接调用 `applySkillFiles` 写入，记录 `changeId`、`decision: 'applied'` 并用写入后的文件重算阶段 `hash` 避免立刻 `stale`；面板支持 `action: 'revert'` 调 `revertChange` 还原文件并将 `decision` 置为 `'reverted'`（若文件已被外部再次修改返回 409）。`skill:cosyee:evolve` 自身禁止自动写入，保持 `decision: 'pending'` 沿用人工采用/放弃流程。
- **开发集 / 留出集（`dev` / `holdout`）**：`SkillCase.split` 区分 `dev`（缺省）与 `holdout`（60%/40% 分层）。`cases` 写回校验 `id` 唯一与 `split` 合法；`effect` 写回禁止引用 `holdout` 用例（400）；存在 `holdout` 用例时 `improve` 写回 `keep=true` 必须提供 `holdout` 验收结果（缺则 400），且 `holdout.passed === false` 时不写盘并置 `decision: 'discarded'`。
- **触发门槛 0.8（`TRIGGER_PASS_BAR`）**：单条 query 仍按 `DEFAULT_THRESHOLD = 0.5` 多数票判通过；整体测试集准确率 `>= 0.8` 才算达标（`SkillTriggerEvalResult` 返回 `accuracy`、`passBar`、`meetsBar`），`trigger` 阶段写回时据此自动决定阶段状态为 `pass` 或 `issue`。

## 运行配置

- **存储位置与契约**：`shared/src/evolve.ts` 定义 `SkillOptRunConfig { account, model, effort? }` 及 `SkillOptRunConfigResponse`；服务端持久化在 `StateStore` 的 `PersistedState.skillOptRun`（`~/.cosyee/state.json`，`server/src/workspaces.ts` `sanitizeSkillOptRun` / `getSkillOptRun` / `setSkillOptRun`）。仅接受 Claude 订阅、API、Kiro 三类账号。
- **配置接口**：`GET / POST /api/evolve/skill-opt/config`（`server/src/http.ts`，面板专用，不进 agent 白名单）。`POST` 提交 `{ config: null }` 清除配置；保存时校验账号与模型可用性。`GET` 返回 `{ config, valid, reason? }` 供 Skill 页左下角（`web/src/ui/evolve/skillopt/SkillList.tsx` + `RunConfigDialog.tsx`）展示与提醒。
- **生效范围**：
  - **五阶段会话**：`POST /api/evolve/skill-opt/start`（`server/src/http.ts`）读取配置并先校验，不可用时直接返回 400（不静默回落）；可用时将配置作为 `handoff` 传给 `manager.deliverSessionMessage`。
  - **效果评估委派子代理**：`start` 在发首条消息前调用 `manager.bindSessionToolProfile` → `ToolProfiles.createForSession`（`server/src/toolProfiles.ts`）仅为该阶段会话绑定独立快照（不动全局 `currentProfile` / `legacyProfile`）：`mode: 'delegate'`，默认路线走 `backend: 'claude'`、`group` 为配置账号所属组、`pinAccount` 置为配置账号、`model / effort` 置空继承阶段会话、`agents: {}`。`server/src/delegate/routes.ts` 的 `accountCandidates` 在 `pinAccount` 可用时将其排到候选首位（不复活已废弃的 `accountId`）。
  - **触发评估一次性调用**：`server/src/server.ts` 构造 `createClaudeOneShot(claudeOneShotDeps, 'haiku', () => store.getSkillOptRun())`；`server/src/evolve/triggerEval.ts` 在配置存在时将候选过滤为配置账号并用配置模型与强度（账号不在候选内直接报错），`server/src/translate/claudeRunner.ts` 通过 `--effort` 传入思考强度并在指定 `effort` 时不再强制写入 `MAX_THINKING_TOKENS: '0'` / `alwaysThinkingEnabled: false`。
- **回落行为**：配置为 `null`（未配置或点「跟随默认」清除）时，阶段会话与子代理沿用全局默认配置，触发评估回到 `haiku` + 按 `claude → api → kiro` 自动选账号且关思考。
