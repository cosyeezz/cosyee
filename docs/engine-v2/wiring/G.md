# G 会话界面接线说明

## 当前进度 / 剩余事项

- 2026-12-17 第三轮接手并完成验收整改：读完 `round2/G.md`、`round3/common.md`、契约与调研，核对 `web/src/engine/` 全部文件；修复切模型未处理旧思考强度、mirror 契约外未知事件折叠与通知、账号仅按 accountId 匹配的问题，并补齐迟到 usage 归属测试。
- 本组测试 4 个文件 35 例全部通过（`npx vitest run src/engine --root web`）；`npx tsc -p web/tsconfig.json --noEmit` 无输出；设计规范测试仅有既有的 `web/src/ui/mail/MailPanel.css` `no-custom-component 0 → 20`，本组文件 0 违规。
- 无头浏览器截图自查完成（系统临时目录内的临时预览入口直接引用仓库源码、随机 `127.0.0.1` 端口、模拟 `fetch`，使用独立 `chrome-headless-shell`，不连接用户服务或 Chrome，不产生可见窗口）：深/浅主题、1280 与 420 宽共 4 张，布局和换行正常。截图在系统临时目录 `C:/Users/dane/AppData/Local/Temp/engine-g-preview/`（未放入工作树）。
- 剩余：第 2 步接线（本组不接生产入口）。等待主代理补两处契约后，把会话资源覆盖策略和 WebSocket 游标接进页面；见「契约问题清单」。本组目录内无未完成代码项。

## 入口一览

| 文件 | 导出 / 位置 | 职责 |
| --- | --- | --- |
| `web/src/engine/client.ts` | `engineApi`（43-70）、`EngineHttpError`（7-12） | 按 `ENGINE_ROUTES` 访问全部 HTTP 接口；保留结构化 `EngineError`，非 JSON 网关错误不回显正文。 |
| `web/src/engine/queries.ts` | `useEngineQuery`、`useEngineCatalog`、`useEngineAccounts`、`useEngineModels`、`useEngineSession` | 请求随参数 memo、中止旧请求、切换参数不显示旧数据；`reload` 对 models 带 `fresh=true`。 |
| `web/src/engine/mirror.ts` | `createEngineMirror`（22-88）、`SubscribeEngine`（14-16） | 每个打开会话一份状态镜像；空游标等初始快照，按 `epoch/seq` 续传，缺号从最后连续位置重订，换代强制取快照，过期订阅回调不能写入。`message/notice` 与契约外未知 `kind` 只更新游标并转交 `onEvent`，不折叠状态、不通知状态订阅者；`EngineUsage.turnId` 优先于事件外壳回合号折叠，避免旧回合迟到用量混入当前回合。 |
| `web/src/engine/EngineDisplay.tsx` | `EngineIcon`、`EngineIdentity`、`canUse`、`EngineCapabilities`、`EgressStatus` | 名称和图标只取自描述符；`canUse` 判断未声明/停用/模型级能力；出口状态只读展示五种状态与原因。 |
| `web/src/engine/EnginePickers.tsx` | `EnginePicker`、`EngineAccountPicker`、`accountKey`、`EngineModelPicker`、`EngineSetup`、`LoadFailure`、`selectedModel` | 引擎选择保留不可用项及原因且不自动替换；账号默认项不固化成显式选择，按 machine+type+accountId 三元匹配，不存在/不匹配的失效值显示「原账号不可用」，存在但停用或需登录的账号显示标签加状态且禁用；模型/思考强度切换，新模型支持旧强度则保留，不支持则清除本地强度；`EngineSetup` 统一新建/交接选择，账号就绪按 machine+type+accountId 三元匹配，切引擎/账号清下级。 |
| `web/src/engine/EngineSessionControls.tsx` | `EngineSessionControls`（19-75） | 会话头部模型与思考强度编辑；PATCH `configure`，强度单选只发 `effort`，切模型在同一次 PATCH 携带保留的 `effort` 或清除用的 `effort:null`；反馈实际采用值、生效时机和错误；能力按会话声明且没有声明可选入口时不显示。 |
| `web/src/engine/configuration.tsx` | `fieldStatus`、`useEngineSave` | 解析 `ConfigureResult.fields` 并抛出字段错误；同一实例保存期间不交叉覆盖，卸载中止请求。 |
| `web/src/engine/EngineResourcePanel.tsx` | `EngineResourcePanel`（13-105） | 引擎默认（PUT `policy`）和单会话（PATCH `configure {resources}`）两种模式；保留未改动的 Skill/MCP；会话工具策略未知时禁用会覆盖整份 tools 的编辑；修改后重新列举实际工具/Skill 状态。 |
| `web/src/engine/ResourceLists.tsx` | `ToolPanel`、`SkillPanel`、`ReadOnlyWarning` | 工具策略开关与模型实际可见性分列，锁定项/禁用类别约束，白名单 `only` 增补；Skill 三态 `on/user-invocable-only/off`；只读智能体仍能执行 shell 时提示可能写文件；长列表搜索 + 每页 30 项。 |
| `web/src/engine/engine.css` | `.engine-*`（1-49） | 本组辅助布局与换行，不新增自造组件类。 |

## 接线步骤（第 2 步）

### 1. 目录与 HTTP

- 页面只连自己的服务端，跨机由服务端转发：`useEngineCatalog()` 取本机引擎，传 `machine` 时取该机器目录。所有引擎选项、名称、图标、可用性与原因以 `EngineDescriptor` 为准，不按引擎名写分支。
- `useEngineAccounts(type, machine)`、`useEngineModels(type, machine, accountId)` 只加载已声明能力且选择有效的下一级；`useEngineSession(id, machine)` 取 `EngineSessionView`。`fresh` 只在用户点刷新时传。
- 发送、排队、中断、答复仍走现有 WebSocket 消息；本组不重复定义这些接口。可选操作经 `engineApi.invoke(id, { cap, op, payload })`，入口先用 `canUse(view.capabilities, cap)` 判断，不自行写引擎例外。

### 2. 替换 `DraftEnginePicker` / `DraftSetupPicker`

- `web/src/ui/composer/DraftEnginePicker.tsx:4-12` 的 `ENGINE_ITEMS` 与四引擎分段控件换成 `EnginePicker`：
  - 外层用 `useEngineCatalog()` 取 `engines`，受控 `value` 用 `EngineType`，`onChange` 只改引擎类型并清掉草稿账号/模型/强度（与 `MainApp.changeDraftEngine` 现有行为一致）。
  - `EnginePicker` 在 2–5 个可用且短名称时自动用分段控件，否则用 `Select`；不可用项保留原因并禁用，选中值不在目录里时回退显示原始类型，不悄悄换成别的引擎。
- `MainApp.tsx:488` 草稿初始值、`:1287-1292` 恢复已保存引擎、`:1591-1601` 新建会话重置不能再写死 `claude`；`useDraftModelMemory.ts:23,28` 的 `DRAFT_ENGINES` 改为按目录校验，目录尚未读到或已保存引擎不在目录时才取可用默认项。
- `DraftSetupPicker.tsx:12,32,71`（窄屏）同样改用目录描述符：类型列表来自 `EnginePicker`，名称由 `EngineIdentity` 解析，未知类型显示原始 id。
- 替换完成后 `ENGINE_ITEMS` 与 `DraftEnginePicker` 可删除。

### 3. 替换 `HandoffDialog` 与 `useSessionAccount`

- `HandoffDialog.tsx:10,81` 删除 `ENGINE_ITEMS` / 本地 `engineLabel`，改从引擎目录取描述符名称；`:227-230,274-279,352-362` 的类型选择改用 `EnginePicker`（传入目录中除原会话类型外的可用描述符），`switchEngine` 切类型时清目标账号、模型、强度。整理用一侧保持原会话类型不变。
- `useSessionAccount.tsx:14,422-486` 不再从 `ENGINE_ITEMS` 固定生成 `targets`，也不写死额外加载 `agy/codex/pi`：以目录中的其它引擎描述符生成 targets，每个目标的账号走 `useEngineAccounts`，模型走 `useEngineModels`，保留现有额度/记忆/交接偏好逻辑。`:365,439` 的旧 `api.engines(account)` 模型查询改为 `engineApi.models` 查询。
- 交接框若进一步统一表单，可用 `EngineSetup` 的受控 `EngineSelection`（`type/account/model/effort`）：未显式选账号时保持 `account` 缺省以沿用服务端默认；显式账号不存在或与 machine/type/accountId 不匹配时 `EngineAccountPicker` 显示「原账号不可用」且不再加载模型，存在但停用/需登录时标签附状态并禁用；切换引擎/账号自动清掉下级选择。额度窗口和推荐账号仍留在上层 `accountAvail`，不进本组组件。
- 旧 `EngineId`（`web/src/core/api.ts`）在接线时换成契约的 `EngineType`；`HandoffChoice.engine` 和 `SessionConfig.engine` 的旧联合类型分别处理兼容，迁移前保留读取旧值的能力。

### 4. 替换 `SessionCard` / `SessionRow` 的写死名称和图标

- `web/src/ui/sidebar/SessionCard.tsx:60` 的 `ENGINE_LABEL` 与 `:733` 的事实项、`SessionRow.tsx:11,127` 的标题尾部徽标、`handoffDefaults.ts:41,51` 的 `ENGINE_NAME` 均改为描述符查询：按 `(machine, engine)` 找到 `EngineDescriptor` 后用 `EngineIdentity`（或 `engine.label` + `EngineIcon`）；找不到时显示原始类型字符串，不使用映射表下标导致空白。
- 是否显示徽标的条件不再写 `engine !== 'claude'`；由会话引擎与当前默认引擎是否不同、或上层决定展示，旧数据没有引擎字段时按兼容默认处理。
- `SessionCardTarget.engine`、`SessionSummary.engine` 的取值类型后续随契约统一为 `EngineType`，本组组件只认描述符。

### 5. 替换 `BrandIcon` 写死的引擎标识表面

- `web/src/ui/icons/BrandIcon.tsx` 保留账号页、用量页等既有品牌图标资产，不做破坏性修改。
- 会话引擎界面统一用 `EngineIcon`（`EngineDisplay.tsx:16-19`）：只把 `descriptor.icon` 的本地资源名（如 `claude/codex/pi/kiro/agy/antigravity/codebuddy/dsh/api`）查表成 `BrandKind`；查不到、空值或任意 URL/未知字符串都用通用 `tool-agent` 图标，不发外部请求。新增引擎由服务端返回新的资源名，再在本组映射表补一项，不在业务组件里写引擎名。
- 引擎表面已有 `BrandIcon` 直接写死 `kind="claude"` 或 `brandOf(backend)` 的位置（如 `SubagentList.tsx`、`routeControls.tsx`、`UsageSection.tsx`、`LedgerPanel.tsx` 等）在本组组件接到对应位置时，优先换成会话/路由描述符驱动的 `EngineIcon`；账号分组等非 Engine 语义的图标保留。

### 6. 会话控制、可选能力入口与只读提示

- 会话头部挂 `EngineSessionControls`：
  - 传 `engines`（目录）、`view`（`useEngineSession` 所得）、`state`（见第 7 步，收到首份快照后才传）。
  - 模型/强度修改由组件内部 PATCH：模型切换时旧强度在新模型支持则与模型一起保留，不支持则同次 PATCH 发 `effort:null` 清除；`EngineSetup` 的本地受控选择同步保留或清除强度。会话头部仍以已生效值为准，排队中的设置只显示实际生效时机和值，不在本地抢先改选中项，`next-turn/next-start` 结果等到 `settings` 事件或后续快照更新显示。
- 所有可选能力入口（插话、回退、分叉、压缩、图片输入、提问、计划模式、额度、登录、子代理、后台任务）在渲染前用 `canUse(view.capabilities, id, model)`；未声明、`disabledReason` 有值或模型不支持时不显示入口。`EngineCapabilities` 只用于展示能力清单和停用原因，不替业务入口做判断。
- 出口状态用 `EgressStatus`（只读，不提供选择出口的入口）；来源为 `state?.egress ?? view.info.egress`。代理绑定由拓扑页配置，会话页不保存出口。
- 只读/受限智能体：若上层知道会话是只读，传 `EngineResourcePanel` 的 `readOnly`；资源面板把「禁用 edit 类」也视为只读（判定在 `EngineResourcePanel.tsx:85`，只读警告在 `ResourceLists.tsx:43-50` 展示），并在 shell 工具仍启用或模型可见时显示「只读智能体仍可执行命令，可能通过命令写入文件」。不要只隐藏编辑工具而不加提示。

### 7. 会话镜像与 WebSocket 订阅

- 每个打开会话持有一份 `createEngineMirror(sessionId, onEvent)`，不要随 WebSocket 重连重建。用 `useSyncExternalStore(mirror.subscribe, mirror.getSnapshot)` 读状态；`mirror.connect(subscribe)` 在页面打开/连接建立时调用一次，断开或用完调用返回的停止函数；重连时对同一个 mirror 再 `connect`，自动沿用最后连续游标。
- `SubscribeEngine` 适配器由服务端/现有 WS 桥实现（当前缺契约字段，见「契约问题清单」）：
  - `subscribe(sessionId, after, receive)` 发送订阅请求并带上 `after`（首次为空，服务端先发快照）；返回注销函数，注销后旧订阅的迟到帧不得再调用 `receive`（可用订阅代际或服务端确认保证）。
  - 收到服务端帧后转成完整 `EngineEvent` 交给 `receive`；`mirror` 会过滤其他会话、非 v1、重复序号和过期快照，并在缺号/换代时自行重订。
- 首份快照前只显示 HTTP 视图的 `view.info`/`view.capabilities`，不要把 `createEngineSessionState()` 的默认 `egress: { mode: 'direct', state: 'idle' }` 传给界面（否则快照未到会误显示直连）。用 `mirror.getCursor() && state` 或额外就绪标记。
- `onEvent` 处理高频帧：`message` 的 `event.data` 是现有渲染形状，直接送旧消息 reducer/渲染器；`notice` 走现有提醒/提示；不要把它们塞进 `applyEngineEvent`。状态镜像已由共享折叠逻辑更新 `status/turn/queue/request/settings/context/compaction/egress/usage/closed` 等；未知事件类型忽略，不崩界面。
- 已有 WebSocket 消息帧（`event/replay/status/queue/prompts` 等）在接线期间可继续服务旧页面；新会话视图和 `EngineEvent` 通路接好后按主代理计划统一替换，避免同一会话双份状态源。

### 8. 工具 / Skill / 默认资源面板

- 在设置页/会话资源入口挂 `EngineResourcePanel`：
  - 引擎默认：只传 `type`、`capabilities`、`scope`（`machine`，可选 `accountId/cwd`，不传 `sessionId`）；组件 GET `policy` 后 PUT 保存，保留页面未操作的 Skill 和 MCP 字段。
  - 单会话：传 `scope.sessionId` 及 `sessionPolicy`、`onSessionPolicyChange`；`sessionPolicy` 必须来自服务端会话视图的完整资源覆盖策略（见契约问题）。服务端明确没有覆盖、沿用默认时传 `{}`，旧会话/未知时传 `undefined`，此时工具编辑禁用、Skill 仍可逐项改。
  - 仅在对应能力 `tools`/`skills` 未停用时组件才发起请求与显示面板；`mcp` 管理面板不在本组范围，但两种模式保存时都不会丢掉 `policy.mcp`。
- 资源列表每次以引擎重新列举的 `tools/skills` 为准刷新，不能从开关状态推断模型可见性；锁定项显示原因，禁用类别下单项不可启用，只读提示由上述 `readOnly`/edit 禁用触发。

## 旧入口替换与可删旧代码

| 旧入口（现存位置） | 接线后 |
| --- | --- |
| `web/src/ui/composer/DraftEnginePicker.tsx:4-12` 的 `ENGINE_ITEMS` 与 `DraftEnginePicker` | 引擎目录 + `EnginePicker` / `EngineIdentity` |
| `web/src/ui/composer/DraftSetupPicker.tsx:12,32,71` | 同上；窄屏不再单独维护四引擎列表 |
| `web/src/app/MainApp.tsx:11,488,1287-1292,1514-1516,1595-1601,3615` 的草稿引擎与 Claude 分支 | 目录驱动的草稿引擎；会话配置/资源/出口/模型改用本组组件与 `engineApi` |
| `web/src/app/useDraftModelMemory.ts:23,28` 的 `DRAFT_ENGINES` | 按目录校验引擎；未知时回退可用默认项 |
| `web/src/ui/header/HandoffDialog.tsx:10,81,227-230,274-279,356-362` | 目录描述符 + `EnginePicker`（或 `EngineSetup`）；`engineLabel` 用描述符名称 |
| `web/src/app/useSessionAccount.tsx:14,365,439,467-486` 的 `ENGINE_ITEMS` / `api.engines(account)` / 固定 extra | 目录 targets + `useEngineAccounts`/`useEngineModels`；交接和换号保留额度/记忆逻辑 |
| `web/src/ui/sidebar/SessionCard.tsx:60,733`、`SessionRow.tsx:11,127`、`handoffDefaults.ts:41,51` | 描述符名称与 `EngineIdentity`，未知回退原始类型；`ENGINE_LABEL`/`ENGINE_NAME` 可删 |
| `web/src/app/useEngineData.ts:41,83` 的非 Claude 模型分支与 `useSessionAccount.tsx:95,191,256` 的 Claude 专用账号分支 | 统一走 `engineApi`/`useEngineCatalog`/`useEngineAccounts`/`useEngineModels`/`useEngineQuery` |
| `web/src/ui/composer/...` 以外的引擎面 `BrandIcon` 写死类型 | 会话/引擎面用 `EngineIcon`；`BrandIcon` 仅保留品牌资源 |

旧入口在整条链路替换完并通过回归后一起删除；本组未改上述旧文件，第 2 步接线前它们仍是当前页面入口。

## 目录外 import 清单

均为 web 现有公共依赖，第 2 步保留，不涉及服务端或虚拟机打包边界。

| 文件 | 目录外 import |
| --- | --- |
| `client.ts`、`queries.ts`、`mirror.ts`、`EngineDisplay.tsx`、`EnginePickers.tsx`、`EngineSessionControls.tsx`、`EngineResourcePanel.tsx`、`ResourceLists.tsx`、`configuration.tsx` | `@cosyee/shared` |
| `EngineDisplay.tsx`、`EnginePickers.tsx`、`EngineSessionControls.tsx`、`EngineResourcePanel.tsx`、`ResourceLists.tsx`、`configuration.tsx` | `../ui/kit` |
| `EngineDisplay.tsx` | `../ui/icons/BrandIcon`、`../ui/icons/Icon` |
| `EngineSessionControls.tsx` | `../ui/icons/Icon` |
| `queries.ts`、`configuration.tsx`、`EngineResourcePanel.tsx`、`ResourceLists.tsx` | `react`（生产依赖：hooks 与 `ReactNode` 类型） |
| `mirror.test.ts`、`EngineControls.test.tsx`、`EngineResourcePanel.test.tsx` | `@cosyee/shared` |
| `EngineControls.test.tsx` | `../ui/kit/selectTestUtils` |
| 4 个测试文件 | `vitest`；`EngineControls.test.tsx`、`EngineResourcePanel.test.tsx` 另用 `react`/`react-dom/client` |

## 契约问题清单（未改契约）

1. **会话视图缺少完整的资源覆盖策略**
   - 现状：`EngineSessionView` 只有 `{ info, capabilities }`（`shared/src/engine/api.ts:40-43`），`EngineSessionInfo` 也没有资源字段；F 组 `server/src/engine/consumers/routes.ts:196-198` 也只返回这两项。`EngineResourcePanel` 需要 `sessionPolicy?: ResourcePolicy`（`web/src/engine/EngineResourcePanel.tsx:13-20`）：`{}` 表示已确认本会话沿用引擎默认值、可基于默认工具策略编辑；`undefined` 表示旧会话覆盖未知，只能只读查看整份工具策略、Skill 可逐 id 修改。
   - 建议：在 `EngineSessionView`（或 `EngineSessionInfo`）增加可选 `resources?: ResourcePolicy`。语义必须区分：字段存在表示服务端已知的会话覆盖策略（空对象 `{}` = 无覆盖/沿用默认；字段内的 `tools` 必须包含完整的 `only/disable/disableCategories`，`skills` 为该会话的覆盖映射，`mcp` 为接入/移除覆盖）；字段缺省表示未知/旧会话。页面原样传给 `EngineResourcePanel.sessionPolicy`，保存后通过 `onSessionPolicyChange` 或重新 GET 同步。
   - 同时确认单会话 PATCH `{resources: {skills: {[id]: mode}}}` 的合并语义是按指定键更新会话覆盖而不是替换整份 `ResourcePolicy`（组件故意只发变更的 Skill 键以防未知工具策略被覆盖）；`ConfigureResult.fields` 在改 `resources.tools/skills/mcp` 时分别返回对应字段（`tools` / `skills` / `mcp`），`fieldStatus` 依赖该键判断错误与生效时机。

2. **现有 WebSocket 没有定义 `epoch/seq` 游标与引擎事件订阅帧**
   - 现状：`shared/src/protocol.ts:2880` 的 `ClientMsg` 只有 `{ t: 'subscribe'; sessionId }`，没有 `after` 游标；`:3413` 的 `ServerMsg` 只有 `{ t: 'event'; sessionId; e: unknown }`，没有 `epoch/seq/kind`。`contract-notes.md` 只写了“事件推送沿用现有 WebSocket 消息，只加 seq/epoch 游标”。
   - F 组 `server/src/engine/consumers/bridge.ts` 已有局部 `BridgeSubscribe`（20-22，含可选 `after`）和 `BridgeMsg`（12，含 `epoch/seq`），`:163-182` 的 `EngineSocketBridge.subscribe(sessionId, after, receive, machine?)` 已直接转发完整 `EngineEvent`，`:421-433` 解析游标；这些仍是 bridge 局部类型和回调接口，未进入 shared 的 WS 协议。
   - 实现 `SubscribeEngine` 所需的最小字段：
     - 订阅请求：`sessionId` + 可选 `after: EventCursor`（`{ epoch, seq }`）；缺省要求先发 `snapshot`。最好有订阅 ID 或等价代际机制，确保 `unsubscribe` 后不能再收到旧订阅的迟到帧（`mirror.ts:13-16` 的接口约定）。
     - 推送帧：携带完整 `EngineEvent`（`v/sessionId/epoch/seq/ts/turnId?/kind/data`）或与现有 `{t:'event'}` 区分的引擎帧；游标失效或换代先发 `snapshot`。`message` 的 `data` 保持现有 `ServerMsg.event.e` 形状，`notice` 单独提醒。
     - 重连：客户端可以再次订阅并传最后连续游标；若服务端补发窗口已过期，按契约发快照而不是跳号事件。
   - 不改契约的最小改法是给 shared 的 `subscribe` 增加可选 `after`，并给服务端事件帧增加可选完整 `EngineEvent` 字段或新增声明式 `{t:'engine'}` 帧；首份快照前的界面出口继续用 `mirror.getCursor() && state` 规避默认直连态，不新增契约。在此字段定稿前，本组 `mirror.ts` 的 `SubscribeEngine` 接口只要求 `receive` 收到完整 `EngineEvent`，WebSocket 适配层用局部类型顶上即可，不改契约文件。

3. **接入注意（已在组件内遵守）**
   - `createEngineSessionState` 默认 `egress` 是直连 idle（`shared/src/engine/state.ts:23`），父组件在首份快照前不得把默认 state 传给 `EngineSessionControls`/`EgressStatus`，否则短暂显示错误的直连状态；当前 `EngineSessionControls` 的 `state` 注释已说明。
   - `EngineEventMap.message/notice` 是保留帧（`contract.ts`），不使用 `applyEngineEvent` 折叠；`mirror.ts` 只把它们交给 `onEvent`，契约外未知 kind 同样不折叠、不通知；接线时送入旧渲染 reducer，不要再生成一份消息状态。契约新增的 `EngineUsage.turnId` 由本组 mirror 在折叠前优先于事件外壳回合号使用；shared 的 `state.ts` 折叠目前仍只检查事件外壳 `event.turnId`（`shared/src/engine/state.ts:66`）。服务端运行时已经消费 `EngineUsage.turnId`：`server/src/engine/runtime/session.ts:211-223` 校验本会话已知回合（`knownTurn`，`:60-63`）后按目标回合写历史（`store.usage`），并在 `server/src/engine/runtime/events.ts:56-65` 将其作为事件信封 `turnId` 发布。
   - 能力表 `capabilities.md` 与本组一致：未声明或 `disabledReason` 的可选能力不显示入口，只读提示按禁用 edit 类或上层 `readOnly` 触发；MCP 管理面板未在本组实现（只保留 `policy.mcp` 不丢）。

## 验证与未测项

- 本组测试：`npx vitest run src/engine --root web`（工作目录 `F:/Cosyee-engine`）→ 4 文件 35 例通过。
  - `client.test.ts`（4）：契约路径/编码/跨机查询与显式 false；策略 PUT、会话 PATCH、能力 POST；结构化错误与非 JSON 网关错误；未知额度和上下文保持 null。
  - `mirror.test.ts`（8）：空游标快照与帧/重复/过期过滤；断线续传与快照覆盖；缺号重订与旧回调失效；换代强制快照；停止后取消失效；契约外未知事件不改状态引用、不通知、只转交并推进游标；共享折叠含出口、回合收尾与迟到用量修正；按 `EngineUsage.turnId` 归原回合且不混入新回合。
  - `EngineControls.test.tsx`（17）：描述符名称/图标与未知资源；不可用项与旧选择保留；账号/模型请求与换模型清掉不支持的强度；受控模型选择保留或清除本地强度；账号三元匹配、失效提示、停用状态；需登录账号显示状态且不可选；EngineSetup 就绪判断按三元组匹配；切账号中止旧请求；未声明能力无入口与停用原因；会话 PATCH/恢复 null/字段反馈；会话头部切模型保留或同次 PATCH 清除强度；HTTP 视图与镜像更新不重拉模型；镜像驱动出口和模型更新。
  - `EngineResourcePanel.test.tsx`（6）：会话工具列举/锁定/分类/可见性/只读警告；已知白名单保留不在页规则；未知会话策略只读且 Skill 单 id 三态；默认 PUT 保留 Skill 与 MCP；拒绝配置保留状态可重试；未声明面板不请求、90 项分页 30。
- 类型检查：`npx tsc -p web/tsconfig.json --noEmit` 无错误（全量 web）。
- 设计规范：`npx vitest run src/styles/designSpec.test.ts --root web` 的「相对基线没有新增违规」仍因既有 `web/src/ui/mail/MailPanel.css`（20 处）失败，与 G 组无关；单独解析 `ui.mjs spec lint --root F:/Cosyee-engine` 输出，`web/src/engine/*` 在 `byFile` 和 `issues` 中均为 0。
- 截图自查：`C:/Users/dane/AppData/Local/Temp/engine-g-preview/{desktop-dark,desktop-light,narrow-dark,narrow-light}.png`（由同目录临时 `preview.mjs`/`preview.tsx` 在内存模拟数据下生成，未修改工作树，未连接真实服务）。
- 未测项：未接真实后端/真实 WebSocket/真实账号 CLI，未做真实数据量下的滚动性能与接口延迟测试，未做真实浏览器（非 headless）交互与键盘可达性实测；等第 2 步接线后补端到端回归。
