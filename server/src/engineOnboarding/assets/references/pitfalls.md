# 2026-12-12 端到端实测陷阱

## 通用陷阱（与新引擎协议无关，照抄会踩）

- **「不表态」被当成拒绝**：hook 或审批回调返回空对象时，CLI 可能视为 deny，表现为工具全被拒且原因为空。不拒绝的分支必须显式返回 allow。接新引擎第一件事：用 fake 确认「不处理」的语义。
- **异步顺序不是选择顺序**：并发拉模型表时连点会显示旧账号的表。用请求序号加账号双重校验，丢弃过期响应。
- **按 cc 模型名形状校验会丢数据**：模型名带斜杠（provider/model）时，套 cc 的正则会把整条配置丢弃，表现为重启后配置丢失。持久化加载要按 engine 分开校验。
- **硬编码模型表会误拒**：不同账号可用模型不同，静态表只用于界面兜底。校验用按账号拉取的动态列表，保存接口与交接设置两处都要改。
- **一次调用一处校验不够**：改校验逻辑时全文搜 validate 相关调用点，`POST /api/defaults` 与交接设置是两处独立的入口。
- **测试按事件等，不要睡固定时长**。fake 必须模拟严格行为（缺字段即拒、非法名整服失效、配置被拒后仍能继续对话），宽松 fake 会掩盖缺陷。

## 平台差异：卡片与纪要

- 引擎对宿主桥上阻塞调用有超时（实测某引擎 3 分钟）时，可能等用户超时的卡一律传 `immediate: true`：工具立即返回「等待用户回应，结果下一轮送达」，答复后注入。没有超时的引擎传 `immediate: false`，与 cc 一致（工具结果带回反馈）。接新引擎先测有没有超时。
- 轮间注入：cc 每轮注入纪要，其他引擎只在压缩成功后注入一次。压缩失败、续接、换号三种情况都要测不能重复注入。
- 计划模式不能一刀切拒绝权限请求，否则提交方案的桥工具也被拒、方案卡出不来。只拒写类与危险命令；注意权限请求里的工具名可能带 `server/` 前缀。

## 真实服务复测

`agy` 会话 `499bb9fe` 以下项目全部通过。

- record_decision、原生工具、confirm_intent 意图卡、delegate、压缩后纪要注入、工具名按 cc 名渲染。
- ExitPlanMode 方案卡驳回与批准，计划模式拒绝写入且允许 ls。
- 模型菜单按账号显示，切换到不可用模型被 validate 拒绝，进程未崩溃。重启恢复、换号、额度均通过。

## 方案卡已驳回，模型却先结束当前轮

`agy` 的 ExitPlanMode 即时返回方案卡，用户答复通过隐藏续轮送达：驳回时模型先结束当前轮，下一轮收到反馈后修改并再次提交方案。pi 适配器（`engine/adapters/pi/`）工具调用阻塞到用户答复，反馈直接作为工具结果返回，与 cc 一致。验收 `agy` 时追踪同一张卡的 toolUseId，核对下一轮反馈与重新提交的方案。

## `agy` 的 hook 不生效或所有调用都被拒

- `agy.exe` 自行经 `cmd /c` 执行 hook，cwd 为 `<geminiDir>/config`，单独构建环境。进程拿到的 `COSYEE_*` 不会传给 hook。读 stdin payload 的 conversationId，查 `<geminiDir>/config/cosyee-main-hooks/<conversationId>.json`。实测 conversationId 等于 session/new 返回的 sessionId，别用应用 sid。new/load 后登记，退出按 URL 注销，避免旧进程删掉新登记。
- 同事件按顺序执行，拒绝会短路。委派守卫放在主 hook 前，已登记的主会话放行，未登记的先验委派白名单。主 hook 只转发已登记会话。PreToolUse 必须显式输出 decision，取 allow、deny、ask 或 force_ask。`{}` 会被拒，报 `tool call denied by pre-tool hook:` 且 reason 为空。主 hook 未命中或转发失败时 PreToolUse 返回 `{"decision":"allow"}`，其他事件可返回空对象。
- 计划模式不能拒绝所有 ACP 权限请求。按 `cosyee/ExitPlanMode` 等实际名称识别桥工具。计划模式常规权限检查之外只拦写类、PowerShell 和不安全的 Bash，验收要同时测写入被拒和方案能提交。

## 工具缺失或名称重复

- CLI 拼成 `mcp_<server>_<原名>`，总长 ≤128，字符只能是 `[A-Za-z0-9_-]`。一个违规就会让整个 server 不加载。先检查 tools/list 全集。
- `agy` 桥选 bare，若列 `mcp__cosyee__xxx` 会出现双层前缀。提示写 `mcp_cosyee_*`，shaper 调 ccTool 循环剥前缀。四个原生形态工具 Skill、EnterPlanMode、ExitPlanMode、AskUserQuestion 还原为裸名，编排工具还原为 `mcp__cosyee__*`。
- pi 用 `--mode rpc` 加 `-e ext/cosyee-pi.mjs`，kit 工具经本地 WS 代理。传 `--append-system-prompt` 和 `--no-skills --no-extensions --no-mcp`。AskUserQuestion 消失先查用户 state.json 的 disabledTools，保留用户设置。

## 模型、额度和纪要

- `agy` 不同账号可用模型不同，硬编码会报 `Unknown model ID`。按可执行文件与账号经新引擎探测，`GET /api/engines?account=<id>&refresh=1` 强刷。Manager 按引擎和账号保留最近非空表，静态兜底仅展示，表未知仅验形状。set_mode、set_model、set_config_option 失败不能杀进程，按确认结果回写，启动模型不可用取 currentModelId。
- pi 用完整 provider/model，查询失败时 engineList 可写空表。无额度接口（`quota:null`），仍须识别 429 并停止。
- 压缩成功后，宿主通过 `compactContext(after)` 取回纪要：`renderNotes` 给非空的 `notes.md` 原文加上【纪要】标题，空纪要不注入。cc 的 `SessionStart(compact)` 与宿主压缩流程不能重复注入。分别测压缩失败、续接、换号，不得重复添加。

## codex 主会话

- 桥选 `bare`。codex 自带 `mcp__cosyee__`，选 cc 会重复加前缀。
- Codex 可通过 `mcpServer/elicitation/request` 审批 MCP 工具。仅对宿主桥设置 `default_tools_approval_mode = "approve"`，计划模式和权限 gate 放在宿主工具桥的 `tools/call` 分发前。普通 elicitation 仍拒绝。
- 宿主压缩等 `turn/completed`，仅 completed、未取消、无 error 和失败条目才算成功。成功后纪要只注入一次。
- fork / rewind 只能按整轮切分。以插话为目标返回 400。
- 隐藏注入优先走 `thread/inject_items`，即使回退到拼接输入也不能写进用户转录。
- 卡片工具结果与计划回复统一经 `engine/shared/planReply.ts` 与 `engine/host/appTools.ts` 输出，文案与 cc 一致。

## 回归

让 `agy` 的 fake.mjs 和 pi 的 fake-pi.mjs 模拟真实协议的严格行为。覆盖缺 decision 拒绝并短路、非法工具名整服失效、配置拒绝后继续对话。按事件等结果，宽松 fake 会掩盖缺陷。
