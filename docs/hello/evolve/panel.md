---
paths:
  - web/src/ui/evolve/EvolvePanel.tsx
  - web/src/ui/evolve/model.ts
  - web/src/ui/evolve/topology/NetworkTopology.tsx
  - web/src/ui/evolve/topology/art.tsx
  - web/src/ui/evolve/topology/layout.ts
  - web/src/ui/evolve/topology/dialogs.tsx
  - web/src/ui/evolve/topology/network-topology.css
  - web/src/ui/evolve/topology/topology.ts
  - web/src/ui/evolve/topology/topology.test.ts
  - web/src/ui/evolve/topology/NetworkTopology.test.tsx
  - web/src/ui/evolve/network-topology.html
  - web/src/dev/network.tsx
  - web/src/ui/evolve/SkillsTab.tsx
  - web/src/ui/evolve/SkillOpt.css
  - web/src/ui/evolve/skillopt/
  - web/src/ui/evolve/GrowthTab.tsx
  - web/src/ui/evolve/DiffView.tsx
  - web/src/ui/evolve/PointStat.tsx
  - web/src/ui/evolve/EvolveTabs.css
  - web/src/dev/evolve.tsx
---

## 页签结构

- 一级 7 个（`model.ts` 的 `STATUS_TAB` / `TAB_LABEL`）：Skill、Prompt、自成长、记忆、运行、网络、问题。只有「问题」带数量（summary 各对象 count 之和）。打开时的落点由 `tabForTarget(focusTarget)` 决定：无对象或 skill 对象 → Skill；`delegate:*` / `global:injection` / `config:delegate` / `agent:*` / `tool:*` → Prompt；其余 → 问题。
- 「Prompt」页顶部 `SegmentedControl` 切 主会话 / 子代理 / 用户偏好（`PROMPT_TAB`），`promptSection(target)` 反查：`global:injection` → 用户偏好，`delegate:guidance` / `tool:*` / `PROMPT_MAIN_EXTRA_TARGETS`（delegate:progress、config:delegate）→ 主会话，`agent:*` → 子代理。主会话 / 子代理由 `PromptTab.tsx` 的 `PromptDoc` 渲染：数据来自 `api.evolvePromptMain(sessionId)` / `api.evolvePromptSub(backend, agent)`（`GET /api/evolve/prompt-preview`，与运行时同一组 assemble 函数产出），左列目录按 段 / 工具 / 首条消息 / 其他对象 分组（序号、来源色点、计数角标），右列逐段卡片 `SegCard`（来源、`Badge` 标可编辑性：可优化 / 可直接编辑 / 代码常量 / 后端内置、字数、生效条件，展开看全文与所属对象的上报问题、优化记录 `TargetDetail`）；子代理视图顶部两个 `Select` 选后端与代理并显示系统提示通道说明。底栏「优化」只对「可优化」段可用，新建会话发送 `/cosyee:evolve <target>` 并关闭面板。用户偏好由 `PromptPref.tsx` 渲染：左列 `MdEditor` 编辑 `hello/global.md`（`api.evolveList('global:injection')` 读、`api.evolveApply` 写，300 字上限），右列两栏为主会话 / 子代理实际收到的文本（`api.evolvePromptPref()`），提示「新会话立即生效，当前会话压缩后生效」。`EvolvePanel` 的 `sessionId` 由 `MainApp` 传当前会话。
- 「问题」页顶部 `Chip` 单选筛状态（`ISSUE_STATUS`），底部「优化 / 解决 bug」只在「待处理」显示；`focusTarget` 打开按 `tabForTarget` 落点，`openEvolve(target, 'skills')` 直接开到 Skill 页并选中目标（面板已开时通过 `focusNonce` 切页签与选中）。Skill 页的「上报的问题」折叠段为 `skillopt/SkillIssues.tsx`（「查看问题 N」展开并滚动过去）。
- 「运行」页顶部 `SegmentedControl` 切 指标 / 监控（`RUN_TAB`），头部刷新作用于当前子页。
- 「网络」的子页依次为代理、Tailscale、网络拓扑。拓扑页是 React 视图 `topology/NetworkTopology.tsx`，数据来自 `TopologyModel`（`GET /api/engine/topology` 与 `engine.topology` 推送），不再用本地演示数据；首次激活时挂载并连接，切走只隐藏保活不卸载、不断开推送，卸载才清理订阅与在途请求。所有改动先预览影响、确认后带令牌应用，冲突可重新预览；账号/Namespace/节点/订阅管理在工作台对话框，节点密钥只写不读；加载失败显示重试。开发预览用 `?dev=network&net=topology&topo=<ok|empty|loading|err>`（合成数据，操作一律失败）。`web/src/ui/evolve/network-topology.html` 是静态原型对照文件，代码不再引用。
- `.cz-evolve` 所有页签同一尺寸：宽高 `min(1680px, calc(100vw - 28px))` × `min(960px, calc(100dvh - 28px))`，≤600px 仍铺满；切换页签不再改尺寸（`.is-wide` 已删）。Skill 页三列：skill 列表 `.so-list` | 阶段结果 `.so-main` | 阶段对话 `.so-chat`；容器 `so` 宽度 <1080px 时 `.so-chat` 改成盖住整页的一层，头部「对话」按钮展开、左上返回收起。

## 各页

- Skill `SkillsTab`（质感样式 `SkillOpt.css`，子组件在 `skillopt/`）：
  - 左列 `SkillList` 合并当前会话 `ContextUsage.skills` 与 `api.evolveSkills()`（`cosyee:x ↔ skill:cosyee:x`、`userSettings ↔ skill:user:x`；无上下文时退回仅 evolve 行），按来源分组（内置 / 各插件 / 项目 / 自装），组内按 开 → 手动 → 关 排序；支持选择模式批量设模式（带撤销条）与移除自装 skill（单条、批量都弹居中确认卡）；顶部「触发冲突」入口行（`swap-h` 图标，角标为已确认对数，检测中为脉冲点）；底部展示官方 `skill-creator` 上游版本（`GET /api/evolve/upstream`），点击立即检查（`POST /api/evolve/upstream/check`）。
  - 触发冲突视图 `skillopt/ConflictView`：`SkillsTab` 的 `conflictsOn` 打开时 `sk` 置空（`optTarget` 为 null，右栏 dock 释放），中列换成冲突视图；`api.evolveTriggerConflicts()` 挂载与刷新时拉取，`status: 'running'` 时每 3 秒轮询。内容：开始 / 重新检测、进度细条、失败提示、三个 KPI（已确认冲突、描述总字数对 2500 预算、描述超限数）、超限描述行、已确认冲突对（每句请求的选中分段条与「应归」标签），未确认的折叠。点 skill 名用 `matchSkillId(skills, target ?? name)` 选中并直接落到「触发评估」阶段（`pendingStage`）。
  - 右列头部含名称、结构模式（`SKILL_PATTERN_LABEL`：单文件型 / 指引引用型 / 分领域型 / 条件加载型）、token count-up、开/手动/关 `SegmentedControl`、纳入成长 `Switch tone="ok"`（开启为 `--ok` 绿填充；乐观切换 + 失败回滚）、「查看问题 N」、打开文件位置；插件 skill 仅支持调模式，不显示阶段条。
  - 五阶段条 `StageRail`（玻璃分段 + WAAPI 液态滑动胶囊 + 底部进度细线 + 依赖锁；带 `staleBy` 的 `stale` 计入完成数并标「已更新·待复评」，进度显「已完成 N/5，M 个待复评」，`SkillList` 状态点同步区分）→ 本轮汇总卡 `RoundSummary`（`trigger` 为非过期 `pass`/`issue` 时显示、可折叠：展示 improve/trigger 变更、正文与 description 码点字数变化、效果/留出集/触发指标、结构复检状态、需复评阶段列表及「复评效果」按钮）→ 阶段结果 `StageResult`（结构检查程序/模型项，`stale` 模型项降级灰显并标「待重新检查」；点行开右侧抽屉：`file=SKILL.md` 用 `getSkillDetail` 读当前内容；`effect` 在有 `prevEffect` 时展示上一轮 → 本次对比；用例、改进正文与触发评估 `SideDiff`）| 右栏 `.so-chat`：标题为当前阶段名，正文渲染 `stageDock.node`（主界面会话列，`--top-h: 0`），没有会话时占位提示；`SkillsTab` 用 `onStageDock({sessionId, cwd}|null)` 上报当前阶段会话，「最大化」调 `onOpenStageSession(id, cwd, target)`；发起阶段后自动接上右栏。接上阶段会话会把主界面 `sel` 切走，所以 `MainApp.dockStage` 首次接上前先调 `app/freezeShell.ts` 克隆 `.cz-shell` 盖在原位（body 下 `.cz-shell--frozen`，z-index 104 低于遮罩 105，inert，拷滚动位置 / 输入值 / canvas），`evolveOpen` 变 null（关面板或最大化）时撤掉，背景保持打开前的样子。右栏挂着时面板只认点遮罩与焦点不在 `.so-chat` 里的 Esc 关闭，避免会话列里的菜单、弹层误关面板；`ChipPreview`、`SubagentOverlay` 改挂 `document.body`，子代理浮层与 `PickerDialog` 层级升到 108 高过面板（105）（历史抽屉里只读回放用 `DrawerSessionFlow`）→ 优化记录（点击抽屉回看只读会话或文本）→ 上报点（`PointStatRow`）。
  - 阶段会话标记 `SessionSummary.hidden`，在 `PinnedRail`、`CollabPanel` 与自动选会话中过滤；侧栏不放进工作空间组，而由 `sidebarUtil.evolveGroup` 收进「自我优化」虚拟组（常驻显示，没有阶段会话时是空组头；排在「跨机协作」下面，`wand` 图标），逐层分子组：大类（target 冒号前缀，`EVOLVE_KIND_LABEL`，现只有 `skill` → `Skill`，没有会话时不建）> 对象（只写名字，`skill:cosyee:browser` → `browser`）> 阶段（固定名 `SKILL_STAGE_LABEL`）> 会话；每层按最近活动排、最新在上。折叠键 `evolve:<kind>` / `evolve:<target>` / `evolve:<target>#<stage>`。`Sidebar.renderSub` 递归渲染，每层内容包在 `.cz-sidebar__tree`（缩进一级 + 左侧 1px `--border` 淡缩进线）里。会话行标题是斜杠命令或空时显示阶段名。默认整组折叠（`folded` 初值含 `evolve:`），子组展开状态单独存 `openSubs`（默认空 = 全折叠，不持久化，刷新回到折叠）。组头与每层子组头悬停出垃圾桶（`GroupDeleteButton scope="分组"`），阶段会话可能分在不同目录，`idsByCwd` 按目录分批调 `onDeleteSessions`；服务端 `delete-many` / `delete-preview` 对 `list()` 里没有的 id 查 `store.getSkillOptSession`，是阶段会话就用 `sessions.get` 补进来。从 Skill 面板最大化打开（`MainApp` 传 `evolveFocusId` = `stageView.mode==='full'` 的会话）时，侧栏按 `evolveSubKeys` 只展开到该阶段并选中，其余分组全部折叠，进入前的折叠状态存在 `beforeFocus`，当前会话不再是阶段会话时恢复。当前是阶段会话时侧栏「新建会话」与收起侧栏时顶栏的新建按钮（`AppShell newSessionDisabled`）置灰。dev 预览 `?dev=shell&evolve=1|focus`。
- 自成长 `GrowthTab`：上报点 KPI 与分组、经验库卡片、知识库文件（源码模式且 differs 时可「写入出厂」→ `evolvePromoteGrowth('<dir>/<文件名>')`）。
- 词级 diff：`model.ts` 的 `wordDiff`（空白 / 单个 CJK / \w 串 / 单符号分词，单行超 400 token 退化整行），`DiffView` 导出统一 diff `DiffView`/`FileDiff` 与左右并排 diff `SideDiff`/`pairRows`；`parseUnifiedDiff` 解析统一 diff 字符串。
- 自装 skill 展示名用 `displayTarget`（`skill:user:<名>` → 「自装技能: <名>」），共享 `evolveTargetLabel` 不覆盖它。

## dev 预览

- `?dev=evolve&mock=src&tab=<skills|prompt|growth|memory|run|issues>&theme=light` 直接打开某页。mock 在模块顶层 `installMock` 里同步执行，Prompt 页的 `/api/evolve/list` mock 按 `target` 返回文件与正文；覆盖五阶段全状态、锁、多文件 diff、触发评估、历史记录、插件 skill 与上游版本；mock 辅助函数须写成函数声明（避免暂时性死区）。

## 踩坑

- 窄屏（面板 <640px）Skill 页列表没换到上方、详情被挤成 32px → `@container so` 里写 `.so-page` 自身，容器查询不作用于容器本身。修复：该条改按外层 `@container cz-evolve` 查询。

- Skill 页选中 skill 后整屏来回闪烁（右栏接上 / 退回循环）→ 接上阶段会话、主界面换会话时 `overlayUsage.skills` 短暂为空，合并列表的 id 从 `cosyee:x` 变成 `skill:cosyee:x`，`SkillsTab` 选中项按 id 精确匹配失败跳回第一个，右栏退回原会话，上下文回来后又选回再接上；另外换 skill 时 `optView` 未返回就先上报 `null`。修复：`effectiveId` 改用 `matchSkillId`；`MainApp` 面板开着时上下文空档沿用上一份 `evolveSkillsRef`；`dockReady`（视图已返回或加载失败）之前不调 `onStageDock`。ed00e91
