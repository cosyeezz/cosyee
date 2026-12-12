---
paths:
  - server/src/engine/
  - server/src/engineOnboarding/
  - server/src/claude/manager.ts
  - server/src/sessions.ts
  - server/src/http.ts
  - shared/src/protocol.ts
---

## 概要

- 手动调用 `cosyee:engine-onboarding` 查主会话引擎接入流程。assets/references/alignment.md 按 cc 场景对照 agy、pi，pitfalls.md 记录协议实测陷阱。
- GET /api/engines 返回各引擎的 id、name、caps、models。Agy 和 Pi 用 account 查询账号模型表，省略时取默认账号。Pi 模型标识含 provider/ 前缀。POST /api/sessions 分配草稿 id，WS 首条 send 或草稿 config 也可用 config.engine 选引擎。
- Agy 复用 AcpPool 按可执行文件和账号缓存的完整模型 id，强度另选四档。refresh=1 强制刷新，冷启动或刷新最多等 10 秒。Manager 按引擎和账号为 Agy 保存最近非空列表（Pi 查询失败时会写入空表），草稿、配置和换号共用。未知时只校验形状，静态 hydrogen-low 仅供展示。
- Manager.createEngine 查 SessionEngines。无绑定沿用 createRunner。Agy 和 Pi 的账号及原生 id 存在 session-engines.json，Pi 用绝对路径。buildRunner 共用初始化字段与事件处理。
- TranscriptStore 写 engine-projects。Sessions.list 合并两棵目录，历史、活动和回收站走 locate。分支时先取得原生分支，再复制同目录的历史。Agy 只支持整会话，Pi 以用户消息顺序对齐原生 entryId。
- Agy 的 usage_update 达到 firstThreshold 后由宿主在轮末启动清单。Pi 的 /compact 走 RPC。两个引擎的 request_compaction 都向 CompactAdvisor 提交 focus。
- Agy 和 Pi 压缩成功后将 renderDecisions 生成的纪要放入待注入队列。Agy 在下一次 PreInvocation 注入，单独续接或换号不会重复添加。
- Agy 按 hooks.json 顺序执行 PreToolUse，缺 decision 视为拒绝并短路。安装时委派守卫排在 cosyeeMain 前，先检查未登记会话的白名单。主 hook 未命中登记或转发失败时对 PreToolUse 显式返回 allow，其他事件返回空对象。
- ensureAgyToolGuard 原子安装主会话和委派共用的 hooks.json。Agy 单独构建 hook 环境，主会话在 new/load 后用原生 sessionId 登记 config/cosyee-main-hooks/<UUID>.json。hook 按 stdin 的 conversationId 查表，命中时委派守卫放行，主 hook 转发到登记 URL。每个目录首次使用时清理上次残留，退出时按 URL 注销。
- Agy 的 ACP 权限请求和 PreToolUse 共用 Pi 的计划模式只读规则。计划模式只额外拒绝写类工具、PowerShell 和不安全的 Bash 命令，桥工具（如 cosyee/ExitPlanMode）和只读工具通过常规权限检查后放行。
- Agy 桥列裸名，由 CLI 加 mcp_cosyee_，提示词同步使用此前缀。ccTool 兼容旧双前缀。Pi 扩展直接传工具 id，Agy 桥按 delegate 开始顺序关联进度。

## 踩坑

- Agy 拒绝配置时只回写成功的设置，启动模型不可用时沿用 currentModelId。批准计划要同步将后续消息切到 auto，模型与思考档则等 ACP 确认。

- 错误停止时 EngineCore.resume 先保留队列再收尾。直接派发会让 beginTurn 清掉额度停止信息。
- 续接依赖保存的 config。Pi 模型名带斜线，加载 sessionConfigs 时要按引擎处理。

## 关键变更

- 0b1e5d7e 保留无绑定时的 Claude 路径，ae59ec42 将非 Claude 的历史与 Claude 项目目录分开。
