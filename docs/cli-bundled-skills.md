# Claude Code 自带 skill 梳理（CLI 2.1.333）

用途：判断哪些自带 skill 在本应用里有价值，并为后续把它们整合进内置 skill 提供依据。

- 原文提取位置：`~/.cosyee/reference/cli-bundled-skills/2.1.333/`。`*.md` 是正文全文；`*.js.txt` 是注册点附近的 JS 片段，提示词由模板拼出。
- 提取脚本：`~/.cosyee/reference/cli-bundled-skills/dump.py`。正文以 zstd 帧的形式嵌在 `claude.exe` 中，偏移会随版本变化。CLI 升级后要重新定位偏移，并对比正文的变化。
- 模式的含义：
  - 开：模型可以自动调用，描述常驻上下文。
  - 手动：只能用 `/名字` 调用，不占上下文。
  - 关：模型和 `/` 菜单都看不到。
  - **只有「开」的 skill 会影响日常处理质量。**

## 速览

| skill | 模型自动调用 | 描述常驻 | 本应用可用 | 关掉损失 | 建议 |
|---|---|---|---|---|---|
| code-review | 是 | ~750 字符 | 可（无 ReportFindings，降级为文本报告） | 明显 | 开 → 整合 |
| simplify | 是 | ~180 | 可 | 明显 | 开 → 整合 |
| security-review | 是 | ~76 | 可（但 diff 范围有盲区，见下文） | 小 | 开 → 整合 |
| verify | 否（受灰度开关控制） | ~480 | 部分（默认驱动工具本机没有） | 明显 | 手动 → 整合 |
| run | 是 | ~370 | 部分（同上） | 小 | 手动 → 整合 |
| init | 是 | ~100 | 部分（AskUserQuestion 已停用，会写托管配置） | 小 | 手动 → 整合 |
| debug | 否 | 0 | 可 | 小 | 手动 |
| claude-api | 是 | ~1150 | 可（仓库不用 SDK） | 小 | 手动 |
| dataviz | 是 | ~1000 | 可（只在画图表时有用） | 小 | 手动 |
| batch | 否 | 0 | 部分 | 小 | 隐藏 |
| doctor | 否 | 0 | 部分（会改托管配置） | 小 | 隐藏 |
| update-config | 是 | ~650 | 部分（会改托管配置） | 小 | 隐藏 |
| fewer-permission-prompts | 是 | ~180 | 部分（会改托管配置） | 小 | 隐藏 |
| keybindings-help | 是（仅模型） | ~240 | 否 | 无 | 隐藏 |
| loop | 是 | ~340 | 否 | 小 | 隐藏 |
| schedule | 是 | ~470 | 否 | 无 | 隐藏 |
| send-to-project | 否 | 0 | 否 | 无 | 隐藏 |
| design-sync | 否 | 0 | 否 | 无 | 隐藏 |
| design（artifact-design） | 是（仅模型） | ~200 | 边缘 | 小 | 隐藏 |
| plugin-authoring | 是 | ~270 | 否 | 小 | 隐藏 |
| workflow-authoring | 是（Workflow 可用时） | ~230 | 否 | 小 | 隐藏 |
| claude-approvals | 是 | ~466 | 否 | 无 | 隐藏 |
| run-skill-generator | 否 | 0 | 否 | 无 | 隐藏 |

## 开发流程类（整合候选）

这 6 个是后续合并成内置开发流程 skill 的素材。下面每项记录了**值得保留的方法**和**在本应用里必须改造的地方**。

### code-review：找正确性 bug
- 作用：审查当前 diff、PR 号、分支或路径，找出正确性 bug，以及违反 CLAUDE.md 规则的地方。
- 可借鉴的方法：
  - 分 low 到 max 几个档位，按 diff 行数决定派几个 finder 子代理。
  - 汇总后去重，只报能复现的问题，按严重度排序。
  - 记住用户上次选的档位。
  - max 档只有用户明确要求时才用。
- 参数：
  - `--fix`：直接修改工作区。
  - `--comment`：把结论发到 PR。
  - `--max-findings`：限制条数。
  - `ultra`：云端审查，本应用不可用，会回退到本地审查。
- 本应用要改造的地方：
  - ReportFindings 已停用，只能走文本报告分支。
  - 子代理目前用 Agent 工具，整合时可以改为走委派。
  - 结束时会建议调用 `/verify`，整合后要指向新入口。

### security-review：找安全漏洞
- 审查内容：只看**本分支新引入**的安全问题，已有问题不报。审查前先用 `git status`、`git diff --name-only origin/HEAD...`、`git log origin/HEAD...`、`git diff origin/HEAD...` 取范围。
- 检查类别：
  - 输入校验：SQL、命令、XXE、模板、NoSQL 注入，路径穿越。
  - 鉴权：绕过、越权、会话、JWT。
  - 加密与密钥：硬编码密钥、弱算法、随机数、证书校验。
  - 代码执行：反序列化、eval、XSS。
  - 数据暴露：日志里的敏感数据、PII、接口泄露、调试信息。
- 可借鉴的方法：
  - 三个阶段：先摸清仓库已有的安全模式，再对比新代码，最后追踪数据流。
  - 置信度低于 0.8 的不报。
  - 一组硬排除项：DoS、资源耗尽、限流、磁盘上的密钥、非关键字段的校验等。
  - 先派子任务找漏洞，再并行派子任务过滤误报。
  - 输出格式固定：文件:行、严重度、类别、利用场景、修复建议。
- **盲区**：`origin/HEAD...` 只覆盖「已提交、未推送」的提交，不含工作区和暂存区的改动。本仓库习惯直接提交并推送到 main，推送后再跑看到的是空 diff。整合时范围要改为「工作区 + 暂存区 + 未推送的提交」，或者允许指定范围。

### simplify：质量清理
- 作用：只做质量清理，不找 bug。找 bug 是 code-review 的事。
- 可借鉴的方法：
  - 从 Reuse、简化、效率、抽象层级四个角度并行派审查代理。
  - 去重后**直接修复**，而不是只提建议。
  - 最后汇报改了什么、跳过了什么。
  - Agent 不可用时退化为单遍审查。
- 本应用：可以直接用。和 code-review 的职责边界要保留。

### verify：在真实应用里验证
- 作用：把改动在真实的用户路径上跑一遍。
- 可借鉴的方法：
  - 先确定 diff 范围，再找到用户会接触的界面（CLI、HTTP 或 GUI）并实际驱动到那里。
  - 至少做一次越界测试。
  - 结论按 PASS / FAIL / BLOCKED / SKIP 给出并附证据，「拿不准就判 FAIL」，不接受部分通过。
  - 明确禁止用跑测试、类型检查、import 后调用来代替。
- 本应用要改造的地方：
  - GUI 驱动默认用 xvfb 或 Playwright，本机都没有。改为用内置浏览器 skill 驱动 Web UI，桌面端用截图。
  - 首次成功后会把配方写进 `.claude/skills/verify/SKILL.md`。整合时要决定是否保留这个行为。

### run：启动应用并实际操作
- 作用：「运行」指启动真实应用并实际操作，不是跑测试。启动后必须操作到用户能看到结果，并截图为证，空白画面算启动失败。
- 会先找仓库里已有的 `run-*` skill，没有就按项目类型套模板，覆盖 CLI、server、TUI、Electron、浏览器和库。
- 本应用要改造的地方：和 verify 相同，驱动工具换成内置浏览器。可以和 verify 合并成「启动 + 驱动 + 取证」这一条通路。

### init：生成 CLAUDE.md
- 作用：扫描仓库（manifest、README、CI、已有的规则文件），采访用户后生成 CLAUDE.md，原则是「只写 Claude 不知道就会做错的内容」。还会配置 skill 和 hooks。
- 本应用要改造的地方：
  - AskUserQuestion 已停用，采访要改为文字提问。
  - 不要写 `.claude/settings.json` 的 hooks，也不要调用 update-config，因为配置由应用托管。

### 整合方式
1. 新的内置 skill 落地后，在 `server/src/claude/manager.ts` 的 `BUILTIN_OVERLAP_SKILLS` 里把原版映射到新 skill，原版会自动强制关闭并隐藏。
2. 模型能看到的文本（描述、正文）不写品牌名。
3. 描述要窄，只写准确的触发场景。claude-api 是反例：它的触发条件是「提到 Claude/Anthropic 就先读」，在本应用里几乎每句话都会命中。
4. 审查、清理、安全、验证四个入口可以分成子命令，共用一套 diff 范围规则：工作区 + 暂存区 + 未推送的提交，可以指定范围。
5. 子代理统一走委派，后端由委派自己选择。

## 其余保留为手动的

- **debug**：打开 CLI 调试日志，给出日志尾部、daemon 状态和 settings 路径，再分析 ERROR 和 WARN。只在 CLI 本身出故障时用。
- **claude-api**：Anthropic SDK 参考，正文约 112KB，另有大约 60 个参考文件，内容包括模型 id、价格、流式输出、tool use、缓存、迁移。触发条件太宽，不能设为「开」。
- **dataviz**：画图表的方法论，包括选图形、按职责配色、调色板校验脚本和交互层。只在画图表时有用。

## 隐藏的原因

| skill | 原因 |
|---|---|
| loop | 定时循环依赖 CronCreate，动态模式依赖 ScheduleWakeup，两者都已停用 |
| schedule | 云端定时任务依赖 RemoteTrigger 和 AskUserQuestion（都已停用），还需要 claude.ai 登录 |
| send-to-project | 依赖 SendToProject 和 SendToProjectContext（都已停用），还需要终端确认面板 |
| design-sync | DesignSync 已停用；claude.ai/design 将在 2026-12-14 关停 |
| design（artifact-design） | 只用于 claude.ai Artifact，本应用没有 Artifact 界面。注意它和 `/design` 管理命令不是同一个注册项 |
| keybindings-help | 正文写明只对终端版 Claude Code 有效，本应用的界面不读 `keybindings.json` |
| plugin-authoring | 写的是 CLI 终端、桌面版、VS Code 界面的 mod，本应用显示不了，误触发会误导 |
| workflow-authoring | 本应用里没有 Workflow 工具，委派后端也禁用了它，编排走的是委派 |
| claude-approvals | 需要 GitHub 团队版或企业版的 Claude Approvals App |
| run-skill-generator | 假设运行在 Linux 容器里（需要 apt、xvfb、tmux、chromium-cli），还会往仓库写文件并提交 |
| batch | 拆出 5–30 个 worktree 子代理、各开一个 PR，和委派重复，也不符合单人本地开发的习惯。不能自动调用 |
| doctor | 检查 CLI 安装和配置时会改 `~/.claude/settings.json` 和 `~/.claude.json`，这两个文件由应用托管；确认环节依赖 AskUserQuestion |
| update-config | 直接改 settings.json（hooks、权限、env），会和托管下发冲突；遇到歧义时依赖 AskUserQuestion |
| fewer-permission-prompts | 扫描历史会话后把只读命令写进项目 `.claude/settings.json` 的 allow 列表，和应用自己的授权机制叠加 |
