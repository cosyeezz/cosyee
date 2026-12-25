---
paths:
  - server/src/translate/
  - shared/src/auxiliary.ts
  - shared/src/translate.ts
  - server/src/translate.test.ts
  - server/src/translateUsage.test.ts
  - server/src/translateSwitch.test.ts
  - server/src/ledger/collect/translate.ts
  - web/src/ui/flow/systemPrompt/spTranslate.ts
---

## 概要

- 协议在 `shared/src/auxiliary.ts` 与 `shared/src/translate.ts`：翻译配置作为 `AuxiliaryModelsConfig.translate`（`AuxiliaryTranslateConfig`，存 `~/.cosyee/state.json` 的 `auxiliary.translate`，`sanitizeAuxiliaryConfig` 在 `workspaces.ts`，`route` 复用 `SubagentRoute` 支持主候选 + `fallbacks` 顺序切换，不再保留旧 `TranslateConfig`）、NDJSON 事件 `TranslateEvent`、按会话的译文表 `TranslationMap`。
- 接口：配置读写走统一接口 `GET/POST /api/auxiliary/config` → `AuxiliaryModelsState`；翻译动作走 `http.ts` 的 `translateRoutes`：`POST /api/translate` 流式 NDJSON（start → delta… → done / error）与 `DELETE /api/sessions/:id/translations/:entryId`。WS 广播 `{ t: 'translate.state', state }`（`TranslateState.config` 为 `AuxiliaryTranslateConfig`）。历史接口 `historyVersioned` 三个分支都带 `translations`（`Sessions` flags 的 `translationsOf`）。
- 目标语言：设置里的 `target`（译成，默认 zh）与 `alt`（原文已是 target 时译成，默认 en），可选语言表 `TRANSLATE_LANGS`。auto 时 `resolveTargetLang` 用 `detectTranslateLang`（按文字系统 + 拉丁语系常用词粗判，简繁算同语系）决定；只改语言时 `engine.applyConfig` 不重启待命进程。
- `service.ts` `TranslateService`：校验、按设置解析目标语言、客户端断开即 abort 且不保存；`store.ts` `TranslationStore` 存 `~/.cosyee/translations/<sessionId>.json`，同一 (msgId, toolUseId, exact, prefix, suffix) 替换并沿用 id，每会话 500 条、原文 8000 字、译文 20000 字；`manager.forgetSession` 删 sidecar。
- `engine.ts` `TranslateEngine`：按设置保持一个待命运行器；单次运行器（claude / pi）用完即弃再补；待命被占用时另起临时运行器；待命意外退出按指数退避重启，通过统一调度器触发重启，连续失败 `maxAutoRestarts` 次后停，等下次请求再试；`warm=false` 时每次临时起、用完关。
- `engineText.ts`（已由 `server.ts` `createEngineTextFactory` 接线）：七后端都先同步检查 CLI，再按候选、固定账号与排除列表选号。Claude、Pi 只执行一次；其他后端复用同一待命槽，固定账号和代次，Kiro CLI 归 Claude 账号族。每次都用独立原生会话，避免跨请求串上下文；槽复用不保证进程复用，Agy 和 ACP 适配器没有旧 ACP 进程池。
- 运行器：`claudeRunner.ts`（`claude -p` stream-json，`--tools ""`、`--strict-mcp-config`、`--setting-sources local`，settings env 默认关思考与 CLAUDE.md）、`piRunner.ts`（`pi --mode rpc --no-tools --no-skills --no-mcp … --thinking off`）、`acpRunner.ts`（每后端独立 `AcpPool`，固定 cwd `~/.cosyee/translate`，每次 session/new、用完 session/close，权限请求一律拒绝）、`codexRunner.ts`（独立的文本模式 `CodexPool`，每次新开临时线程，`developerInstructions` 传系统提示）。邮件整理复用运行器，使用独立的 ACP 池，agy 使用带 `tools: []` 的 `cosyee-mail-triage` 智能体。
- `TranslateCreateOptions` 可传 `systemPrompt` 覆盖系统提示、`rawMessage` 直接发送原始用户消息、`effort` 指定思考强度。缺省仍使用翻译提示和消息模板，`effort` 缺省或为 `null` 时沿用各后端原有最低档。
- 用量：`TranslateRun.onUsage(point, { backend, account?, accountKind? })` 逐点回调（claude / pi 用委派的 `ClaudeUsageAdapter` / `PiUsageAdapter` 解析，ACP / codex 把 `onUsage` 传给池，池才建适配器），取消 / 出错前已到的点也会回调。`service.handle` 收到点：`ledger/collect/translate.ts` `recordTranslateUsage` 写账本（layer `translate`，id `translate:<sessionId>:<point.id>`，账号类型缺省按 `server.ts` 注入的 codex / pi 解析器或后端规则），并由 `TranslationStore.appendUsage` 追加到 `~/.cosyee/translations/<sessionId>.usage.jsonl`（`delete` 一并删）。`Sessions` flags `translateUsageOf` 沿 fork 链读它：`usage()` 计入 subs，`subagentCosts()` 多出一条 `source: 'translate'`，前端作为「子代理」下的来源「翻译」显示；账号轨迹 `buildAccountUsageSegments` 排除 translate。kirocli 只报 credits，翻译时记 credits 不记 token。
- 候选轮询与额度换号：`TranslateEngine` 按 `routeChain(route)` 展开主候选与 `fallbacks`，待命进程只预热首候选（首候选与 `warm` 未变时改备选或语言不重启待命）；请求执行时先在当前候选 group 内按 `exclude` 换可用账号，同组耗尽或启动失败且尚未吐过 delta、未取消时，继续按顺序切换到下一个候选 `step`，每号每候选最多试一次，全部失败抛最后一次错误；切换时回调 `onSwitch` 写 `{ type: 'switch', message }`，成功时 `noteSuccess`。单轮非流式辅助调用由 `auxiliaryText.ts` `runAuxiliaryText` 复用同一套候选轮询。
- 坑：换号后新建的待命会被立刻拿来重试，它的 `ready`（ACP 是 `pool.models()` 探测，冷缓存时会在同一进程开临时会话）可能还没完成。CodeBuddy 一进程只支持一个 prompt，并发会吞掉结果、永不返回（前端一直加载）。所以每个运行器的 `run()` 都必须先等自己的 `ready`（`acpRunner.ts` 等待时响应取消，探测失败照常跑）。
- 前端入口：会话流 `ConversationView`（`SelectionToolbar` + `AnswerTranslations`，答复及意图识别、执行计划卡的 Markdown 正文可划词复制、翻译、回复。卡片来源保留 toolUseId，合并轮按工具步骤归属取 userId 或轮 ID 作为 msgId，译文和引用优先定位对应卡片）；子代理 / 委派浮层 `SubagentOverlay` 同样挂（msgId = `sub-<toolUseId>`，存在父会话名下，不显示「回复」）；系统提示词抽屉 `systemPrompt/SystemPrompt.tsx` 用 `SelectionToolbar` 的 `answerSelector` / `turnIdOf` 选 `.sp-block[data-sp-tr]`，msgId = `sysprompt:<段 id>`（首段前为 `sysprompt:pre`），`spTranslate.ts` 按原文找回位置、把块切开，译文插在选区末行的换行之后；段内容变了找不到原文就不显示。主会话与委派抽屉共用父会话的译文表。
- 系统提示只在 `prompt.ts`，不用委派 / 主会话提示。待命进程启动时还不知道目标语言，所以提示写「按用户消息首行『目标语言：X』翻译」，原文放在 `---` 之后。

- ACP 与 Codex 文本运行器每 60 秒通过统一调度器补一次预热，释放时注销。

## 踩坑

- CodeBuddy 2.191.0 在 ACP 启动时传 `--acp --tools ""`，空字符串是单独的参数，模型收到的工具列表为空。dsh 0.2.2-rc.5 在委派补丁后叠加 `cosyee.text-only.patch.yml`，按插件 id 禁用工具。
- Codex 0.175.0 的只读沙箱仍允许读取文件。文本池开启实验 API，在线程和每轮传 `environments: []` 取消执行环境，关闭 shell、查看图片、网页搜索、插件、hooks 等功能，使用临时线程和禁止网络的只读沙箱。不支持这些协议字段时直接报升级错误；文本线程禁止恢复。
- Codex 的 `-c mcp_servers={}` 会保留继承项，带点服务名放在配置路径中也会被拆开。文本池先用 `config/read` 读取有效服务名，有启用项就用 TOML 内联表按字面名称逐个设 `enabled=false` 并重启该实例。确认有效配置已关闭后才建线程；调用方 MCP 不传入。虚构 stdio 和 HTTP MCP 实测，`mcpServerStatus/list` 仍会列出禁用项，其 `tools` 为空，stdio 启动标记未创建。
- claude 的「就绪」= 进程 spawn 成功：CLI 在 stream-json 输入模式下收到首条消息前不输出 init，冷启动约 2–4 秒和等待重叠；待命刚起就来请求时首个 delta 会慢几秒。
- ACP 每次翻译都付一次 session/new + set_model 的开销（首个请求约 3 秒，之后约 1 秒）。

## 关键变更

- 跨后端都用「热进程 + 每次全新上下文」：单次进程用完即弃，池化后端每次新会话并 close，保证译文不串上下文。
