# step2-accounts：Kiro 账号宿主与账号投影/登录能力一致性

## 改动范围

- 新增 `server/src/engine/host/kiro.ts`：`createKiroHost()` 提供 `instances: KiroAccessProvider`、`accounts()`、`defaultAccount()`；依赖可注入：`listKiroAccounts`、`accountSource`（旧 `KirocliAccountSource`）、`pool`（旧 `KiroPool.resolve`）、`tokens`（旧 `KiroTokenSource`）、`service`（旧 `KiroService.balance/cachedBalance`）、`credentialIdOf?`、`now?`。不新建 host 公共 index，不改 `server/src/engine/host/{tools,decisions}.ts`。
- 修改 `server/src/engine/adapters/claude/accounts.ts`、`server/src/engine/adapters/acp/adapter.ts`、`server/src/engine/adapters/codex/common/host.ts`：账号投影补 `groupLabel/icon/locked`；Kiro 账号透传 `kiroId`；`codex/common/host.ts` 给 Agy 补 `login` 包装。验收修复：Kiro quota 过滤非有限值；Codex/Agy 状态只投影旧源 `loggedIn` 三态且 `list` 传 `probe:true`；分组名/图标对齐旧菜单；ACP `login` 只在注入实现时声明与暴露；`capabilities.test.ts` 自动枚举适配器。
- 新增测试：`host/kiro.test.ts`、`adapters/acp/accounts.test.ts`、`adapters/claude/accounts.test.ts`（追加）、`adapters/codex/common/accounts.test.ts`、`adapters/capabilities.test.ts`；更新 `adapters/codex/common/login.test.ts` 的 Agy 断言。

## Kiro 宿主

- `forAccount(account)`：
  - 先经注入的 `KirocliAccountSource` 校验账号：`check` 报 `Kiro 账号不存在` → `ACCOUNT_NOT_FOUND`；`usable === false`（旧版独立端口、不是 Kiro、凭据缺失/停用）→ `ACCOUNT_UNAVAILABLE`；再确认 `accountFor(id)` 存在。
  - 每次调用都执行 `pool.resolve(account)`，不缓存端点；返回 `{ url: endpoint.baseUrl, credentialId: endpoint.credentialId }` 且对象只有这两个可序列化字段，另有按需方法 `apiKey/accessToken/quota`。解析结果异常 → `ENGINE_UNAVAILABLE`；`pool.resolve` 抛出的 `EngineFault`（`CONFLICT`/`ACCOUNT_UNAVAILABLE`/`ENGINE_UNAVAILABLE`/`EGRESS_BLOCKED`）原样透传。
  - `apiKey()`、`accessToken()`、`quota()` 每次都校验账号当前 `cosyee-api.json` 里的 `kiro.credentialId` 等于本次解析的 `credentialId`；不一致或配置缺失 → `ACCOUNT_UNAVAILABLE`。旧 `KiroTokenSource` 的公开接口按 accountId 取（内部再按账号配置的 credentialId 读取/刷新），宿主通过上述一致性校验把本次解析的 credentialId 绑定到调用上，不修改旧源。
  - 密钥/令牌不写入返回对象的可序列化字段、不落盘、不记录日志；密钥接口出错统一固定文案 `EngineFault`（`apiKey`/`quota` → `ACCOUNT_UNAVAILABLE`，`accessToken` → `AUTH_REQUIRED`），不包含底层错误文本。
- `quota()` 复用旧 `KiroService.cachedBalance(accountId)`；缓存为空才调用旧 `KiroService.balance(accountId)`（其内部会更新缓存与账本快照）。`KiroBalance` 换算为单个 `QuotaWindow { id:'monthly', label:'本月', usedPercent, resetsAt? }`；无余额、`limit <= 0`、`limit` 或 `used` 不是有限数（`Number.isFinite` 拒绝 `NaN`/`±Infinity`/数字字符串）返回 `null`；`resetsAt` 为 `null`/未提供时省略，为其他非有限数或已过时返回 `null`。
- `accounts()` 遍历注入的旧 `listKiroAccounts()`，对每个账号用 `accountSource.accountFor/check/activeAccount`：只保留旧源过滤后的可投影账号；`usable true → ready`、`null → unknown`、凭据被 kiro.rs 停用 → `disabled`、其余不可用 → `auth-required`。输出 `loginId = kiro:<id>`、`kiroId = <id>`（旧 kiro.rs 分组名/凭据组 ID 即账号 id；不经 `loginId` 代替），并补 `groupLabel: 'Kiro CLI'`、`icon: 'kiro'`；`isDefault` 取旧源的 `activeAccount()`。
- 接线时：`const host = createKiroHost({ listKiroAccounts: () => accounts.listKiroAccounts(), accountSource: kirocliAccounts, pool, tokens: kiroTokens, service: kiro });` 将 `host.instances` 注入 `createKiroCliAdapter`，`host.accounts` 注入 `AdapterOptions.accounts`；拓扑账号列表提供方使用适配器账号投影时保留额外字段 `kiroId`（Claude 的 Kiro 账号与 Kiro CLI 同 id 分组），`loginId` 用于共用登录态联动。

## 账号投影字段

- Claude（`AccountSites.info`）：`group` 不变（仍按 tag/类型：`apiTag || kiro/wb/api/claude`）；默认 `groupLabel`/`icon` 对齐旧菜单分区 `claude→Claude 订阅/claude、api 或 codebuddy→API/api、kiro→Kiro/kiro`，自定义 tag 只影响 `group` 不影响分区名/图标；支持旧源条目提供 `groupLabel/icon/locked` 覆盖；Kiro 账号额外输出 `kiroId = kiroId ?? id`。旧菜单依据：CodeBuddy 主账号带 `api` 字段（`server/src/accounts/index.ts:924-934`）走 `claudeKind` 的 `api` 分支（`web/src/ui/sidebar/accountParts.tsx:137`），旧菜单分区标题/图标 `web/src/ui/sidebar/AccountManager.tsx:150,154,1191,1195`（API、Kiro 标签只在分区内分子组）；`DeepSeek` 分区标题/委派标签 `AccountManager.tsx:155,180`。
- ACP（`adapter()`）：`Account` 增加可选 `groupLabel/icon/locked/kiroId`；投影默认 `groupLabel = 源值 || (dsh → DeepSeek，其余 → 适配器 label)`、`icon = 源值 || (kirocli → kiro, 其余 → type)`，`locked` 仅在源提供非空值时输出；适配器自身 `label` 不变（dsh 仍为 `DeepSeek Harness`）；`kirocli` 固定 `loginId = kiro:<id>`，`kiroId = 源值 ?? id`（若源提供自定义 kiroId 则保留）。旧菜单依据：`AccountManager.tsx:155`（DeepSeek 分区标题）、`:180`（`DELEGATE_GROUP_LABEL.dsh = 'DeepSeek'`）。
- Codex/Agy（`createAdapter`）：`Entry` 增加可选 `groupLabel/icon/locked`；默认 `groupLabel` 统一为引擎显示名 `Codex`/`Antigravity`（不再按 `authMode` 输出 ChatGPT/API Key/deviceAuth），`icon` 默认分别是 `codex`/`agy`；`locked` 透传源值；`group` 仍为 `authMode`。旧菜单依据：`AccountManager.tsx:151-152` 分区标题 Antigravity/Codex、`:177-178` 委派组显示名。

## 账号状态与探测时机（Codex/Agy）

- 旧 Codex 账号源：`server/src/accounts/codex.ts:350-365` `loggedIn()` 返回 `true/false/'unknown'`（账号不存在才返回 `null`）；列表条目由 `partition()` `server/src/accounts/codex.ts:617-626` 生成：缓存有效取缓存；无 `auth.json` 为 `false`；有 `auth.json` 且元数据有 `authMode` 为 `true`；否则 `null`。旧菜单 `web/src/ui/sidebar/AccountManager.tsx:861-872`：`off = loggedIn === false`，`loggedIn === null` 时副标题显示「正在检测…」，`usable = !off && loggedIn === true`（`null` 不可用）。
- 旧 Agy 账号源：`server/src/accounts/agy.ts:406-410,483` 每次都调用 `hasTokenFile(a.dir)`，`hasTokenFile`（`:168-174`）是 `fs.existsSync(path.join(dir, TOKEN_FILE))`，不是缓存三态。
- 新投影：`codex/common/host.ts:66-79` 只读旧源条目的 `disabled/loggedIn`，不再 `lstat` 账号目录下 `auth.json` / `antigravity-oauth-token`：`disabled → disabled`；`loggedIn === true → ready`；`false → auth-required`；`null`（及其他非 true/false）→ `unknown`。`null` 对应契约 `shared/src/engine/contract.ts:150` 的 `'unknown'`（表示「检测中/未知且不可用」）；旧菜单的「正在检测…」与不可用语义落在新层的 `unknown`：Web `web/src/engine/EnginePickers.tsx:50` 显示「状态未知」，`:67` `state !== 'ready'` 视为禁用，`defaultAccount()` 只选 `ready`。修复前新层额外做 `lstat(...).isFile()` 文件检查（不跟随软链接、要求常规文件），与旧 Agy `existsSync`（跟随软链接，目录或任意存在项也算存在）只在软链接、目录等边界有差别；而对 Codex 会覆盖旧源三态（例如 `loggedIn:null` 且有文件时被误投影为 `ready`、目录缺失时误投影为 `unknown`），造成与旧菜单不一致。现在统一由旧源 `loggedIn` 决定，新层不再自行检查文件。
- 探测时机：旧菜单打开账号页 GET `/api/agy-accounts`（`web/src/core/api.ts:630`）与 GET `/api/codex-accounts`（`web/src/core/api.ts:674`），服务端 `server/src/http.ts:656` `agy.list({ refresh })` 与 `:1136` `codex.list({ refresh: q.get('refresh') === '1' })`，默认 `refresh=false`。旧源 `list()` 默认按 `opts.probe !== false` 触发后台探测：Codex `server/src/accounts/codex.ts:682-698` 对默认可见账号及有 `auth.json` 的账号 `void triggerProbe(...)`（旧源内部单飞、TTL 缓存；`triggerProbe` `:493` 默认 `quota=true`，旧源按需先查登录态，再查额度（`:527-529,551-554`））；Agy `server/src/accounts/agy.ts:526-530,480-490` 在 `probe` 且 `loggedIn` 为真时，只要 `refresh || shouldProbe(c) || (hasLive && quotaStale(c))` 就 `void triggerRefresh(...)`（刷新额度/状态，同样单飞缓存）。
- 新层对齐：`HostOptions.accounts.list(o?: { probe?: boolean })`（`codex/common/host.ts:23-28`），`list = () => options.accounts.list({ probe: true }).list`（`:57`）；`accounts()` 与 `defaultAccount()` 都经这个 `list` 调旧源。`probe:true` 且不传 `refresh` 与旧菜单默认 `{ refresh:false }` 等价，只是把探测交给旧源原有的后台方法，本层不自己起进程。

## 登录能力处理结论

- Claude：原有 `login` 实现与能力声明一致，保留。
- Codex：原有 `login`（chatgpt/apiKey/deviceAuth）实现与能力声明一致，保留。
- Agy：已有 `spawnLogin(..., 'agy')`，在 `codex/common/host.ts` 补 `login` 包装（缺 Placement → `UNSUPPORTED`；未知 mode → `UNSUPPORTED`），能力声明 `login` 与实现一致；更新旧测试断言。
- Pi / CodeBuddy / dsh / Kiro CLI（ACP 通用适配器）：旧交互登录与账号状态机由旧账号服务管理；`AdapterOptions.login?` 是可选注入实现。`adapter()` 只在 `typeof o.login === 'function'` 时声明 `login` 能力（若引擎 optional 列表没带则补入并去重，`disabledCapabilities` 仍可给出禁用原因）并暴露 `login(accountId, opts)` 转发到注入实现；没有注入时不声明 `login` 也不暴露 `login` 方法。不自己起进程；`adapters/pi/**` 无需修改。现有四个 ACP 引擎在未注入 login 时均不声明。
- 测试：`adapters/acp/accounts.test.ts` 新增 dsh 默认 `groupLabel:'DeepSeek'` 以及注入/未注入 login 的声明与转发断言；`adapters/capabilities.test.ts` 改为 `readdirSync` 自动枚举 `adapters/*/index.ts` 的 `create*Adapter` 工厂，用统一无副作用替身实例化。`knownTypes` 独立列出 agy、claude、codebuddy、codex、dsh、kirocli、pi，要求目录枚举和 `byType` 至少覆盖这七种类型。新增目录仍自动纳入检查，每个实例的 `login` 声明都须与 `typeof login === 'function'` 一致。

## 自测与变异自证

- 定向测试（`COSYEE_PORT=0`、临时 `COSYEE_HOME`）：`server` 下 `npx vitest run src/engine/host/kiro.test.ts src/engine/adapters/acp/accounts.test.ts src/engine/adapters/claude/accounts.test.ts src/engine/adapters/codex/common/accounts.test.ts src/engine/adapters/codex/common/login.test.ts src/engine/adapters/capabilities.test.ts` → 6 文件、33 项通过（kiro 11、claude 8、acp 4、codex accounts 2、capabilities 1、codex login 7）；测试只用假数据源/临时目录，不运行真实 CLI。
- `46ef4661` 验收时，适配器目录的 15 个测试文件全部通过，375 项通过，2 项跳过（共 377 项）。`2518ae3d` 新增 1 项 Pi 同步抛错测试后，在 `server` 下重跑 `npx vitest run --no-cache --reporter=verbose src/engine/adapters/`，15 个文件全部通过，376 项通过，2 项跳过（共 378 项）。仓库根目录下 `npx tsc -p server/tsconfig.json --noEmit` 退出码为 0。
- 7 处变异（临时改坏 → 对应测试失败 → 恢复并核对 SHA-256 前后一致；claude/accounts.ts 本次未改坏，最终 hash `6A07E044320D4346778E018079C0B5F747F59A5079570EBA20B32E3CEF6416A4`）：
  1. `host/kiro.ts` 去掉 `Number.isFinite` 过滤（恢复旧判断）→ `kiro.test.ts` 3 项失败；恢复后 sha256 `6D28785F443AF92405B534E2231303A497A97099F37EDA62BCB7A98A29C11670` 与改前一致。
  2. `codex/common/host.ts` 把 `loggedIn` 为 `null` 时映射成 `ready` → `accounts.test.ts` 2 项失败；恢复后 sha256 `529D1DA74862EC040F9423A4F48534CDB7102039DBE287E631E056B26DC40FD1` 与改前一致。
  3. `codex/common/host.ts` 重新加入 `directory()+lstat(auth.json/antigravity-oauth-token)` 文件检查 → `accounts.test.ts` 2 项失败（`accountFor` 被调用）；恢复后同一 sha256 一致。
  4. `codex/common/host.ts` 把 `list({ probe: true })` 改回 `list({ probe: false })` → `accounts.test.ts` 2 项失败（探测参数断言）；恢复后同一 sha256 一致。
  5. `acp/adapter.ts` 把 dsh 默认 `groupLabel` 改回适配器 `label`（DeepSeek Harness）→ `acp/accounts.test.ts` 1 项失败；恢复后 sha256 `DEBB6CEC8B4A648CEBF7F4966983299429C87BDF0C463DA8FB14DEE0E5399DE2` 与改前一致。
  6. `acp/adapter.ts` 恢复无条件过滤 `login` 能力 → `acp/accounts.test.ts` 注入 login 用例失败；恢复后同一 sha256 一致。
  7. `capabilities.test.ts` 在修复前漏掉 `kirocli` 仍有 1 项通过。补上已知类型下限后实测，A 将自动枚举替换为固定列表 `['agy', 'claude', 'codebuddy', 'codex', 'dsh', 'pi']`，`arrayContaining(knownTypes)` 断言失败 1 项。B 保留目录枚举，仅在构建 `byType` 时过滤掉 `kirocli`，`byType.has(type)` 断言失败 1 项。两次变异前和各自恢复后的 SHA-256 均为 `294096939E0BA019D6F62BA1561F9766B7E794F40C476A27344881024313A818`。

## 风险与观察项

- `server/src/engine/host/kiro.ts:84,95,113,123,134` 五处 `if (e instanceof EngineFault) throw e` 会把注入的旧 `KiroAccountSource`/`KiroPool`/`KiroTokenSource`/`KiroService` 抛出的 `EngineFault` 原样透传（连同其 `message`）。目前这些旧源路径只抛普通 Error，不会触发；若上游将来在 `EngineFault` 文案中带敏感信息，会绕过宿主其他分支的固定文案脱敏。本次按要求只记录，不改代码。
- Codex/Agy 的 `accounts()` 和 `defaultAccount()` 都调用 `list({ probe: true })`（`server/src/engine/adapters/codex/common/host.ts:57,66,119-121`）。缓存缺失或过期时，旧账号源会对符合条件的账号发起后台探测，按账号单飞并用 TTL 限制频率（`server/src/accounts/codex.ts:493-510,682-698`、`server/src/accounts/agy.ts:480-490,551-560,635-659`）。Codex 无可复用进程时可能拉起 `codex app-server`（`server/src/delegate/codexAppServer.ts:965-974,1066-1084`），Agy 无存活委派进程时可能拉起一次性 `agy acp`（`server/src/accounts/agy.ts:748-758`）。接线时需逐一核对取默认账号的调用方在旧实现中是否也会触发探测，避免在高频读取路径上新增后台进程开销。

## 剩余工作 / 下一位接手

1. 运行时接线：在服务端装配处构造真实 `KiroPool`/`KiroTokenSource`/`KiroService`/`KirocliAccountSource` 并注入 `createKiroHost`，把 `host.instances` 与 `host.accounts` 接入 `createKiroCliAdapter`；`KiroPool.locate` 的 `id` 必须与账号 id（Claude Kiro 伪账号及 Kiro CLI 共用）一致，拓扑账号提供方需透传 `kiroId`/`groupLabel`/`icon`/`locked` 并保留 `loginId` 联动。
2. 其他 ACP 引擎（Pi/CodeBuddy/dsh）的旧账号源适配器在接线时需把 `groupLabel/icon/locked`（需要时）写入 `Account`；Claude/Codex/Agy 的旧源若未来提供锁定原因，已支持通过注入条目透传。
3. Kiro CLI `quota()` 的 `QuotaWindow.id` 当前固定 `'monthly'`，前端/账本若有固定 id 约定可在接线验收时统一；`KiroBalance` 重置时间已过时返回 `null` 与旧 `/api/accounts/quota` 的 `dropExpiredWindows` 语义一致。
4. ACP 真实接线若启用交互登录，需要在对应注册点注入 `login` 实现；未注入前适配器继续不声明 `login`，账号页仍走旧账号服务流程。
