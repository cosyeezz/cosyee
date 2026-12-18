---
paths:
  - shared/src/engine/contract.ts
  - shared/src/engine/topology.ts
  - server/src/engine/contract.ts
  - server/src/engine/adapters/
  - server/src/engine/resources/
  - server/src/engine/runtime/
  - server/src/engine/conformance/
  - server/src/engine/consumers/bridge.ts
  - server/src/egress/topology.ts
  - server/src/egress/kiro.ts
  - server/src/browser/vm/network.ts
  - docs/engine-v2/contract-notes.md
---

## 概要
- `shared/src/engine/contract.ts` 与 `server/src/engine/contract.ts` 是 engine-v2 第一/二/三层契约；第 1 步只增可选字段和方法，不改既有调用形状。`REQUIRED_CAPS` 必须声明，暂不支持可用 `disabledReason` 标注并由接口测试跳过。
- `ToolPolicy.unattended` 由解析器写入最终策略；工具顺序为 only → unattended 移除 ask/plan（不受 locked 豁免）→ locked → disable/disableCategories；`EffectiveToolPolicy = ToolPolicy`。
- `ResolvedResources.disabledSkills` 列出最终 off 的 Skill（不含在 skills 中），进入资源 revision；Claude `launch` 把 skills 与 disabledSkills 合并为 `settings.skillOverrides`，普通、压缩、恢复进程共用，测试见 `claude/driver.test.ts`。
- WebSocket `subscribe` 支持 `after?: {epoch, seq}`；会话事件/快照帧可选带 `epoch?`/`seq?`，`BridgeMsg = ServerMsg`；桥仍兼容旧顶层 `epoch/seq`。`ServerMsg` 增加整份 `engine.topology` 帧。
- `ResourceResolver.mcp` 提供时 `engine.mcp()` 优先调用并传 `(request, seen)`，否则回退 `seen?.mcp ?? []`；`skillContent` 的安全判断在宿主，model 只能读 on，user 可点名普通/手动项。
- `EngineSessionInfo.resources` 缺省表示旧/未知，`{}` 表示显式空覆盖；冷列表、会话信息和持久化都保留两者区别。
- 浏览器网络/沙箱在契约中为可选 `attachBrowser`、`openBrowser`，`browser/vm/network.ts` 的本地接口用 `NonNullable` 要求实现必填。Kiro 地址类型统一为契约的 `KiroEndpoint`/`KiroEndpoints`；kirocli 局部命名 `KiroAccess`/`KiroAccessProvider`。
- `EngineAdapter.login(accountId,{signal,mode})` 统一登录入口；Claude 走 `AccountSites.login` 并拒绝任何 mode，Codex 的 `spawnLogin` 仍是局部扩展，待第 2 步注入 Placement 后包装（不改 Agy）。
- 一致性测试夹具在 afterEach 释放；动态 `ctx.skip()` 跳过 afterEach 时由 afterAll 兜底，`skip-cleanup.test.ts` 验证临时目录清理。

## 踩坑
- 关闭的 Skill 不能只从 `skills` 移除：部分驱动有默认开启项，必须通过 `disabledSkills` 显式写入 `off`，否则压缩/恢复后又会生效。
- `disabledSkills` 的 `name` 必须沿用解析器给出的 `EngineSkillInfo.name`（管理包条目可能等于 id），不能自行拆前缀。
- 给 `ServerMsg` 的联合类型追加分支时，原末尾 `| { t: 'error'; ... }` 的分号会截断联合；新增帧要插在 error 之前。
- bridge 的 `after` 已提升到 shared 契约，但旧前端顶层 `epoch/seq` 兼容解析要保留，否则重连会丢游标。
- 一致性用例中动态 skip 不执行 afterEach，夹具临时目录会泄漏；afterAll 必须幂等释放（先删除集合项再 dispose）。

## 关键变更
- 2026-12-17 契约增补（版本 1 只增）及保持内部清单见 `docs/engine-v2/contract-notes.md`；H 组可重拨桥工厂订正见 `docs/engine-v2/wiring/A2.md`。
