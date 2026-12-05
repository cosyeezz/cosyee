# evolve 改造 · 第 9 部分（面板）交接单

接下来由新会话接手，本文件是唯一入口。方案总纲见 `docs/evolve-implementation-plan.md`，文字稿见 `docs/evolve-text-drafts.md`（已获批），组件化总纲见 `docs/evolve-component-handoff.md`。

## 用户约束（原文要求，不可改）

- 回复用简体中文，只写结论和决策点；批准后直接做到可用（提交、推送、发版、验证），不逐步询问。
- 改提示词文字前先给「改前 → 改后」，用户批准后才动手。报问题或说原因都不等于批准。
- 共享工作区按路径提交：`git commit -- <路径>`，不用 stash。提交时只提交本任务改的路径；同一文件里混有别人的改动时，先告诉用户。
- 有 `package-lock.json` 的仓库用 npm。
- Windows 删目录前先 rmdir 其中的 junction。
- 委派一次只答一个问题；先用 research 查清事实，再把 file:line 写进 implement 的任务里。
- 面板 UI 走 ui-design：组装模式（项目已有 `design/ui-spec.md`，主题 stone），不要只做减法，要有现代质感。
- 不在 `.cosyee` 真实数据上做破坏性操作，只能复制后使用。
- 测试前执行 `env -u COSYEE_BROWSER_CALLER -u COSYEE_HOST -u COSYEE_PORT -u COSYEE_TASK_ID -u COSYEE_SESSION_ID`，不要用 `| tee`（会吞掉退出码）。

## 已完成

第 1、2、3、7、8 部分已实现并经 verify 验收。
第 4+6、5、10、11 部分已实现，**尚未统一验收**。
第 9 部分的**后端已完成**，前端未动。

### 第 9 部分后端（已完成，勿重做）

- `shared/src/evolve.ts` 文件末尾新增：`EvolveSkillRow`、`EvolvePointStat`、`EvolveNoteGroup`、`EvolveKnowledgeEntry`（含 `dir`）、`EvolveGrowthOverview`。
- `server/src/evolve/growthOverview.ts`（新）：`pointStats`、`noteGroups`、`knowledgeEntries`、`traceUses`、`GROWTH_FILES`。
- `server/src/evolve/service.ts`：`listSkillRows()`、`growthOverview()`、`promoteGrowth(file)`；`setGrowthIncluded` 与 `growthOverview` 都会先 `this.points.reload()`。
- `server/src/http.ts`：`GET /api/evolve/skills`、`GET /api/evolve/growth/overview`、`POST /api/evolve/promote` 支持 `{ growth: '<目录>/<文件名>' }`。
- `web/src/core/api.ts` 已加：`evolvePromoteGrowth`、`evolveSkills`、`evolveGrowth`、`evolveSetGrowth`、`evolveGrowthOverview`、`evolveProposals`、`evolveDecide`、`evolveTrace`。
- 测试：`server/src/evolve/service.test.ts` 的「面板接口数据」3 条全部通过（31/31）。
- `npm run typecheck -w shared` 与 `-w server` 通过。

## 待做：第 9 部分前端

需求与验收在 `docs/evolve-implementation-plan.md` 第 150-162 行（### 9. 面板）。设计规格见下（原委派任务，可直接复用）。

### 文件边界

- 只改 `web/src/ui/evolve/*` 和 `web/src/dev/evolve.tsx`。
- `web/src/core/api.ts` 已就绪，直接按函数名调用，不要改。
- 类型在 `shared/src/evolve.ts`。

### 硬性规则（design/ui-spec.md，先读）

- 只用角色变量和 `--fs-*` / `--r-*` / `--sp-*` / `--ctl-*` 阶梯，不写死颜色、字号、圆角、控件高度；行内样式不写字面量；不写 ≥200px 的固定宽。
- 按钮、芯片、徽标、卡片、开关、分段控件、进度条一律用 kit 组件：`Button`、`IconButton`、`Chip`、`Badge`、`Card`、`Surface`、`Switch`、`SegmentedControl`、`MeterBar`、`StatusDot`、`Split`、`Grid`、`Stack`、`Row`、`Text`、`TextField`、`ScrollArea`；不自造。
- 一个视图最多一个 primary 按钮。
- 新样式放新文件 `web/src/ui/evolve/EvolveTabs.css`，类名前缀 `cz-evolve-`。
- 质感：关键数字放大（`--fs-xl`，`tabular-nums`）；比例用细条；状态用芯片或徽标；分组面用 `Card raised` 或 `Surface glass`。

### 1. 一级 tab 重组（`web/src/ui/evolve/model.ts:47-60`、`EvolvePanel.tsx`）

- 一级 tab 改为 6 个：`issues`「问题」、`proposals`「待审批」、`skills`「Skill」、`growth`「自成长」、`memory`「记忆」、`run`「运行」。
- 沿用 `cz-evolve-seg` + `LiquidCapsule` 和键盘切换（`EvolvePanel.tsx:339-350`）。
- 「问题」「待审批」文字后带数量（`CountBadge`）：问题数取 summary 未处理计数；待审批数进面板时拉一次 `api.evolveProposals('pending')`，`rev` 变化时再拉。
- 「问题」页：顶部状态筛选改为 `Chip` 组（`role=radiogroup`，选中用 `selected`）：待处理、验证中、已解决、观察中、已忽略、已归档；下面沿用现有左列对象 + 右列问题行。底部「优化 / 解决 bug」只在「待处理」时显示。`focusTarget` 打开时落在「问题 / 待处理」。
- 「运行」页：顶部 `SegmentedControl`（指标 / 监控 / 网络），下面渲染现有 `MetricsTab` / `MonitorTab` / `NetworkTab`；头部刷新作用于当前子页。
- 同步更新 `STATUS_TAB`、`TAB_LABEL`、`EvolvePanel.test.tsx`、`model.test.ts:99-119`（现有用例断言了旧的 10 个 tab 顺序，必须改）。

### 2. 待审批页 `ProposalsTab.tsx`

- 顶部 `SegmentedControl`：待处理 / 已处理。
- 卡片用 `Card raised`：
  - 头部：对象展示名、`Badge`「n 条」、相对时间、ghost「打开会话」（`onJumpSession(proposal.sessionId)`）。
  - 摘要：第一行 `--fs-md` 600 字重；其余两行 muted `--fs-sm`。
  - 逐条 item：标题；五种结论 `Chip` 组单选（采纳 / 改后采纳 / 观察 / 转代码 / 拒绝，值取 `PROPOSAL_VERDICTS`）；选「改后采纳」时出 `TextField` 填 note；「证据」折叠（`aria-expanded`），展开依次显示 diff / rules / migration / rendered，diff 用 DiffView，其余等宽 pre 可滚动。
  - 底部：「全部采纳」ghost；primary「提交结论 k/n」（全部条目都选了才可用）；提交调 `api.evolveDecide`，按 `delivered` 提示：`ok`=「已发回原会话」，`not_found`=「原会话不存在，结论已保存」，`bad_cwd`/`error`=「结论已保存，发回会话失败」。多张卡时只有第一张未提交的卡用 primary。
- 已处理卡片：每条显示结论 `Badge`（采纳/改后采纳 ok；观察 warn；转代码 neutral；拒绝 danger）和 note，无操作区。
- 空状态沿用 `cz-evolve-state`：标题「没有待审批的改动」，说明「evolve 会话提出的修改方案会出现在这里；逐条给出结论后，结果会发回原会话继续执行。」

### 3. DiffView 与词级高亮

- 把 `ChangeCard.tsx:10-39` 的 `FileDiff` 抽到新文件 `DiffView.tsx` 并导出，`ChangeCard` 改为引用。
- `DiffView` 另提供统一 diff 字符串入口：按 `+`/`-`/空格 前缀解析；`@@`、`---`、`+++` 行跳过，`@@` 显示成 gap。
- 在 `model.ts` 新增 `wordDiff(a, b)`：分词 = 连续空白 / 单个 CJK 字 / 连续 `\w` / 单个其他符号；按 token 做 LCS；单行超 400 token 退化为整行。
- `DiffView` 中相邻删除段与新增段按序配对，改动 token 包 `<mark class="cz-evolve-diff__w">`，删除行与新增行用不同底色（角色变量）。
- `model.test.ts` 加 `wordDiff` 测试。

### 4. Skill 页 `SkillsTab.tsx`

数据：`api.evolveSkills()` + `api.evolveGrowthOverview().points`。用 kit `Split`。

左侧：按「内置 n」「自装 n」分组；每行沿用 `cz-evolve-obj` 行样式和 `LiquidCapsule` 选中，含名字、类型徽标（specialist「专精」/ catalog「目录」/ 无 spec「默认」）、纳入时 `StatusDot`、超限时 danger `Badge`「超 n」、有 openIssues 时问题数。

右侧：
- 头部：名字 `--fs-lg` 600、`code` 形式的 target、「内置/自装」`Badge`；右侧 `Switch`「纳入成长」（`candidate=false` 时禁用并 title 说明；切换调 `api.evolveSetGrowth`，失败回滚并提示）。
- KPI 行：`Grid` 排 4 个 `Surface glass`：SKILL.md 字数（大数字 + muted「/ limit」）、description 字数、硬性规则条数、超限项数（>0 用 danger 色）。
- 「各节」：每行节名 + 细条（actual/limit，超限 danger）+ 等宽「actual / limit」；无 limit 只显数字。
- 「references」：同上。
- 「上报点」：overview.points 中本 skill 的条目，每行点 id（等宽）、trigger（单行截断，title 全文）、「30 天 命中 x / 使用 y」、rate（细条 + 百分比，null 显示「—」）。未纳入时改为 muted 提示「纳入成长后，skill 末尾会渲染上报段，并在这里统计命中与使用。」
- 底部：primary「发起评估」→ `onStartInNewSession(`${EVOLVE_COMMAND} structure:${target}`)` 后关闭面板；`openIssues>0` 时加 ghost「查看问题 n」→ 切到「问题 / 待处理」并选中该对象。
- `structure` 为 null：`cz-evolve-state`，标题「读不到这个 skill 的文件」。

### 5. 自成长页 `GrowthTab.tsx`

数据 `api.evolveGrowthOverview()`，可滚动，三节（节标题沿用 `cz-evolve-sec__title` 加计数）：

1. 上报点：顶部 `Grid` 3 个 KPI（`Surface glass`）：声明点位数、30 天命中合计、平均命中率（按 uses 加权，无使用显示「—」）。下面按 target 分组 `Card plain`，行格式同 Skill 页，另加 7 天小字。`usesFrom='none'` 时 rate 处显示 muted「无使用记录来源」。
2. 经验库：`Grid` 卡片（`Card plain`），每张：标题「skill / object」、大数字 valid +「条有效」、expired>0 显示 muted「n 条过期」、top 列表（文字 + `Chip` 形式分数）。空状态：「经验库还是空的：CLI 执行 note add 记下的经验会出现在这里。」
3. 知识库：每个 target 一行：展示名、target code、各文件 `Chip`（有用户层覆盖用 accent variant；`differs` 加 warn `Badge`「与出厂不同」）。`sourceMode && differs` 时放「写入出厂」按钮（沿用 `ConfirmActionButton`，文案参照 `EvolvePanel.tsx:501-513`），调 `api.evolvePromoteGrowth(`${dir}/${name}`)`，成功后提示并刷新。空状态：「还没有成长知识：纳入成长的对象，其上报点与规范配置会列在这里。」

### 6. dev 预览页 `web/src/dev/evolve.tsx`

- `installMock` 补假数据：`/api/evolve/skills`（约 9 行，2 个自装、1 个超限、1 个 structure 为 null）、`/api/evolve/growth/overview`（points 6 条含 1 条 usesFrom=none，notes 3 组，knowledge 3 个含 1 个 differs）、`/api/evolve/proposals`（pending 2 张：一张 diff 中英混合、一张有 rules 和 migration；resolved 1 张）、`POST .../decide` 返回 delivered=ok、`POST /api/evolve/growth` 返回 ok。
- 支持 `?tab=issues|proposals|skills|growth|memory|run` 直接打开。

### 7. 验收

- `npm run typecheck -w web`（当前 `web/src/ui/sidebar/AccountMenu.tsx:902` 有别人改出的类型错误，与本任务无关，只要求不新增错误）。
- `npm run test -w web` 里 evolve 相关。
- 项目根：`'C:/Users/dane/.cosyee/claude-plugin/bin/cosyee-ui' spec lint --baseline`，不能有新增违规。
- 启动 `npm run dev -w web`，对 `http://127.0.0.1:5273/?dev=evolve&mock=src&tab=<各页>` 在 1280 / 760 两宽、深 / 浅两主题拍 `shot --check`，修掉截断、溢出、对比度问题。

## 之后：收尾（全部在前端完成后）

1. 派 verify 统一验收第 4、5、6、10、11 部分与第 9 部分。
2. 最终端到端：开关开 / 关两种状态；claude、codex、acp 三种后端；replay 2 个历史会话；验证面板 decide 后原会话确实收到消息。
3. 用 toolkit 的 rebuild 重启服务（`cosyee:toolkit`）。
4. 按路径提交（只提交本任务文件；`jobs.ts`、`manager.ts`、`server.ts`、`http.ts`、`claudeBackend.ts`、`codexAppServer.ts` 等本来就混有别人未提交的改动，先告知用户），推送，发版。
5. 第 12 部分（evolve 自举）由用户手动做。
6. 清理临时文件：`.tmp-sketch-panel.txt`、`.tmp-evolve*`、`.tmp-shots`、`.ui-shots`、`web/.ui-shots` 等（`.tmp-*` 有别人的，只删本任务的 `.tmp-sketch-panel.txt`、`.tmp-evolve*`、`.tmp-evolve-draft`）。

## 已知遗留

- `docs/hello/evolve/index.md` 372 字，超过 300 字软上限，等 check 上报后压缩。
- 自装 skill 原件被改写时可能丢区块，下次切纳入 / 切开关 / 重启会补回。
- 第 10 部分待确认：识别出类别（如 429）后 `error.code` 改为 D2 码（如 `RATE_LIMITED`），原服务端错误码不再保留。
- 基线失败（与本任务无关）：`codexAppServer.test.ts`「进程环境」、browser 的 marks / skill 测试在 Windows 权限位与 shebang、`window.test.ts` 的 darwin 路径、`toolkit/pack.test.ts` 可执行位。
