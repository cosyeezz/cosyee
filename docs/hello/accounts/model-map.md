---
paths:
  - server/src/accounts/model-map-source.ts
  - server/src/accounts/api-config.ts
  - server/src/accounts/index.ts
  - server/src/codebuddy/anthropic.ts
  - server/src/server.ts
  - shared/src/protocol.ts
  - web/src/ui/sidebar/ModelMapDialog.tsx
  - web/src/ui/sidebar/ModelMapTable.tsx
  - web/src/ui/sidebar/AccountManager.tsx
  - web/src/ui/sidebar/AccountMenu.tsx
  - web/src/ui/sidebar/AccountCard.tsx
---

## 概要

- 来源抽象：`accounts/model-map-source.ts` 的 `ModelMapSource { id, label, autoUpdates, match(cfg), list(accountId), restore(accountId) }`。`server.ts` 里用 `accounts.registerModelMapSource` 注册两个：`kiro`（label kiro.rs，autoUpdates=true，list = `kiro.modelList`，restore = `kiro.refreshModels`）、`codebuddy`（label CodeBuddy 网关，autoUpdates=false，list = `codebuddyGateway.modelList()` 的 id，restore = `accounts.replaceModelMap(id, DEFAULT_CODEBUDDY_MODEL_MAP)`）。
- 接口（`http.ts` accountRoutes）：`GET /api/accounts/model-map?account=` → `{ source: { label, autoUpdates }, models }`（账号不存在 404、无匹配来源 400）；`POST /api/accounts/model-map` `{ account, models: ApiModelMap | null }`，null = 恢复自动/默认。
- 账号层 `Accounts.saveModelMap`：校验来源、运行中会话拒绝 409、停空闲进程、写 `modelsCustom: true`；null 时先清标记再调 `source.restore`。`replaceModelMap` 写映射但不设标记。
- 存储：`cosyee-api.json` 的 `modelsCustom` 对 kiro 与 codebuddy 账号都保留（`api-config.ts` parse）。Kiro 后台刷新（`service-admin.refreshModels`）遇 `modelsCustom` 不覆盖。
- 下发：`AccountEntry.modelMap?: { custom, autoUpdates, source }`，有匹配来源的账号才带；前端按钮显隐、卡片标签都只看它。
- 前端：`ModelMapDialog`（通用，props `{ account: { id, title, models, custom }, onClose, onDone }`），经 `api.modelMapOptions / api.saveModelMap`；文案按 `source.label` 与 `autoUpdates` 拼，按钮「恢复自动 / 恢复默认」。`AccountManager` 的 `onEditModelMap`，条件 `a.modelMap && usable`；「编辑」按钮仍排除 CodeBuddy 主账号。
- CodeBuddy 默认映射常量 `DEFAULT_CODEBUDDY_MODEL_MAP`（`codebuddy/anthropic.ts`），创建主账号与恢复默认共用；网关 `resolveModel` 会剥掉末尾 `[1m]` 再匹配。

## 关键变更

- 为什么通用化：原先映射编辑是 Kiro 专属（`/api/kiro/models`、KiroModelsDialog、`kiro.modelsCustom`），CodeBuddy 主账号默认映射写死 glm 且无编辑入口。改成「账号有模型来源就用同一按钮 / 对话框 / 接口」，以后接新来源只需注册一个 `ModelMapSource`，界面与路由不用改。
- `autoUpdates` 随 `modelMap` 下发，是为了卡片标签（自动 / 默认）不必再判断账号种类。
