---
paths:
  - shared/src/auxiliary.ts
  - shared/src/translate.ts
  - shared/src/protocol.ts
  - server/src/workspaces.ts
  - server/src/http.ts
  - server/src/delegate/routes.ts
  - server/src/translate/engine.ts
  - server/src/translate/auxiliaryText.ts
  - server/src/claude/autotitle.ts
  - server/src/claude/titleStore.ts
  - server/src/session/transcripts.ts
  - server/src/claude/manager.ts
  - server/src/claude/bin.ts
  - server/src/cli/process.ts
  - server/src/translate/engineText.ts
  - server/src/engine/host/oneshotRunner.ts
  - server/src/engine/adapters/
  - web/src/core/translateApi.ts
  - web/src/ui/context/ModelRoutePicker.tsx
  - web/src/ui/context/routeControls.tsx
  - web/src/ui/context/Subagents.tsx
  - web/src/ui/context/TranslateSection.tsx
---

## 概要

- **统一配置协议（`shared/src/auxiliary.ts`）**：`AuxiliaryModelsConfig` 统一管理宿主级辅助能力，当前包含 `translate`（`AuxiliaryTranslateConfig`：含 `route: SubagentRoute | null` 以及 `warm`、`target`、`alt` 专属参数）和 `title`（`AuxiliaryTitleConfig`：含 `route: SubagentRoute | null`），结构按能力分键、保留专属参数并可横向扩展新能力。持久化在 `~/.cosyee/state.json` 的顶层 `auxiliary` 字段（`workspaces.ts` 的 `sanitizeAuxiliaryConfig` / `getAuxiliaryConfig` / `setAuxiliaryConfig`，不做旧 `translate` 配置兼容迁移）。
- **配置读写接口**：`GET /api/auxiliary/config` 与 `POST /api/auxiliary/config` 返回 `AuxiliaryModelsState`（`{ config, translate: { status, error?, modelLabel? } }`）；修改配置时同步调用 `TranslateService.applyConfig(next.translate)`，翻译运行态变更仍通过 WS `{ t: 'translate.state', state }` 广播。
- **前端通用候选组件（`ModelRoutePicker.tsx` + `routeControls.tsx`）**：
  - `RouteCards`、`withFallbacks`、`switchRouteGroup` 位于轻量模块 `routeControls.tsx`（样式在 `routeControls.css`），由 `Subagents.tsx` 与 `ModelRoutePicker.tsx` 共用，不引入 `Markdown` / `FilePreview` 等重依赖。
  - `ModelRoutePicker` 支持单路线模式（默认，供邮件 `MailSettings`、保险箱 `VaultSettingsView` 使用）和候选链模式（`allowFallbacks: true`，供上下文栏「辅助模型」`TranslateSection.tsx` 的翻译与标题生成使用，支持主候选 + `SortableList` 备选拖拽排序、模型与思考等级独立配置、切回「未开启」置 `null`）。
- **候选顺序轮询与失败切换**：
  - 路线统一复用 `SubagentRoute`（主候选 + `fallbacks?: SubagentRouteStep[]`），服务端由 `routeChain(route)` 无状态展开为单层去重有序候选列表，单候选（无 `fallbacks`）天然兼容。
  - 子代理（`delegate/jobs.ts` + `fallbackRoute`）、翻译（`translate/engine.ts`）与通用单轮辅助文本生成（`translate/auxiliaryText.ts` `runAuxiliaryText`）均按配置顺序从首候选依次尝试：同候选内支持按 `exclude` 切换可用账号，整组账号或启动/调用失败后自动切换到下一个候选，每个候选最多试一次。
- **宿主标题生成与原生标题关闭**：
  - `AutoTitle`（`server/src/claude/autotitle.ts`）不再调用 `generate_session_title`，改由宿主通过 `runAuxiliaryText` 按 `auxiliary.title.route` 候选链经 `createEngineTextFactory` / `engine/host/oneshotRunner.ts` 调用全部 7 类后端生成标题（无工具一次性会话，工具权限请求一律拒绝，用量记入 `layer: 'internal'` / `agent: 'title'`），未配置路线时零开销跳过且不消耗尝试次数。
  - 正式交接新建会话按交接正文起名，剥离来源和说明，纪要已整理在正文里。历史补齐识别新旧交接尾注，跳过普通会话间消息。
  - 首次发送时由 Manager 捕获原文，保留 Emoji、Skill 名称、描述和参数，读取受管粘贴图及上传文本。标题路线只接收数据，禁用工具，图片交给支持视觉的候选，不用助手回复或后续消息补充。多行回答、工具标记、超长输出判无效。
  - TitleStore 在 session-titles.sqlite 按工作区与会话 ID 记录 pending、generated、manual。列表与改名以此为准。生成仅可更新 pending，手动修改优先。完成即清除暂存原文。在线 rename_session，离线 appendTitle，串行同步失败只重试同步。
  - 后台分批扫描历史完整文件，保留有效的未知来源标题，跳过回收站，缺失或明显异常的标题进入退避队列。排查先看 [title] 日志和 titles 表的 state、sync、attempts、due，勿只查 JSONL 首尾。
  - 原生标题关闭：`claudeEnv` 注入 `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` 并移除 `generate_session_title` 请求；`kirocliAccountEnv` 注入 `KIRO_DISABLE_SESSION_TITLE_LLM=1`。

## 踩坑

- 候选路线不能嵌套 `fallbacks`：服务端 `sanitizeRoute` 清理嵌套候选，`routeChain` 只展开一层并按 `group` 去重。
- 账号类型变化时不同后端模型 ID 不通用，必须通过 `switchRouteGroupMain` 校验模型列表，不匹配时清空 `model` 和 `effort`。
- 流式翻译在已输出非空正文增量（`emitted === true`）或调用方主动 `abort` 后禁止切换候选，避免半截译文拼接。
- `cleanEnv`（`cli/process.ts`）会剥离所有继承的 `CLAUDE_CODE_*` 变量，`CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` 必须在清理后显式写入 `claudeEnv`。

## 关键变更

- 废弃独立的 `TranslateConfig` / `TranslateRoute` 与 `/api/translate/config`，统一收敛至 `AuxiliaryModelsConfig` 与 `/api/auxiliary/config`。
- 会话标题统一由宿主辅助模型生成并以 `custom-title` 协议落盘，使 Claude、Antigravity、Codex、Pi 全部主会话引擎共享同一套自动标题与候选容灾能力。
- `runAuxiliaryText`（`server/src/translate/auxiliaryText.ts`）将 `onUsage` 设为必填，并抽出 `createAuxiliaryUsageRecorder` 供 `server.ts` 中的自动标题（`agent: 'title'`）与登录态保活规则建议（`agent: 'keep-login-rule'`）共用，防止辅助模型调用漏记账。
