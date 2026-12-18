# step2-accounts：Kiro 账号宿主与账号投影/登录能力一致性

## 改动范围

- 新增 `server/src/engine/host/kiro.ts`：`createKiroHost()` 提供 `instances: KiroAccessProvider`、`accounts()`、`defaultAccount()`；依赖可注入：`listKiroAccounts`、`accountSource`（旧 `KirocliAccountSource`）、`pool`（旧 `KiroPool.resolve`）、`tokens`（旧 `KiroTokenSource`）、`service`（旧 `KiroService.balance/cachedBalance`）、`credentialIdOf?`、`now?`。不新建 host 公共 index，不改 `server/src/engine/host/{tools,decisions}.ts`。
- 修改 `server/src/engine/adapters/claude/accounts.ts`、`server/src/engine/adapters/acp/adapter.ts`、`server/src/engine/adapters/codex/common/host.ts`：账号投影补 `groupLabel/icon/locked`；Kiro 账号透传 `kiroId`；`codex/common/host.ts` 给 Agy 补 `login` 包装。
- 新增测试：`host/kiro.test.ts`、`adapters/acp/accounts.test.ts`、`adapters/claude/accounts.test.ts`（追加）、`adapters/codex/common/accounts.test.ts`、`adapters/capabilities.test.ts`；更新 `adapters/codex/common/login.test.ts` 的 Agy 断言。

## Kiro 宿主

- `forAccount(account)`：
  - 先经注入的 `KirocliAccountSource` 校验账号：`check` 报 `Kiro 账号不存在` → `ACCOUNT_NOT_FOUND`；`usable === false`（旧版独立端口、不是 Kiro、凭据缺失/停用）→ `ACCOUNT_UNAVAILABLE`；再确认 `accountFor(id)` 存在。
  - 每次调用都执行 `pool.resolve(account)`，不缓存端点；返回 `{ url: endpoint.baseUrl, credentialId: endpoint.credentialId }` 且对象只有这两个可序列化字段，另有按需方法 `apiKey/accessToken/quota`。解析结果异常 → `ENGINE_UNAVAILABLE`；`pool.resolve` 抛出的 `EngineFault`（`CONFLICT`/`ACCOUNT_UNAVAILABLE`/`ENGINE_UNAVAILABLE`/`EGRESS_BLOCKED`）原样透传。
  - `apiKey()`、`accessToken()`、`quota()` 每次都校验账号当前 `cosyee-api.json` 里的 `kiro.credentialId` 等于本次解析的 `credentialId`；不一致或配置缺失 → `ACCOUNT_UNAVAILABLE`。旧 `KiroTokenSource` 的公开接口按 accountId 取（内部再按账号配置的 credentialId 读取/刷新），宿主通过上述一致性校验把本次解析的 credentialId 绑定到调用上，不修改旧源。
  - 密钥/令牌不写入返回对象的可序列化字段、不落盘、不记录日志；密钥接口出错统一固定文案 `EngineFault`（`apiKey`/`quota` → `ACCOUNT_UNAVAILABLE`，`accessToken` → `AUTH_REQUIRED`），不包含底层错误文本。
- `quota()` 复用旧 `KiroService.cachedBalance(accountId)`；缓存为空才调用旧 `KiroService.balance(accountId)`（其内部会更新缓存与账本快照）。`KiroBalance` 换算为单个 `QuotaWindow { id:'monthly', label:'本月', usedPercent, resetsAt? }`；`limit <= 0`、无余额或重置时间已过返回 `null`。
- `accounts()` 遍历注入的旧 `listKiroAccounts()`，对每个账号用 `accountSource.accountFor/check/activeAccount`：只保留旧源过滤后的可投影账号；`usable true → ready`、`null → unknown`、凭据被 kiro.rs 停用 → `disabled`、其余不可用 → `auth-required`。输出 `loginId = kiro:<id>`、`kiroId = <id>`（旧 kiro.rs 分组名/凭据组 ID 即账号 id；不经 `loginId` 代替），并补 `groupLabel: 'Kiro CLI'`、`icon: 'kiro'`；`isDefault` 取旧源的 `activeAccount()`。
- 接线时：`const host = createKiroHost({ listKiroAccounts: () => accounts.listKiroAccounts(), accountSource: kirocliAccounts, pool, tokens: kiroTokens, service: kiro });` 将 `host.instances` 注入 `createKiroCliAdapter`，`host.accounts` 注入 `AdapterOptions.accounts`；拓扑账号列表提供方使用适配器账号投影时保留额外字段 `kiroId`（Claude 的 Kiro 账号与 Kiro CLI 同 id 分组），`loginId` 用于共用登录态联动。

## 账号投影字段

- Claude（`AccountSites.info`）：`group` 不变；`groupLabel` 默认按组映射 `claude→Claude 订阅、api→API、kiro→Kiro、wb→CodeBuddy`，自定义 tag 用 tag；`icon` 默认 `claude→claude、api→api、kiro→kiro、wb→codebuddy`，自定义 tag 回退 `api`；支持旧源条目提供 `groupLabel/icon/locked` 覆盖；Kiro 账号额外输出 `kiroId = kiroId ?? id`。
- ACP（`adapter()`）：`Account` 增加可选 `groupLabel/icon/locked/kiroId`；投影默认 `groupLabel = 源值 || 适配器 label`、`icon = 源值 || (kirocli → kiro, 其余 → type)`，`locked` 仅在源提供非空值时输出；`kirocli` 固定 `loginId = kiro:<id>`，`kiroId = 源值 ?? id`（若源提供自定义 kiroId 则保留）。
- Codex/Agy（`createAdapter`）：`Entry` 增加可选 `groupLabel/icon/locked`；默认 `groupLabel`：Codex 有 `authMode` 时 `chatgpt→ChatGPT、apiKey→API Key`（其他 authMode 原样），否则引擎显示名 `Codex`/`Antigravity`；`icon` 默认分别是 `codex`/`agy`；`locked` 透传源值。`group` 仍为 `authMode`。

## 双数据源风险

`codex/common/host.ts` 仍直接 `lstat` 账号目录下 `auth.json` / `antigravity-oauth-token` 来判定 `auth-required`/`unknown`，未改为只读注入账号源的 `loggedIn`。原因：旧 `Codex` 列表的 `loggedIn` 是缓存/元数据三态（`true/false/null`），`null` 在凭据文件存在时也可能表示未知；且旧 Agy/Codex 列表与宿主目录校验的错误分类（目录缺失 → `unknown`）并不完全等价，直接信任会改变现有行为。风险：旧账号源列表与适配器文件检查可能读取到不同目录/缓存状态（尤其旧源使用缓存时），账号页状态与引擎适配器状态可能短暂不一致；后续若旧源提供权威的 `state/credential` 字段再统一。

## 登录能力处理结论

- Claude：原有 `login` 实现与能力声明一致，保留。
- Codex：原有 `login`（chatgpt/apiKey/deviceAuth）实现与能力声明一致，保留。
- Agy：已有 `spawnLogin(..., 'agy')`，在 `codex/common/host.ts` 补 `login` 包装（缺 Placement → `UNSUPPORTED`；未知 mode → `UNSUPPORTED`），能力声明 `login` 与实现一致；更新旧测试断言。
- Pi / CodeBuddy / dsh / Kiro CLI：旧交互登录与账号状态机由旧账号服务管理，现有新适配器层没有独立 CLI 登录原语；`adapters/pi/**` 禁止修改，因此在通用 `acp/adapter.ts` 统一过滤 `login` 能力项（四个 ACP 适配器均不再声明 `login`，也没有 `login` 方法）。接线时账号页继续走旧账号服务登录流程，适配器只接收账号目录与预算文件投影。

## 自测与变异自证

- 定向测试（`COSYEE_PORT=0`、临时 `COSYEE_HOME`）：`server` 下 `npx vitest run src/engine/host/kiro.test.ts src/engine/adapters/acp/accounts.test.ts src/engine/adapters/claude/accounts.test.ts src/engine/adapters/codex/common/accounts.test.ts src/engine/adapters/codex/common/login.test.ts src/engine/adapters/capabilities.test.ts` → 6 文件、28 项通过。
- 类型检查：`npx tsc -p server/tsconfig.json --noEmit` 中本次文件零错误；仓库仍有其他组未提交文件 `egress/entry/tunnel.test.ts` 的既有报错（引用的 `engine-host/egress-guest.ts` 缺失）。
- 4 处变异（临时改坏 → 对应测试失败 → 副本恢复并核对 SHA-256 前后一致）：
  1. `host/kiro.ts` 把 `url: ep.baseUrl` 改为固定地址 → 端点/迁移测试失败（`restored=True`，sha256 `9E381B416AE18F313C3363045E9445ECCFEED0F173A711BA51AE10926E3F7EAF`）。
  2. `host/kiro.ts` 在 `apiKey()` 中 `console.warn` 密钥 → 密钥不外泄测试失败（同一文件恢复，sha256 一致）。
  3. `acp/adapter.ts` 删除 `locked` 投影 → ACP 账号投影测试失败（restored=True，sha256 `4D29B90F0E8C39A5463170519A75282C4EA12A0C5CB357EA93DFFC40E40F50CF`）。
  4. `acp/adapter.ts` 去掉 ACP `login` 能力过滤 → 能力一致性测试失败（同一文件恢复，sha256 一致）。

## 剩余工作 / 下一位接手

1. 运行时接线：在服务端装配处构造真实 `KiroPool`/`KiroTokenSource`/`KiroService`/`KirocliAccountSource` 并注入 `createKiroHost`，把 `host.instances` 与 `host.accounts` 接入 `createKiroCliAdapter`；`KiroPool.locate` 的 `id` 必须与账号 id（Claude Kiro 伪账号及 Kiro CLI 共用）一致，拓扑账号提供方需透传 `kiroId`/`groupLabel`/`icon`/`locked` 并保留 `loginId` 联动。
2. 其他 ACP 引擎（Pi/CodeBuddy/dsh）的旧账号源适配器在接线时需把 `groupLabel/icon/locked`（需要时）写入 `Account`；Claude/Codex/Agy 的旧源若未来提供锁定原因，已支持通过注入条目透传。
3. Kiro CLI `quota()` 的 `QuotaWindow.id` 当前固定 `'monthly'`，前端/账本若有固定 id 约定可在接线验收时统一；`KiroBalance` 重置时间已过时返回 `null` 与旧 `/api/accounts/quota` 的 `dropExpiredWindows` 语义一致。
4. 双数据源风险（Codex/Agy 文件检查）在统一账号状态 API 后收敛。
