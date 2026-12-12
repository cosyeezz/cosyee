# 2026-12-12 端到端实测陷阱

## 真实服务复测

`agy` 会话 `499bb9fe` 以下项目全部通过。

- record_decision、原生工具、confirm_intent 意图卡、delegate、压缩后纪要注入、工具名按 cc 名渲染。
- ExitPlanMode 方案卡驳回与批准，计划模式拒绝写入且允许 ls。
- 模型菜单按账号显示，切换到不可用模型被 validate 拒绝，进程未崩溃。重启恢复、换号、额度均通过。

## 方案卡已驳回，模型却先结束当前轮

`agy` 的 ExitPlanMode 即时返回方案卡（registerEngineMcp 默认 immediate），用户答复通过隐藏续轮送达：驳回时模型先结束当前轮，下一轮收到反馈后修改并再次提交方案。pi 传 `immediate: false`（engine/pi/bridge.ts），工具调用阻塞到用户答复，反馈直接作为工具结果返回，与 cc 一致。验收 agy 时追踪同一张卡的 toolUseId，核对下一轮反馈与重新提交的方案。

## `agy` 的 hook 不生效或所有调用都被拒

- `agy.exe` 自行经 `cmd /c` 执行 hook，cwd 为 `<geminiDir>/config`，单独构建环境。进程拿到的 `COSYEE_*` 不会传给 hook。读 stdin payload 的 conversationId，查 `<geminiDir>/config/cosyee-main-hooks/<conversationId>.json`。实测 conversationId 等于 session/new 返回的 sessionId，别用应用 sid。new/load 后登记，退出按 URL 注销，避免旧进程删掉新登记。
- 同事件按顺序执行，拒绝会短路。委派守卫放在主 hook 前，已登记的主会话放行，未登记的先验委派白名单。主 hook 只转发已登记会话。PreToolUse 必须显式输出 decision，取 allow、deny、ask 或 force_ask。`{}` 会被拒，报 `tool call denied by pre-tool hook:` 且 reason 为空。主 hook 未命中或转发失败时 PreToolUse 返回 `{"decision":"allow"}`，其他事件可返回空对象。
- 计划模式不能拒绝所有 ACP 权限请求。按 `cosyee/ExitPlanMode` 等实际名称识别桥工具。ACP 与 PreToolUse 都复用 pi 的 kit/plan.ts，常规权限检查之外只拦写类、PowerShell 和不安全的 Bash，验收要同时测写入被拒和方案能提交。

## 工具缺失或名称重复

- CLI 拼成 `mcp_<server>_<原名>`，总长 ≤128，字符只能是 `[A-Za-z0-9_-]`。一个违规就会让整个 server 不加载。先检查 tools/list 全集。
- `agy` 桥选 bare，若列 `mcp__cosyee__xxx` 会出现双层前缀。提示写 `mcp_cosyee_*`，shaper 调 ccTool 循环剥前缀。四个原生形态工具 Skill、EnterPlanMode、ExitPlanMode、AskUserQuestion 还原为裸名，编排工具还原为 `mcp__cosyee__*`。
- pi 用 `--mode rpc` 加 `-e ext/cosyee-pi.mjs`，kit 工具经本地 WS 代理。传 `--append-system-prompt` 和 `--no-skills --no-extensions --no-mcp`。AskUserQuestion 消失先查用户 state.json 的 disabledTools，保留用户设置。

## 模型、额度和纪要

- `agy` 不同账号可用模型不同，硬编码会报 `Unknown model ID`。按可执行文件与账号查 AcpPool，`GET /api/engines?account=<id>&refresh=1` 强刷。Manager 按引擎和账号保留最近非空表，静态兜底仅展示，表未知仅验形状。set_mode、set_model、set_config_option 失败不能杀进程，按确认结果回写，启动模型不可用取 currentModelId。
- pi 用完整 provider/model，查询失败时 engineList 可写空表。无额度接口（`quota:null`），仍须识别 429 并停止。
- cc 轮间注入纪要。pi 与 `agy` 只在压缩成功后将 renderDecisions 结果排入待注入队列一次。分别测压缩失败、续接、换号，不得重复添加。

## 回归

让 `server/src/engine/agy/fake.mjs` 和 pi 的 fake-pi.mjs 模拟真实协议的严格行为。覆盖缺 decision 拒绝并短路、非法工具名整服失效、配置拒绝后继续对话。按事件等结果，宽松 fake 会掩盖缺陷。
