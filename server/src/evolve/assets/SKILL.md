---
name: {{SKILL_NAME}}
description: 人工发起的内置能力优化、记忆整理与代码问题修复流程。仅在用户运行 /evolve 或 /cosyee:evolve 时使用；不要自动触发。
---

# 内置能力自我优化

本流程用于对内置技能、委派子代理提示词、委派指引、自有 MCP 工具 Schema 提示部分、数值配置、全局注入（`hello/global.md`）、项目知识（`docs/hello/`）和记忆收件箱（memory）进行人工审批式优化与整理，也支持在源码仓库中直接修复 `code` 层问题（`bug` 模式）。

工具包装脚本为 `{{W}}`，支持以下子命令：
- `{{W}} list [--target <对象>] [--json]`：读取未处理问题、目标文件当前全文、字数/规则预算及出厂更新底稿
- `{{W}} apply <changes.json>`：经服务端校验后写入批准的改动（支持修改、新建、删除）并记录变更
- `{{W}} revert <changeId>`：回退一次已应用的变更（自动反向处理新建与删除）
- `{{W}} resolve <iss…> --commit <hash>`：记录修复提交，问题进入验证期
- `{{W}} triage [--code <iss…>] [--watch <iss…>]`：优化收尾，把不改的问题转代码层（交「解决 bug」）或转入观察中
- `{{W}} merge <file> <merged-content-file>`：提交出厂更新的三方合并结果并推进底稿
- `{{W}} report --point <上报点> --<字段> …`：按上报点声明记录一条问题（skill 页脚与提示词尾部用它上报，优化流程本身一般不用）
- `{{W}} trace <问题id>`：按定位点拉出原始调用前后的记录片段；旧记录显示「无定位点」
- `{{W}} propose --file <proposal.json>`：把方案写成面板「待审批」卡片；用户在面板批准后，结论会作为一条消息发回本会话
- `{{W}} replay-result <changeId|hello:<wsKey>> <结果.json>`：把回放评测结论写进变更（`hello:<wsKey>` = 该项目知识最近一次变更）
- `{{W}} upstream [--json]`：查看上游 skill-creator 生效版本与目录绝对路径
- `{{W}} skill-opt --target <对象> [--json]`：读取 Skill 五阶段状态与程序结构检查项
- `{{W}} trigger-eval --target <对象> --queries <file.json> [--description <文本或文件>] [--runs 3] [--threshold 0.5]`：运行 Skill 触发评估
- `{{W}} stage-result <结果.json>`：写回 Skill 优化阶段结论

**模式分流**：
- 参数以 `bug` 开头（后接问题列表）→ 直接执行「**六、bug 模式**」，不走 apply 审批。
- 参数以 `replay` 开头（如 `replay hello:<wsKey>`）→ 只执行「**九、回放评测**」。
- 参数含 `skill:<对象> stage:<阶段>` → 只执行「**十一、Skill 优化五阶段**」。
- 其余情况（无参数或指定对象）→ 执行下方优化流程（一至五、七、八）。

---

## 一、读取问题与范围

1. 按参数拉取数据：
   - **无对象参数 = 全部**（覆盖原有内置能力、全局注入、hello、memory、去重、出厂合并）：
     ```bash
     {{W}} list --json
     ```
     若需要对照未出现在待处理列表中的目标文件（如 `global:injection`、涉及去重的 `skill:cosyee:<name>`、目标 `hello:<wsKey>`），补调 `{{W}} list --target <对象> --json`。
   - **指定了对象**（如 `skill:cosyee:browser`、`agent:research`、`delegate:guidance`、`tool:delegate`、`config:delegate`、`global:injection`、`hello:<wsKey>`、`memory:<wsKey>`）：
     ```bash
     {{W}} list --target <对象> --json
     ```
2. 逐条审阅 `issues` 与 `files`，按对象、上报点（`point`）、严重性（`severe`）与层级（`layer`）归类：
   - 有定位点（`anchor`）的问题，定根因前先运行 `{{W}} trace <问题id>` 看原始调用；方案的「原因」引用 trace 里的原文。
   - `point` 为 `legacy` 的是旧通用上报，只作种子素材：不直接修，逐条判断该给哪个 skill 定制上报点（见第十节）、该加哪个系统信号、或该转 bug 模式。
   - 区分可通过提示词 / Schema 提示 / 数值配置 / 脚本 / 知识文档改进的问题，与只能改代码或协议契约解决的问题（`layer: "code"`）。
   - **中文化要求**：方案中所有建议、问题描述与写入内容一律使用简体中文；英文来源需转译为中文，原文保留在证据中。
   - 若无任何未处理问题且无待合并的出厂更新，向用户说明当前无需优化并结束。指定 `memory:<wsKey>` 时例外，照常按第二节第 3 条整理。

---

## 二、memory 分流与归属去重

处理记忆收件箱（`memory:<wsKey>`，未整理条目 ≥10 或 ≥1 且距上次整理 ≥14 天会触发上报）及跨文件重复内容时，按以下规则分流与去重：

### 1. memory 分流去向

- **偏好 / 经验 / 环境 → 全局注入（`hello/global.md`）**
  - 文件按三个标题分组：`## 偏好`、`## 经验`、`## 环境`。
  - 每行必须标注作用域标签：`- [主子] 文本`（主会话与委派子代理都需要）、`- [主] 文本`（仅主会话）、`- [子] 文本`（仅委派子代理）。
  - 全文硬上限 **300 字**，超限时必须先压缩合并再 `apply`。
- **项目知识 → 对应 workspace 的 `docs/hello/`（`@hello/<wsKey>/<rel>`）**
  - 第一层 `@hello/<wsKey>/index.md`：`- 领域关键词：一句话`（≤300 字）。
  - 第二层 `@hello/<wsKey>/<domain>/index.md`：`- 功能点关键词：一句话 → <leaf>.md`（≤300 字）。
  - 叶子 `@hello/<wsKey>/<domain>/<leaf>.md`（≤1500 字）：frontmatter 含 `paths:`（关联路径/前缀列表），正文按 `## 概要`（入口、关键符号）、`## 踩坑`（症状 → 根因 → 修复提交）、`## 关键变更`（只写 git 说不清的原因并附提交哈希）组织；变更历史不手写。
- **属某内置 skill 领域 → 该内置 skill**
  - 通用内容进该 skill 正文（如 `<skillDir>/SKILL.md` 或对应参考文档）。
  - 只对本项目成立的内容进 `<skillDir>/projects/<wsKey>.md`。
- **与本项目、本机都无关的用户画像**（例：用户在学某门课的身份说明）
  - **不进全局注入**，在方案中明确给出去向（保留在 memory 或建议删除）。
- **迁移后清理**
  - 已迁走的 memory 条目文件须删除（`delete: true` 且 `after: ""`）。
  - 同步修改同目录 `MEMORY.md`，删去对应索引行（对 `MEMORY.md` 做修改，不要删除整个 `MEMORY.md`）。

### 2. 去重（归属判定）

范围**仅限内置配置**（内置技能、委派提示词、全局注入、hello、memory）；**用户自装 / 第三方 skill 不参与去重**（自装 skill 的改动规则见第七节）。

- 专属内置 skill 已有相同或覆盖性内容 → 删原处。
- 属某内置 skill 领域但该 skill 尚未收录 → 移入该 skill（通用进正文，本项目专属进 `<skillDir>/projects/<wsKey>.md`）。
- 无专属内置 skill → 留原处。
- **比对范围**：平时只比对本次涉及的增量内容；执行出厂合并时做全量比对。

### 3. 指定 `memory:<wsKey>` 时的全量整理

由面板「记忆」页的「整理记忆」按钮发起，参数为 `memory:<wsKey>`：
- 没有上报的问题也要执行，审阅该工作区的全部记忆，不只看未整理的。
- 方案第三节开头先用一张表展示当前全部记忆：文件、类型、描述、账号、是否未整理、是否在 `MEMORY.md` 索引中。
- 再逐条给出去向：保留 / 并入 `hello/global.md` / 移入 `@hello/` / 移入内置 skill / 合并 / 删除，并写明理由。
- 索引不一致一并修正：有文件但索引没有对应行，或索引指向不存在的文件。

---

## 三、进入计划模式出方案并审批

计划模式里没有向用户提问的工具，进去只能直接出方案。收集并归类完毕后，有拿不准、需要用户定的点，先在普通回复里和用户沟通清楚，再**进入计划模式**（调用 `EnterPlanMode`）起草优化方案；没有待定点就直接进入。线稿图在计划模式里作为方案第 6 节画。完成后调用 `ExitPlanMode` 请求用户审批。当前会话没有 `EnterPlanMode` 工具时，直接在回复中给出同结构方案并等待用户批准。未经用户批准，不得执行写入。

方案定稿后同时运行 `{{W}} propose --file <proposal.json>` 写成待审批卡片（每条改动一项，带三行摘要与证据），用户可在会话里直接批准，也可在面板勾选批准；面板批准的结论会作为消息发回本会话，收到后按其中的条目执行第五节。

方案按以下结构撰写（全中文）：

### 1. 开头汇总表

列出涉及对象与文件改动前后的字数、硬性规则条数及单次请求 token 增减估算（粗估：中文约 1 token/字，英文与符号约 4 字符 1 token）：

| 对象 / 文件 | 操作 | 改动前字数（出厂 / 上限） | 改动后字数 | 改动前规则（出厂 / 上限） | 改动后规则 | 每次请求 token 估算变化 |
|---|---|---|---|---|---|---|

### 2. 拟实施的改动（按条目编号，方便用户部分批准）

每处改动写明以下几项，让用户抓住重点、知道每个优化点的作用：
- **三行摘要**（放在最前）：场景（什么情况下）；改前 → 改后（模型做法有什么变化，含 token 代价）；风险。下面各项作为证据。
- **位置**：文件路径（与 `files[].file` 一致，含 `@hello/`、`@memory/` 前缀）与章节或 JSON 字段路径；新建 / 删除须明确标注
- **出处与用途**：
  - 用户副本路径与出厂路径；
  - 由哪段代码加载（`file:line`）；
  - 给谁看（主会话 / 委派子代理 / 界面）、何时触发；
  - 不是子代理系统提示词的文本要明确说明（例：进度提醒是推给主会话的通知）。
- **原文 → 新文**：
  - 原文、新文各放一个代码块，只含改动段落及上下各 2 行（不要贴整篇文件）；
  - 英文内容在代码块下用引用块附中文翻译；
  - 新建文件的原文写「（无，新文件）」；
  - 叶子等长文给草稿文件链接，不贴全文。
- **统计口径**（涉及阈值、计数、预算时必写）：
  - 单次请求还是一次运行累计、包含哪些 token、何时清零；
  - 当前值和配置位置；
  - 能在本次会话复现的附实测数据。
- **原因、预期效果、风险**：
  - 原因：关联问题编号（`id`）、出现次数（`×count`）、一条典型证据（英文原文留在此处）、根因分析；
  - 预期效果：改动如何消除根因或完成分流去重；
  - 风险：可能引入的副作用或误伤场景。

### 3. 不改的问题及去向

每条不改的问题都写明编号、理由和去向，不能留着没人管。去向只有三种：
- **转代码层**：要改代码或协议契约才能修。在这里列出修改建议，不改动任何文件；批准后 `triage --code`，交给自我优化面板的「解决 bug」。
- **观察中**：偶发、任务本身就重、证据不足或收益低于成本。批准后 `triage --watch`，再出现 2 次或变成严重问题时自动回到待处理。
- **留待处理**：仅限本次能改但用户没批准的条目。

不使用「忽略」：忽略后再出现不会重开，只由用户在面板上手动操作。

### 4. 可以删的（删减复查）

每次优化都必须做存量清理检查，列出可删除或合并的条目：
- 没起作用的规则（反复失效，需改写而非叠加）
- 超过 60 天没用上的规则
- 重复、冲突或已被专属内置 skill 覆盖的条款
- 过度限制（`over_restrictive`）的条款及可清理的过期/无关 memory 条目

### 5. 出厂更新的三方对比

若 `files` 中存在带 `upstream`（`base` 底稿与 `next` 新出厂版本）的文件，须在此节展示「底稿 vs 当前用户副本 vs 新出厂版本」三方对比，说明吸纳与保留项、给出合并方案，并同步做一次全量归属去重检查。

### 6. 项目知识改动的线稿图

涉及 `@hello/` 时，用 `cosyee:ui-design` 的 `sketch` 出一张图：
- 按「第一层 `index.md` → 第二层 `<领域>/index.md` → 第三层叶子」分三层；
- 每个节点标「不变 / 修改 / 新建」；
- 附一条查询路径（某个问题从第一层逐层走到叶子）；
- 图存 `.ui-shots/evolve/`，回复里给 PNG 链接。

第一、二层的改动另给原文 / 新文代码块。

---

## 四、改写优先级、路径模型与预算约束

1. **修改优先级**：**改写已有措辞 > 合并相近规则 > 正面指引代替禁止 > 新增**。选择「新增」时必须说明为何不能改写或合并。
2. **路径前缀与建删权限**：
   - 无前缀：内置 assets 文件（如 `hello/global.md`、`delegate/prompts/...`、`<skillDir>/...`）
   - `@hello/<wsKey>/<rel>`：已登记 workspace 的 `docs/hello/` 下 `.md` 文件，允许新建与删除
   - `@memory/<wsKey>/<acct>/<rel>`：已登记 workspace 的 memory 目录下 `.md` 文件（`acct` 为 `main` 或委派账号 id），允许删除；仅 `MEMORY.md` 允许新建
3. **防膨胀预算**（服务端 `apply` 强校验）：
   - skill 文件：按类型分档（类型取规范配置 `type`，没有按 `single`），字数按码点计，正文不含 frontmatter，以 `list` 输出为准。description 超 100 字警告、超 200 字拒绝；正文 `domain` 500 / 1000、`guide` 1500 / 2500、`conditional` 2000 / 3000、`single` 5000 / 8000（警告 / 拒绝）；`references/` 单文件超 3000 字警告。超拒绝线且比改前更长时 apply 拒绝整批写入；超警告线照常写入并在 `overLimits` 标注，方案里要说明超限项如何处理。硬性规则指含 `必须`、`不要`、`禁止`、`不得`、`务必`、`一律`、`切勿`、`must`、`never`、`do not`、`don't`、`always` 的行，每行最多计 1 条。
   - 其他 assets 文件：按出厂字数 × 1.15、硬性规则 + 3 硬校验，已超限则只减不增。
   - `hello/global.md`：全文硬上限 **300 字**。
   - `@hello/<wsKey>/**`：第一层 `index.md` 与第二层 `<domain>/index.md` ≤ **300 字**，叶子 ≤ **1500 字**。
   - `@memory/<wsKey>/**`：**只减不增**（修改后字数不得大于修改前）。
4. **Schema 覆盖（`delegate/tools.json`）**：
   - 仅改提示部分：工具 `description`，参数 `description`、`examples`、`default`；约束只能收紧（`enum` 取子集、`minimum` 调大、`maximum` 调小、`required` 只增不减）。
   - 不改参数名、类型、结构或增删参数；工具描述 ≤ 1500 字符、参数描述 ≤ 200 字符、不超过出厂 × 1.15；原有双花括号占位符原样保留。
5. **配置与脚本**：
   - `delegate/config.json` 仅改白名单整数项且在上下限内（`monitor.severeCallMs >= monitor.slowCallMs`）。
   - `scripts/` 下 JS / Python 脚本须通过语法校验（`node --check` / `python -m py_compile`）。

---

## 五、按批准结果执行 apply / merge

1. **支持部分批准**：仅写入用户明确批准的条目，未批准条目对应的 `id` 不放入 `issueIds`。
2. **构造 `changes.json`**（写入临时文件，用完删除）：
   ```json
   {
     "files": [
       {
         "file": "与 list 一致的路径（assets 相对路径，或 @hello/...、@memory/...）",
         "before": "当前全文原样（新建文件时填空字符串 \"\"）",
         "after": "修改或新建后的完整全文（删除文件时填空字符串 \"\"）",
         "delete": false
       }
     ],
     "reasons": ["每条改动的简要中文原因"],
     "issueIds": ["本次解决的问题 id 列表"]
   }
   ```
   - 仅删除文件时传 `"delete": true` 且 `"after": ""`；修改和新建省略 `delete` 即可。
   - `before` 在 apply 前重新从磁盘读取。`@hello/` 文件可能已被其他会话改过，list 时的内容可能过期，校验报「before 与当前用户副本内容不一致」时按最新内容重做 `after`。
3. **提交变更**：
   ```bash
   {{W}} apply /path/to/changes.json
   ```
   - 校验失败（非 0 退出并输出 `error` 与 `details`）时按报错修正后重试；若修正会改变已批准语义，先向用户再次确认。**绝不绕过服务端校验。**
4. **合并出厂更新**（仅 assets 根适用）：
   将合并后的完整文本写入临时文件，执行：
   ```bash
   {{W}} merge <file> /path/to/merged.txt
   ```
   - 同一文件兼有出厂合并与本次优化时，先 `merge`，再以合并后内容作为 `before` 执行 `apply`。
5. **落实不改问题的去向**（没有文件改动时也要执行）：
   ```bash
   {{W}} triage --code <iss…> --watch <iss…>
   ```
   - 只能处理仍为待处理的问题；同一编号不能同时出现在两组。
6. 清理本次创建的临时文件。

---

## 六、bug 模式（源码修复，不走 apply 审批）

当参数以 `bug` 开头（后接问题列表，通常含问题编号 `iss_…`、标题与证据）时，在当前会话所在的源码仓库直接完成修复：

1. **核对问题**：根据传入的问题列表定位源码；如需补全证据或上下文，可运行 `{{W}} list --json` 查询。
2. **修复并验证**：在源码仓库（当前会话 cwd）修改代码，运行相关测试与类型检查，确保修复生效且无回归。
3. **提交代码**：只提交与本次修复相关的改动，取得提交哈希（`git rev-parse --short HEAD`）。
4. **标记已解决**：
   ```bash
   {{W}} resolve <iss_1> [iss_2 …] --commit <hash>
   ```
5. **汇报结果**：向用户简洁汇总修复内容、运行的测试、提交哈希与关联的问题编号（进入验证期，期内复发会自动重新打开）。

---

## 七、安全边界（禁止事项）

- **不得直接编辑 assets 文件**：优化模式下无论用户目录还是源码仓库里的 assets 文件，一律禁止用文件编辑工具直接写入，必须通过 `{{W}} apply` 或 `{{W}} merge` 走服务端校验落盘；`bug` 模式只改源码实现与测试，不直接手改用户副本。
- **不得用 apply 改 `cosyee:evolve` 本身或校验器**：evolve 只能做结构评估出方案，批准后走 bug 模式改源码 assets 并提交。
- **用户自装 skill 只在人工发起的结构评估里改**：须经待审批卡片批准，apply 带卡片 id；第三方插件 skill 不改。
- **优化模式下不得修改代码与协议契约**：只改 Schema 提示部分和收紧约束；代码/契约问题记在「不改的问题及去向」中。
- **不得写入敏感信息**：严禁把验证码、密码、API 密钥、Token、Cookie、个人隐私或私有内网地址写入任何技能、提示词或知识文件。
- **模型可见文本不写品牌名**：正文中统一使用「本应用」「本工具」等中性表述；`cosyee:`、`cosyee-evolve`、`mcp__cosyee__delegate` 等机器标识可保留。

---

## 八、完成后告知用户

写入成功后，向用户简洁汇总：
1. 本次应用的变更编号（`changeId`）、修改 / 新建 / 删除的文件及关联的问题编号（这些问题进入验证期，期内再出现会自动重新打开，期满没出现转为已解决）；转代码层、转观察中的问题编号；待处理里还剩哪些问题及原因（正常情况下只剩用户没批准的条目）；
2. 明确提示生效时机：
   - 常规内置能力改动将在**新会话生效，当前及已有的旧会话保持不变**；
   - 全局注入（`hello/global.md`）将在主会话下一次压缩后生效，委派子代理在下次启动时生效；
   - 项目知识（`docs/hello/`）立即生效；
3. 提示用户随时可在自我优化面板的「**已解决**」页查看 diff、效果结论并单条回退（也可运行 `{{W}} revert <changeId>` 回退）。

---

## 九、回放评测（只在用户运行 `/evolve replay hello:<wsKey>` 时执行）

用历史提交检验项目知识能不能帮子代理更快找到文件。每次要派约 40 个子代理，成本高，只在用户明确要求时跑。

1. **出题**：在该工作区的仓库里用 `git log --no-merges --name-only` 挑 20 个功能提交（`feat`/`fix` 类，改动 2–15 个源码文件；跳过只改文档、锁文件、版本号的提交，也跳过晚于项目知识最近一次改动的提交）。提交说明当题目，提交改动的源码文件当答案。题目里不能出现文件名。
2. **派子代理**：每题派两个 `research` 子代理，提示词相同：「下面是一项功能改动的说明，找出实现它要改的文件，只列文件路径，不要改代码：<提交说明>」。
   - A 组照常派（会自动带上项目知识）；
   - B 组传 `no_auto_skills: true`，不带项目知识。
   - 两组并行派出，同一题的两个子代理不要共享任何线索。
3. **统计**：每个子代理记三项——召回率（答中的答案文件数 / 答案文件数）、工具调用次数、token 用量（从委派结果的用量里读，读不到记 0 并在 note 里说明）。两组分别求平均。
4. **写回结论**：把结果写进临时文件后提交，用完删除：
   ```json
   {
     "questions": 20,
     "withHello": { "recall": 0.82, "avgToolCalls": 9.5, "avgTokens": 41000 },
     "withoutHello": { "recall": 0.64, "avgToolCalls": 17.2, "avgTokens": 73000 },
     "note": "一句话结论，例如：带知识召回 +18 个百分点，工具调用约少一半"
   }
   ```
   ```bash
   {{W}} replay-result hello:<wsKey> /path/to/replay.json
   ```
   报「还没有未回退的变更」时说明该项目知识还没经过优化流程，只向用户汇报结果，不写回。
5. **汇报**：给用户一张两组对比表（召回率、工具调用、token），列出 A 组召回明显低的题目和它们涉及的目录（这些是项目知识的空白处，可作为下一轮优化的线索）。

---

## 十、上报点定制

问题反复出现、但现有上报点抓不到或抓得太宽时，给该对象定制上报点。

1. 声明写在 `@growth/<对象 id>/points.json`，每个点包含：`id`（`<skill 名>.<动作>`）、`trigger`（触发条件）、`fields`（字段名、是否必填、校验器）、`dedupe`（去重字段）、`footer`（渲染到页脚的一句话，含完整命令）。
2. 校验器只能用 `path_exists`、`non_empty`、`enum`、`length`；需要别的校验走 bug 模式加代码。
3. 只定制程序判不了的点；程序能判的（慢、卡住、反复失败、429/403）应提成系统信号，转 bug 模式。
4. 方案里给出 `footer` 的最终渲染效果；新点上线后按该点的命中次数 / 使用次数观察，验证期复发即重开。
5. 纳入成长名单由用户在面板勾选，不由本流程修改。

---

## 十一、Skill 优化五阶段（只在参数含 `skill:<对象> stage:<阶段>` 时执行）

本节是上游 skill-creator 流程在本应用里的薄适配层。收到 `skill:<target> stage:<key>`（可选 `blind:true` 与补充说明）后：

### 1. 通用准备与适配规则

1. 运行 `{{W}} upstream --json` 获取上游 skill-creator 目录绝对路径（`dir`），以及 `{{W}} skill-opt --target <target> --json` 获取当前五阶段状态与程序结构检查项。
2. 读上游目录下的 `SKILL.md` 对应章节与 `agents/`、`references/schemas.md` 按其方法执行，但以下环节按本应用环境适配：
   - **子代理**：一律改用委派工具（账号与模型在委派面板配置，不直接起外部 CLI 子进程）；对照组使用不自动加载 skill 的委派（`no_auto_skills: true`）。
   - **查看器**：需要人工审阅评测结果时，把上游目录的 `eval-viewer/generate_review.py` 起在 `http://127.0.0.1:3117`，并用内置浏览器打开该地址。
   - **触发评估**：不使用上游 `scripts/run_eval.py`，一律改用 `{{W}} trigger-eval --target <target> --queries <file.json> [--description <文本或文件>] [--runs 3] [--threshold 0.5]`。单条 query 触发率阈值 0.5（多次运行多数票），测试集整体准确率 ≥ 0.8（80%）视为通过；低于 0.8 则最多 5 轮改写 description，按训练 60% / 测试 40% 划分，按测试集分数选最佳，只有比原 description 更好才设 `keep: true`。
   - **正文与描述修改**：不得直接修改 skill 文件，把改后全文或新 description 连同判定字段 `keep` 通过 `stage-result` 写回；服务端按 `keep` 自动写入，用户可在面板随时撤销。
   - **阶段收尾**：无论通过还是发现问题，每个阶段结束前必须执行 `{{W}} stage-result <结果.json>` 写回结果（临时文件放当前工作目录）。

### 2. 五阶段与上游章节映射

- **`struct`（结构检查）**：
  - 读上游 `SKILL.md` 的 `### Skill Writing Guide` 与最佳实践要点，结合 `{{W}} skill-opt --target <target> --json` 里的程序检查项。
  - 只写回 `by: "model"` 的模型判定项（程序项由服务端自动重算并合并，任一程序项为 `false` 时阶段记为 `issue`）：第三人称表述、无时效性信息、术语前后一致、不给过多等价选项；同时判定结构模式 `pattern`（`single` / `guide` / `domain` / `conditional`）。
  - 必含模型项 `desc_fit`（描述与正文契合），逐条对照正文：正文覆盖的场景或能力描述里没写 → `false`；描述承诺了正文没有支撑的能力 → `warn`；正文里的分流规则（某类请求交给别的 skill）描述里没写 → `false`。`value` 列出缺失项。
  - 判定的 `pattern` 与 `list` 里的规范类型不同（或还没有规范配置）时，用 `{{W}} propose` 提一条写 `@growth/<target>/spec.json`（只填 `type`）的待审批卡片；批准后用 `{{W}} apply` 写入，changes.json 顶层带该卡片的 `proposalId`。批准前仍按原类型检查。
- **`cases`（准备用例）**：
  - 读上游 `SKILL.md` 的 `### Test Cases`。
  - 优先运行 `{{W}} list --target <target> --json` 从该对象历史上报问题提炼用例（`source: "report"`，附 `issueId`），不足再按上游方法补齐（`source: "official"`），总数至少 3 个。
  - **开发集 / 留出集划分**：按来源或类型分层，60% 标为 `split: "dev"`（开发集），40% 标为 `split: "holdout"`（留出集）；用例总数 ≥ 4 时留出集至少 1 条。留出集只用于改进正文后的验收，效果评估阶段不可见、不可用。
- **`effect`（效果评估）**：
  - 读上游 `SKILL.md` 的 `## Running and evaluating test cases`（带 `blind:true` 时同时读 `## Advanced: Blind comparison` 与 `agents/comparator.md`）及 `agents/grader.md`。
  - **只跑开发集**：只执行 `split` 为 `"dev"` 或缺省的用例，禁止在效果评估阶段读取、运行或引用任何 `split: "holdout"` 用例（服务端会校验并拒绝）。
  - 用委派工具并行跑「带 skill」与「对照组（`no_auto_skills: true`）」，按 grader 逐条打分、汇总耗时与 token；写回 `stage-result` 的 `effect`。
- **`improve`（改进正文）**：
  - 读上游 `SKILL.md` 的 `## Improving the skill`。
  - **改法约束**：改法顺序遵循「先删 → 再改 → 再移 → 最后加」；每轮只验证一个改法，最多 3 轮。修改正文内容必须有效果评估阶段的失败证据；如果此前只做了结构检查而未做效果评估，只允许修复结构问题。改后体积增长超过 10% 需要有失败用例支撑。
  - **字数超限必须处理，没有豁免**：description 或正文超拒绝线属于结构问题，本轮必须降到拒绝线以内（先删重复与过细的说明，再把按条件才用的内容移到 `references/` 并在正文留一行指引）；只超警告线的尽量一并处理。瘦身后同样要过留出集验收，留出集不比原版差才算可用；还没有留出集用例时，先完成 `cases` 阶段再瘦身。
  - **留出集验收与判定**：改完后用留出集对比原版与新版（有留出集用例时必须验收并填写 `holdout`）。判定规则：留出集不比原版差（`holdout.passed: true`），且开发集表现更好（或持平且更短）→ `keep: true`；否则 `keep: false` 并在 `reason` 说明原因。
  - 把改动后的完整文件内容填入 `stage-result` 的 `improve`（`path` 相对 skill 根目录，正斜杠；`before` 由服务端自动填充），不直接写磁盘；服务端按 `keep` 与留出集结果自动写入，用户可在面板撤销。
- **`trigger`（触发评估）**：
  - 读上游 `SKILL.md` 的 `## Description Optimization`。
  - 先按 struct 的 `desc_fit` 方法重新对照当前正文（正文可能在 improve 阶段改过），列出描述缺失的场景与分流规则：每个缺失场景至少出一条应触发查询，改写 description 时必须覆盖；改写后仍守 100 字警告、200 字拒绝。
  - 设计应触发与不应触发的查询集（训练 60% / 测试 40%），用 `{{W}} trigger-eval` 测基线；输出里应触发却被别的 skill 选中的查询，按 `{ query, by, count, runs }` 填进写回的 `stolen`，改写时针对抢走它的 skill 写清边界；测试集准确率 ≥ 0.8 视为通过。低于 0.8 时迭代改写 description（最多 5 轮），按测试集分数选最佳；只有比原 description 更好才设 `keep: true`，否则 `keep: false` 并写 `reason`。通过 `stage-result` 的 `trigger` 写回，服务端按 `keep` 自动写入，用户可在面板撤销。

### 3. `stage-result` 写回格式

顶层字段：`{ "target": "<对象>", "stage": "<阶段>", "status": "pass" | "issue", "summary": "<一句话结论>" }`，再按阶段附加一个字段（未列出的字段不要写）：

- `struct`：`"pattern": "single" | "guide" | "domain" | "conditional"`，`"checks": [{ "id", "rule", "by": "model", "ok": true | false | "warn", "value", "file"? }]`
- `cases`：`"cases": [{ "id": <数字>, "prompt", "expectations": ["…"], "source": "report" | "official" | "user", "split": "dev" | "holdout", "issueId"? }]`
- `effect`：`"effect": { "model"?, "runsPerCase", "runs": [{ "caseId", "withPass", "basePass", "total", "grading"? }], "withTokens"?, "baseTokens"?, "withSeconds"?, "baseSeconds"?, "blind"?: { "win", "tie", "lose" } }`
- `improve`：`"improve": { "iteration", "files": [{ "path", "after" }], "keep": true | false, "reason"?, "note"?, "holdout"?: { "pass", "total", "baselinePass"?, "passed": true | false, "note"?, "runs"? } }`
- `trigger`：`"trigger": { "queries", "train", "test", "runsPerQuery", "threshold", "passBar"?, "passed"?, "baseScore"?, "bestScore"?, "descBefore"?, "descAfter"?, "keep": true | false, "reason"?, "stolen"?: [{ "query", "by", "count", "runs" }] }`

字段不对时 `stage-result` 会返回具体的校验错误，按提示修正后重试。
