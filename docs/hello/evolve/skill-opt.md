---
paths:
  - server/src/evolve/skillChecks.ts
  - server/src/evolve/skillOpt.ts
  - server/src/evolve/triggerEval.ts
  - server/src/translate/engineText.ts
  - server/src/evolve/triggerConflicts.ts
  - server/src/evolve/upstream.ts
  - server/src/evolve/upstream/
  - server/src/evolve/assets/SKILL.md
  - server/src/evolve/skill.ts
  - server/src/evolve/service.ts
  - server/src/http.ts
  - server/src/workspaces.ts
  - server/src/session/transcripts.ts
  - server/src/claude/manager.ts
  - server/scripts/bundle.mjs
---

## 概要

Skill 优化五阶段（`struct` → `cases` → `effect` → `improve` → `trigger`）以收录的官方 `skill-creator` 为上游方法论层、`evolve/assets/SKILL.md` 第十一节为薄适配层、服务端做状态持久化与程序化检查。

- **上游层（`upstream.ts`）**：`server/src/evolve/upstream/skill-creator/` 原样收录官方 `anthropics/skills`（基线 `b0cbd3d`）及同级 `meta.json`，打包脚本拷到 `<out>/skill-assets/upstream/`。运行时优先 `<dataHome>/evolve/upstream/skill-creator/`，不存在或契约无效回退到出厂层。每日定时、`GET /api/evolve/upstream`（距上次超 24h 后台触发）与 `POST /api/evolve/upstream/check` 检查更新；校验必需文件、frontmatter `name: skill-creator` 与适配层引用章节标题，通过则原子替换，不通过保留旧版并上报 `sys.upstream_invalid`（网络失败不报）。测试环境由 `COSYEE_NO_UPSTREAM_FETCH=1` 禁网。
  - 自我优化开启时，`evolve.upstream-check` 在统一调度器内每天检查一次。启用时仍按上次检查时间决定是否立即检查，关闭自我优化或停止服务时注销周期任务。
- **程序结构检查（`skillChecks.ts`）**：`runSkillChecks(…, type)` 产出 10 项 `by: 'program'` 检查（`name_format`、`description_valid`、`body_chars`、`ref_chars`、`ref_depth`、`ref_toc`、`forward_slash_paths`、`scripts_location`、`mcp_full_name`、`min_cases`）。字数按 `SKILL_TYPE_LIMITS` 分档（类型取已生效 spec 的 `type`，没有按 `single`），码点计、正文不含 frontmatter：description 100 警告 / 200 拒绝；正文 domain 500/1000、guide 1500/2500、conditional 2000/3000、single 5000/8000；references 单文件 3000 警告。`struct` 写回时服务端按生效 spec 重算程序项，任一为 `false` 强制阶段为 `issue`（仍可进 `improve`）；模型写回的 `pattern` 只是提议，改类型要在优化会话里由用户在对话中确认后写 `@growth/<target>/spec.json`（见 [structure](structure.md)）。模型项另有 `desc_fit`（正文场景与分流规则是否都写进 description），由 `evolve/assets/SKILL.md` 规定，`trigger` 阶段复查。
- **五阶段状态（`skillOpt.ts`）**：`SkillOptStore` 存 `<dataHome>/evolve/skill-opt/<对象目录>/state.json`。内容哈希拆成两维（仍写旧 `hash` 兼容）：`descHash` 为 frontmatter `description` 规范化哈希，`bodyHash` 覆盖去掉 description 行的根 `SKILL.md`、任意层级 `SKILL.md` 及路径含 `references`/`scripts` 目录的文件；`cases`/`effect`/`improve` 仅看 `bodyHash`，`struct`/`trigger` 看 `bodyHash` 或 `descHash`（无 `bodyHash` 的旧记录退回整体 `hash`）。哈希变化将 `pass`/`issue` 派生为 `stale`，若其后有已采用的 `improve`/`trigger` 改动则记入 `staleBy`；`struct` 为 `stale` 时把 `by: 'model'` 检查项标 `stale: true`。`effect` 重跑且 `bodyHash` 变化时把旧结果存入 `prevEffect`。硬依赖锁：`effect` 需 `cases` 为 `pass`/`stale`，`improve` 需 `struct` 做过或 `effect` 为 `issue`。仅支持 `isEvaluableTarget` 中的内置 / 自装 skill（不支持插件 skill）。
- **隐藏阶段会话与自动复检**：`http.ts` 抽出 `startSkillOptStage` 供 `POST /api/evolve/skill-opt/start` 与自动复检共用：在 `<dataHome>/evolve/skill-opt/<对象目录>/work` 新建会话并发 `/cosyee:evolve skill:<target> stage:<key>`，经 `StateStore.setSkillOptSession` 记入 `skillOptSessions`。`POST /api/evolve/stage-result` 写回 `trigger` 后若 `struct` 派生为 `stale` 且未在运行，调 `maybeAutoRecheckStruct` 自动启动 `struct` 复检并记入历史（失败仅记日志，不形成循环）。`sessions.list()` 过滤隐藏会话，`summarize()` 附 `hidden: true` 与 `skillOpt`；`Pins` 跳过自动置顶、`onSessionCreated` 不加入工作空间列表。会话回到空闲而阶段仍为 `run` 时，`manager.ts` `dots.onChange` 调 `evolve.onStageSessionIdle` 自动标为 `issue`。
- **触发评估（`triggerEval.ts`）**：`POST /api/evolve/trigger-eval` 通过 `ClaudeOneShotDeps.factory` 调用一次性运行器（生产装配由 `server.ts:971` 的 `textFactory()` 提供，走 `translate/engineText.ts` + `engine/host/oneshotRunner.ts`），评估层不自行选择执行器，并发上限 4，清单取 `manager.listModelVisibleSkills()`（主会话模型实际可见的 skill：优先最近活动的非隐藏会话的 ContextUsage 缓存，没有时按 `skillModes` + 磁盘 + 内置推算，模式非 `on` 与 `BUILTIN_OVERLAP_SKILLS` 强制关的不算；`EvolveService` 延迟注入），目标 skill 替换为候选 description，判定首加载 skill，返回逐条命中率、总分与 `picked`（各 skill 被选次数，`(无)` = 都没选）。`trigger` 阶段把应触发却被别的 skill 选走的写进 `SkillTriggerResult.stolen`（`{ query, by, count, runs }`，最多 50 条），面板在 KPI 下列出。
- **触发冲突检测（`triggerConflicts.ts`）**：`POST /api/evolve/trigger-conflicts/start` 立即返回 `SkillConflictJob`（已在跑则复用），`GET /api/evolve/trigger-conflicts` 返回进度与 `last`；两条都不在 agent 白名单。先用 sonnet 一次性调用读全部可见 skill 的描述，挑最多 10 对疑似重叠、每对 2–3 句请求并标 `owner`（超时 120s，解析失败重试一次）；再每句路由实测 3 次，两边都被选过、或 `owner` 不为空且没拿到多数，记为 `confirmed`。报告另算描述总字数（`DESC_TOTAL_BUDGET` 2500 警告）与每个 skill 的描述档位，成功结果存 `<dataHome>/evolve/trigger-conflicts/last.json`，失败保留上一次。
- **CLI 与路由**：`cosyee-evolve` 新增 `stage-result`、`trigger-eval`、`skill-opt`、`upstream`；agent 白名单放行 `/api/evolve/stage-result`、`/api/evolve/trigger-eval`、`/api/evolve/skill-opt`、`/api/evolve/upstream`；`BUILTIN_OVERLAP_SKILLS` 为 `cosyee:evolve` 登记 `skill-creator`。

## 关键变更

- 不用官方 `run_eval.py`：其依赖 `select.select` 在 Windows 不可用且 `claude -p` 会加载真实插件污染触发结果，改为服务端经 `translate/engineText.ts` 与 `engine/host/oneshotRunner.ts` 做隔离一次性调用。
- `sys.upstream_invalid` 归到 `skill:cosyee:builtin-skill-creator` 而非 `skill:cosyee:evolve`：`IssueStore.report` 硬性排除 `evolve` 自身目标。

## 自动采用、留出集与触发门槛

- **模型判定 `keep` → 服务端自动写入，可撤销**：`improve` / `trigger` 写回时带 `keep: boolean`（及可选 `reason`）。`keep=true`（且 `improve` 满足留出集验收）时由服务端直接调用 `applySkillFiles` 写入，记录 `changeId`、`decision: 'applied'` 并用写入后的文件重算阶段 `hash` 避免立刻 `stale`；面板支持 `action: 'revert'` 调 `revertChange` 还原文件并将 `decision` 置为 `'reverted'`（若文件已被外部再次修改返回 409）。`skill:cosyee:evolve` 自身禁止自动写入，保持 `decision: 'pending'` 沿用人工采用/放弃流程。
- **开发集 / 留出集（`dev` / `holdout`）**：`SkillCase.split` 区分 `dev`（缺省）与 `holdout`（60%/40% 分层）。`cases` 写回校验 `id` 唯一与 `split` 合法；`effect` 写回禁止引用 `holdout` 用例（400）；存在 `holdout` 用例时 `improve` 写回 `keep=true` 必须提供 `holdout` 验收结果（缺则 400），且 `holdout.passed === false` 时不写盘并置 `decision: 'discarded'`。
- **触发门槛 0.8（`TRIGGER_PASS_BAR`）**：单条 query 仍按 `DEFAULT_THRESHOLD = 0.5` 多数票判通过；整体测试集准确率 `>= 0.8` 才算达标（`SkillTriggerEvalResult` 返回 `accuracy`、`passBar`、`meetsBar`），`trigger` 阶段写回时据此自动决定阶段状态为 `pass` 或 `issue`。

## 阶段对话沿用主会话

- **不单独配置账号与模型**：五阶段会话新建时由 `manager.deliverSessionMessage` 按全局 `sessionDefaults()` 创建（与用户新建会话相同），不再传 `handoff`，也不再 `bindSessionToolProfile` 绑定独立子代理快照；`GET / POST /api/evolve/skill-opt/config`、`PersistedState.skillOptRun` 等独立运行配置已删除。需要换账号或模型时直接在阶段会话里像主会话一样切换。
- **触发评估**：`server/src/server.ts:978` 注入 `claudeText`（候选账号和工厂），触发评估默认 `haiku`，冲突扫描用 `sonnet`、120 秒。按 `claude → api → kiro` 自动选号。生产统一使用 `translate/engineText.ts` 的 `createEngineTextFactory`（`server.ts:971`）；创建运行器时才取注册中心，固定账号不可用时不换号。
- **在主会话里打开（右栏 / 最大化）**：`GET /api/evolve/skill-opt/session?session=` 返回 `{ sessionId, cwd, summary }`（非阶段会话 404）。前端 `web/src/app/MainApp.tsx` 的 `stageView` 分两种：`mode: 'dock'` 时 `sel` 切到阶段会话，主界面整块会话列（`main` JSX，会话流、输入框、附件、斜杠命令、模型/权限菜单、停止、会话坞全部复用）作为 `stageDock.node` 交给面板 Skill 页右栏渲染，主区与左右侧栏的 `PinnedRail`/`ChartRail` 不渲染；关闭面板或切走 skill 恢复原会话。点右栏「最大化」走 `openStageSession(id, cwd, target)` → `mode: 'full'`，关面板、主界面直接打开该会话，顶栏「返回自我优化」恢复原会话并重开面板到该 skill。`POST /api/evolve/skill-opt/start` 返回 `{ ok, view, sessionId, sessionCwd }`，面板据此即时接上右栏。
- **全部阶段会话列表**：`GET /api/evolve/skill-opt/sessions` 由 `StateStore.listSkillOptSessions()` 列出登记的阶段会话，按对象工作目录（找不到再 `findCwd`）读摘要后按最近活动返回 `{ sessions }`；`MainApp.loadStageSessions` 启动空闲时、刷新侧栏时、阶段目录（`isStageDir`）会话变更时拉取，并入 `allSessions` 供侧栏「自我优化」组使用。
- **阶段会话仍算隐藏会话**：`sessions.list()` 过滤、`summarize()` 附 `hidden: true` 与 `skillOpt`，`Pins` 跳过自动置顶，`onSessionCreated` 不加入工作空间列表；回空闲而阶段仍为 `run` 时自动标为 `issue`（见上文「隐藏阶段会话」）。plan / handoff / send / fork 派生会话继承阶段登记，前三者把阶段指针与 `activeSessions` 切到新会话；服务启动时按 `planOrigins` / `handoffOrigins` / `sendOrigins` 链式补登记已漏出的历史接续会话。
