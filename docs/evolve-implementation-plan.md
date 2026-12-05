# evolve 组件化改造 · 实施方案

> 依据：`docs/evolve-component-handoff.md` 总纲与第 1–14 节。全部内容一起上线，拆成 12 个可独立验收的部分。代码位置来自 2026-12-05 调研。

## 价值

- **有迹可循**：每条问题只记「会话 + 定位点 + 上报点」，`trace` 能回到原始调用；方案引用证据，验证期按同一上报点统计复发和比率，能证明改动是否有效。
- **去噪声**：删掉通用页脚和「## 问题反馈」必答段。存量约 60 条模型上报里约 8 条是「无问题」噪声，改成有问题才执行的命令并要求附证据。
- **可控**：纳入哪些 skill、各部分字数上限、是否批准，都在面板由人决定；开关关闭时不注入任何内容。
- **代价**：开关开启时，纳入成长的 skill 多一节上报页脚（hello 约 100 字）；主会话和子代理提示词尾部各多约 120 字。

## 全局约定

- **成长目录**：用户层 `~/.cosyee/evolve/growth/<对象 id>/`，出厂层 `server/src/evolve/growth/<对象 id>/`。每个对象有 `points.json`（上报点声明）和 `spec.json`（规范配置与结构评估阈值）；纳入名单放在 `growth/config.json`，出厂默认只纳入 hello。
- **对象 id**：沿用 `server/src/evolve/targets.ts:118-140` 的规则，内置 skill 为 `skill:cosyee:<name>`；新增自装 skill 的 id `skill:user:<name>`。
- **迁移**：`issues.json` 增加 `version` 字段。启动时如果版本低于当前版本，先备份为 `issues.json.bak-<ts>`，再迁移（`server/src/evolve/issues.ts:434-465`）。
- **提示词文字**：第 4、5、6、10、11 部分涉及给模型看的文字。我会先单独给出一份「改前 → 改后」文字稿，你批准后再派发这几部分的实现。

## 各部分

### 1. 上报点注册表与 `report --point`（基础，其他部分都依赖它）

改动：
- 新增 `server/src/evolve/points.ts`：
  - 合并出厂层和用户层声明；
  - 内置 `exec_issue` 和全部 `sys.*`；
  - 内置 4 种校验器：路径存在、非空、枚举、长度；声明只能引用这 4 种。
- 数据结构：`shared/src/evolve.ts:146-178` 的 Issue 增加 `point` 和 `anchor`（定位点）两个字段。`kind` 白名单（`issues.ts:62-80`、`shared/src/evolve.ts:57-80`）改为由上报点 id 决定。
- 身份键：`issues.ts:159` 改为 `对象|上报点 id|去重键`，去重键由声明指定字段生成。
- CLI 模板 `server/src/evolve/skill.ts:493-534`：
  - 接受 `--point` 和声明中的字段；
  - 收到 `--kind` 直接拒绝，提示「上报点已改为声明制」。
- HTTP：`server/src/http.ts:1707-1748` 按声明校验必填字段。`exec_issue --target` 不是已登记对象时，拒绝并列出可选项。
- hello `miss`：`server/src/hello/skill.ts:556-603` 改为转发到 `report --point hello.miss`。`helloEvents`（`server/src/evolve/helloEvents.ts`）推广为「上报点命中 + 使用次数」的通用事件源。
- 存量迁移（第 11 节表格）：
  - 能映射的改写身份，保留状态、变更记录和 verdict；
  - 已删除来源的记录归档为「旧通用上报」，不计入新指标。

验收：
- 单测覆盖：旧 `--kind` 被拒；`exec_issue` 的 target 填错被拒；`hello.miss` 的 found 路径不存在被拒；迁移前后计数一致；备份文件已生成。
- 用真实 `issues.json` 副本跑一次迁移，抽查 10 条。

### 2. 会话身份与定位点、`trace`

现状缺口：
- 只有 Claude 主会话和 Claude 委派有 `COSYEE_SESSION_ID`（`server/src/claude/manager.ts:2880`、`server/src/delegate/claudeBackend.ts:664`）；
- codex、pi、acp 系没有会话 id，也没有任务 id；
- acp 的 caller 是进程级随机值（`server/src/delegate/acpPool.ts:446`）。

改动：
- 新增环境变量 `COSYEE_TASK_ID`，能按任务设置的后端都设上：
  - claude：`claudeBackend.ts:664-665`；
  - codex：按线程设置，在 `server/src/delegate/codexAppServer.ts:220-232` 的 `shell_environment_policy`；
  - pi：`server/src/delegate/piBackend.ts`。
- acp 系不能按任务设置，改由服务端兜底匹配：在 `<dataHome>/delegates/<父会话>/<任务>.jsonl` 里查找「进行中任务 + 最近 N 秒 + 命令原文包含 `--point <id>`」的调用，唯一命中就绑定；命中零条或多条时，按「无定位点」入库，不拒绝上报。
- 主会话的定位点：用 monitor 记录（`server/src/evolve/monitor.ts:223-267`）按会话、时间和命令原文匹配，得到 `tool_use_id`。
- 新增 `server/src/evolve/trace.ts` 和 CLI 子命令 `trace <问题id>`：只读自有记录（monitor、delegates）、主会话 Claude 记录和 `~/.cosyee/trace/`（第 10 部分），输出定位点前后片段；旧记录显示「无定位点」。

验收：
- 在 claude、codex 和一种 acp 后端的子代理里各执行一次 `report --point exec_issue`，`trace` 都能拉出该调用的前后片段；
- acp 两个任务并行时，不会绑错任务。

### 3. 系统信号迁移与新增信号

改动：
- 迁移 monitor 信号：`server/src/evolve/service.ts:626-741`（`onSignal`）、`:285-305`（orphan）、`:308-343`（long_run）改为 `sys.<kind>`，归因规则不变，上线当天行为不变。
- 迁移 job 信号：`service.ts:350-406` 只保留 `out_of_scope` 和 `job_error`（改为 `sys.*`），删除 `:376-405` 的「问题反馈」和「知识库不符」解析。
- 迁移 scan 和 validation 信号：`server/src/evolve/memoryScan.ts:144-153`、`service.ts:217-227`。
- 新增 `sys.empty_job`：委派 0 次工具调用就结束，挂在 `server/src/delegate/jobs.ts:3400-3418` 结果汇总处。
- 新增 `sys.tab_conflict`：浏览器标签页被别的会话占用，挂在 `server/src/browser/caller.ts` 的标签归属判断。具体挂点在 research 阶段补查。
- 删除 `server/src/evolve/jobFeedback.ts` 及其装配（`server/src/claude/manager.ts:2598`）。
- 改指标：`service.ts:508-523`（activity）、`server/src/evolve/metrics.ts:145-218`、`server/src/evolve/apply.ts:848-871`（verdict）改为按「对象 + 上报点」计数。
- 未纳入成长的 skill，系统信号照常记录。

验收：
- 现有 evolve 单测全部通过；
- 构造慢调用、空任务、标签冲突三种场景，问题列表里出现对应的 `sys.*` 记录，且带定位点。

### 4. 页脚注入（文字需先审）

改动：
- `server/src/evolve/skill.ts:79-87` 的 `evolveFooter` 改为按对象的 `points.json` 渲染「上报」一节；删除 `stripEvolveFooter`（`skill.ts:93-99`）和 `server/src/delegate/skillInject.ts:145` 的调用点。
- 注入条件：`server/src/server.ts:545-548` 改为「开关开启且已纳入成长」，`server/src/skillAssets.ts:309-311` 按此追加。
- 自装 skill：纳入后在原件末尾写入带标记的区块（`<!-- cosyee-evolve:begin -->…end`），只替换区块内的内容；启动时检测区块缺失并补回；取消纳入或关闭开关时移除区块。原件扫描在 `server/src/skillsDisk.ts:64-77`，委派读原件在 `skillInject.ts:173`，两边读到同一份文件。
- 改纳入名单、改声明或切换开关时，触发重新渲染（`server.ts:621`）。

验收：
- 开关关闭时，渲染副本和自装原件都不含页脚；
- 开启后只有 hello 带页脚；
- 主会话和子代理加载到的 hello 文本逐字相同；
- 删掉自装 skill 的区块后重启，区块被补回。

### 5. 提示词尾部 `exec_issue`（文字需先审）

改动：
- 主会话：在 `server/src/claude/runner.ts:461` 的 `--append-system-prompt` 数组末尾新增一段；
- 子代理：追加在 `server/src/delegate/agents.ts:572` 的 `agentSystemPrompt` 末尾；
- dsh、codebuddy：拼进首条消息；codex、agy：只对新会话生效；
- 开关关闭时不注入；
- 删除「## 问题反馈」：`server/src/delegate/assets/prompts/system-notes.md:10`，以及兜底文字 `server/src/delegate/texts.ts:191-203`；
- 删除 report-issue 分节：`guidance.md:21-22`、`texts.ts:224-225`、`texts.ts:553-576`；
- `verify_mismatch` 并入 `exec_issue`，同步改 cosyee-evolve 的 `--kind` 说明（全局提示词里的 `cosyee-evolve report --kind`）。

验收：
- 各后端子代理首轮请求里，`exec_issue` 段出现且只出现一次（用 delegate-probe 对比基线）；
- 关闭开关后该段消失；
- 子代理回复不再含「## 问题反馈」。

### 6. hello 正文调整（文字需先审）

改动：
- 读取流程第 3 步和写入规范「没查到相关记录」中的 `miss` 移到页脚；
- 「## 知识库不符」标题改为自带指令的格式（见第 10 节）；
- 页脚声明 `hello.miss` 写入出厂 `growth/skill:cosyee:hello/points.json`，内容包含「只读任务也要报」。

验收：只读子代理任务 3 轮未命中时执行了 `miss`，`trace` 能定位到这次调用。

### 7. 规范配置、软上限与结构评估

改动：
- 新增 `spec.json`，字段包括：类型、description 上限、SKILL.md 总量上限、每节上限、references 单文件上限、硬规则条数上限、按条件内容占比阈值。初值由首次评估时 evolve 按类型提议，人工批准后保存。
- 软上限：
  - `server/src/evolve/budget.ts:4-5`、`:35-55`、`:100-116` 改为返回 warnings，不再返回 errors；
  - `apply.ts:303-309`、`:421-444` 照常写入；
  - `EvolveChange` 增加 `overLimits` 字段（`shared/src/evolve.ts:346-362`）。
- 有 `spec.json` 的对象用自己的上限，没有的用全局默认（×1.15、+3），同样是软上限。`hello/global.md` 300 字（`apply.ts:310-314`）等非 skill 硬上限不变。
- `list`（`apply.ts:447-495`、`skill.ts:235-300`）给出各项实际值和上限，包括按 `##` 切分的每节字数。
- 评估对象：
  - `targets.ts` 增加自装 skill；
  - evolve 自身只能评估，不开放 apply（`targets.ts:195` 改为只在 apply 路径排除）。
- 落盘：
  - 内置 skill 改出厂源码；
  - 自装 skill 直接改原件，仅限经「待审批」卡片批准的结构评估（apply 校验卡片 id）。

验收：
- 超限的 apply 能写入，并标注超限项；
- `list --target skill:cosyee:hello` 输出每节字数和上限；
- 不带已批准卡片 id 改自装原件会被拒绝。

### 8. `propose` 与「待审批」

改动：
- 新增 `server/src/evolve/proposals.ts`，存到 `~/.cosyee/evolve/proposals.json`。每张卡片包含：会话 id、对象、三行摘要、证据（diff / 规则 / 迁移表 / 渲染效果）、五种结论选项（采纳 / 修改后采纳 / 观察中 / 转代码层 / 拒绝）、引用的问题 id。
- CLI 子命令 `propose`；HTTP 增加 `GET/POST /api/evolve/proposals`。
- 批准后，用 `Manager.deliverSessionMessage`（`server/src/claude/manager.ts:1721-1763`）把结论发回原 evolve 会话，会话已关闭时续接；`evolveRoutes` 需要接入 manager（`http.ts:1621-1623`）。
- 会话内直接批准的流程保留。

验收：evolve 会话执行 `propose` 后，面板出现卡片；勾选两条批准后，原会话收到消息并执行 apply，卡片状态变为已处理；会话关闭后再批准也能续接。

### 9. 面板（先出线稿）

新增或调整：
- **Skill 页**：
  - 列出全部 skill（内置 + 自装）；左列现在只列有问题的对象（`web/src/ui/evolve/EvolvePanel.tsx:187-224`），这一页要全量列出；
  - 每行有：纳入成长勾选、类型、各项实际值 / 上限、「发起评估」（参照 `MemoryTab.tsx:264-284`，新开 evolve 会话执行 `/cosyee:evolve structure:<id>`）。
- **待审批页**：卡片列表，包括三行摘要、可折叠证据、逐条勾选批准。复用 `model.ts:164-230` 的 diff 算法，把 `ChangeCard.tsx:10-39` 的 `FileDiff` 导出并增加词级高亮。
- **自成长页**：上报点声明（每条的命中次数 / 使用次数 / 比率）、经验库、知识库合并展示。
- **写入出厂**：现有 promote（`EvolvePanel.tsx:496-518` → `server/src/evolve/userAssets.ts:316-329`）扩展到 `growth/`。
- tab 加在 `model.ts:47-60`；新组件用 `web/src/ui/kit/`。

流程：先出线稿让你选 → 方向稿 → 实现 → verify 截图验收。

### 10. CLI 信封、经验库、执行日志（接入 skill 正文的信封句需先审）

改动：
- 新增共享模块：把 `server/src/pack/cli.ts:44-58` 和 `server/src/video/skill.ts:66-71` 的输出封装统一抽出，生成 `{ok,data,error,next,read,notes,learn}`；`next` 和 `hint` 文字只取审核过的模板数据。
- 执行日志写到 `~/.cosyee/trace/<skill>/<日期>.jsonl`：带会话 id 和任务 id，敏感参数只记长度或哈希，保留 30 天。
- 经验库写到 `~/.cosyee/notes/<skill>/<对象>.json`：每个 CLI 增加 `notes` 和 `note add` 命令；60 天未验证即失效，成功加分、失败减分。
- 接入范围：toolkit、offices、video（已有 JSON），browser 和 social（stderr 单行加前缀，stdout 原样）。
- 程序能判断的异常（反复失败、429/403、风控、慢）直接写 `sys.*`；冷却期由代码拦截。
- 信封暂不开放第三方；PostToolUse 本轮不做。

验收：
- browser 连续失败 3 次后，产生 `sys.retry_loop` 记录，信封带 `next`；
- 执行 `note add` 后，下一次调用的信封 `notes` 计数加 1；
- 用 `trace` 能看到 CLI 执行日志的片段。

### 11. evolve 正文写入新机制（文字需先审）

改动：
- 保持单文件结构，在 `server/src/evolve/assets/SKILL.md` 中补写：`--point` 上报、`trace`、`propose`、结构评估流程（读 spec、逐节标注、迁移对照表）、种子素材首次梳理；
- 放开「自装 skill 一律不动」，仅限人工发起；
- 渲染器 `server/src/evolve/skill.ts:567` 支持复制 `references/`，为自举做准备。

验收：用 replay 回放评测 2 个历史会话，新流程能出方案并执行 propose。

### 12. evolve 自举（人工）

- 在面板对 `skill:cosyee:evolve` 发起结构评估，按第 13 节的对照草案核对方案；
- 批准后走 bug 模式改源码 assets 并提交，不走 apply。

## 顺序与派发

```
1 ─┬─ 2 ──┐
   ├─ 3 ──┤
   └─ 7 ──┼─ 8 ── 9（线稿可与 1 并行）── 11 ── 12
文字稿审批 ─ 4 / 5 / 6 / 10 ┘
```

- 第 1 部分最先做（单个 implement）。第 2、3、7 部分改的文件互不相交，并行派发。
- 第 4、5、6、10 部分涉及提示词文字：第 1 部分开工的同时我出文字稿，批准后派发。
- 第 9 部分：第 1 部分开工时同步出线稿；第 8 部分完成后接后端。
- 每部分由 implement 完成，自测通过后交 verify 独立验收；全部完成后由 verify 做一次端到端测试（开关开 / 关两种情况，claude、codex、acp 三种后端），再提交、推送、发版。

## 风险

- acp 系子代理并行时，命令原文匹配可能多条命中，此时这条按「无定位点」入库，`trace` 不可用。
- 改为软上限后，skill 可能逐渐变长，只能靠人工发起评估来收敛。
- 删除「## 问题反馈」后，模型可能报得更少，需要上线后按 `exec_issue` 的有效率观察。
- 迁移改写身份键，有可能把不同问题合并。迁移前有备份，也有单测。
