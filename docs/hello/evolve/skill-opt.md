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
