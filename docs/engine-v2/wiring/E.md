# E 组接线

## B、C、D 驱动入口

驱动直接引入 `server/src/engine/resources/mcp.ts`（相对路径 `../../resources/mcp.js`），不要引入宿主侧 `resources/index.ts`。

```ts
import { createCosyeeMcp, listenCosyeeMcp } from '../../resources/mcp.js';

const mcp = createCosyeeMcp(ctx.host, spec.sessionId, spec.resources.cosyeeTools);
// Claude SDK 或已有消息通道，每条 JSON-RPC 消息
const response = await mcp.handle(message, { turnId, toolUseId, signal }); // 第二参及各字段均可省，通知返回 undefined
// 需要 HTTP 的驱动单独调用，绑定本位置的 127.0.0.1 随机端口
const endpoint = await listenCosyeeMcp(mcp); // endpoint.url 含私有路径，禁止记录
mcp.update(patch.resources.cosyeeTools); // 立即限制调用，tools/list 保留启动快照，重建时换新
await endpoint.close(); // HTTP 使用方在失败/关闭时调用
mcp.close(); // 取消未决请求
```

`cosyeeTools` 用裸名，策略和目录用 `mcp__cosyee__<裸名>`。列表为空时跳过注册。外部 MCP 见 `spec.resources.mcp`。驱动需在启动与续接时重传 `spec.systemPrompt`，只向模型列出 `resources.skills` 中的 `on` 项，并让用户可点名手动项。驱动可直接从 `../../resources/tools.js` 引入 `toolAllowed(policy, id, category)` 与 `toolCategory(id)`。

## 当前进度 / 剩余事项

- 接手基线 30 项通过。已完成资源解析、消息与回环 HTTP、策略到 MCP 联测、旧函数对照及驱动依赖核对。补测中修复了宿主未响应取消时请求 id 未释放、仅 stdio MCP 引用插件命令时漏挂 bin、错误配置未返回 INVALID_ARGUMENT 三处问题。
- 独立验收复查的缺陷已全部修复：按名和按类别禁用都保留锁定工具，only、无人值守和宿主封禁优先；临时会话未显式指定 only 时工具全关，Skill 和 MCP 传空对象或只传禁用项也保持关闭；管理包子项在父入口未关闭时可被用户点名读取；内置 Skill 仅 BUILTIN_SKILLS 默认开启；插件扫描同名先到先得。各项回退代码后对应测试均失败，恢复后 51 项连续三轮通过。
- 剩余由第 2 步接入真实宿主服务、状态存储和适配器，第 3 步核验模型实际请求与真实沙箱。契约问题见下文。

## A 组宿主入口

`server/src/engine/resources/index.ts` 导出 `createResourceResolver(options?)`。遵循 `ResourceResolver`，另提供 `mcp(request, seen)` 合并外部配置和实际状态。只将 `resolve` 结果交给驱动，`request.cwd` 为宿主路径。

1. 每台宿主复用一个解析器。用 `configDir(request)` 指定实际账号的 Claude 配置目录，默认账号返回 null。显式指定的账号找不到时由宿主报错。指定 `pluginDir` 为生成插件根目录。附加账号只读该配置目录，保留账号层的配置同步。与旧委派读取逻辑有一处差别，缺字段时不会再读另一个账号兜底。磁盘 MCP 的环境变量仅从显式传入的 `env` 展开。
2. 接入 `policyStore` 读写引擎策略，否则策略只在本实例内存中。用 `skillSettings()` 提供 `overrides`、`seen`、`seedSeen` 对接现有记录。未建立基线传 undefined，已建立空基线传空数组。部分角色、卡片和 Vault 的工具定义随部署变化，用 `cosyeeTools(request)` 返回实际注册的完整清单。缺省使用静态定义，普通委派不带宿主桥，其他用途默认不含 Vault。
3. 先订阅 `watch` 再解析。策略写入通知按引擎筛选，文件通知按 cwd 筛选，无范围的通知要重查全部相关会话。监听目录最多 512 个，最后退订释放。宿主更新注入设置或业务段落时也需触发重算。每次从原始配置调用 `resolve`，Skill 以名称逐项覆盖，工具和 MCP 各自整块覆盖。无人值守强制禁用 ask 和 plan。临时会话忽略默认策略和磁盘 MCP，仅允许 `tools.only` 明列的工具、显式开启或手动的 Skill 和 `mcp.add` 明列的外部服务。传空对象或只传禁用项均不会启用资源。
4. 沙箱传 `paths`，用 `Placement.mount` 应用结果中的只读挂载。项目、账号和附件目录由放置层提供。把映射后的 `resources`、`systemPrompt` 放到驱动参数。向 `basePrompt` 提供不含会话追加文本或重复 Skill 清单的业务段落。不要把解析结果作为下次请求的原文。
5. 用 revision 判断资源内容是否变化。变更时先更新实时调用权限，再按驱动生效时机热推或空闲重建。驱动观测不到时传 null，已有会话把 `inventory()` 结果传给 `tools` 和 `mcp`。工具清单稳定期间禁用只保证阻止新的调用，已发起的业务由宿主处理取消。宿主应响应 signal，本地结束等待无法撤销已发生的操作。

## 契约问题

- `ToolPolicy.disableCategories` 无法区分用户禁用与无人值守强制排除。E 组用局部类型 `EffectiveToolPolicy`，仅在无人值守时给解析后的工具策略附加 `unattended: true`。请将该策略原样传递给 `toolAllowed`，传输时不要仅挑选三个名单字段。若统一扩展契约，建议在最终策略上保留这个来源标记。驱动另有锁定信息时可用第四个可选参数传入最终锁定状态。

- `server/src/engine/contract.ts` 中 `Engine.mcp` 没有对应的 `ResourceResolver.mcp`。本组类补了 `mcp(r: ResourceRequest, seen: DriverInventory | null = null): Promise<EngineMcpInfo[]>`。建议纳入接口，让冷查询也能得到服务来源、禁用状态与配置名。
- 契约只返回 Skill 目录和模式，没有区分用户点名和模型调用的正文读取方法。宿主可直接调用本组实例的 `skillContent(r, id, 'user' | 'model')`，返回映射过的 `{ dir, body }` 或 null。来源由宿主判定。若需通过接口复用，建议补入该方法。驱动原生发现若需要完整 off 映射，当前 `ResolvedResources.skills` 明确不含关闭项，需关闭额外发现或另行约定完整映射。以上均未改契约。

## 旧函数 → 新实现

下表旧路径相对 `server/src/`，新路径相对 `server/src/engine/resources/`。

| 旧入口 | 新入口 | 保留的行为与接线分工 |
| --- | --- | --- |
| `engine/kit/catalog.ts` 的 `staticSessionTools`、`buildToolCatalog`，`claude/manager.ts` 的 `buildStaticEngineContext` | `index.ts` 的 `tools` → `catalog.ts` 的 `toolCatalog` | 冷查询复用静态元数据，不起 CLI。合并驱动清单时分开显示策略允许的 `enabled` 和实际 `visible`，无观测时后者为 null。 |
| `shared/src/lockedTools.ts`（仓库根目录）的 `filterDisabledToolsForEngine`、`isLockedTool`，`engine/kit/mcpBridge.ts` 的 `allowed` | `index.ts` 的 `toolPolicy`、`tools.ts` 的 `toolAllowed`、`catalog.ts` 的 `lock` | 归一化桥工具名，剔除锁定项的按名禁用。only 逐项圈定，宿主封禁和无人值守强制限制优先。其余范围内，共享规则或驱动标记锁定的工具不受用户按名和类别禁用影响，含锁定的 delegate 及从属项。 |
| `skillsDisk.ts` 的 `listDiskSkills`、`listSyncedSkills`、`splitFrontmatter`、`frontmatterDescription` | `skills.ts` 的 `scanSkills`、`split` | 依次读内置插件（加 cosyee 前缀）、项目、账号、已安装插件和当前账号的同步目录，项目优先于账号，同名项先到先得。忽略隐藏、无正文和重名项，异步分批读取。 |
| `claude/manager.ts` 的 `skillModes`、`newSkillNames`、`seedSeenSkills`、`forcedOffSkills` | `skills.ts` 的 `seedSkills`、`resolveSkills` | 仅 BUILTIN_SKILLS 默认开，未列入的内置（如 cosyee:evolve）默认关；2fa、delegate-probe、builtin-skill-creator、engine-onboarding 默认手动。首次建立外部基线，之后新发现的外部项默认手动。保留 agent-browser 默认关、内置整合同类项和不可用云端项强制关。 |
| `systemPrompt/assemble.ts` 的 `visibleSkills`，`claude/manager.ts` 的 `manualSkill`，`engine/kit/tools.ts` 的 `kitTools` 中的 Skill | `resolve`、`skillContent(request, id, source)` | 驱动只展示 on 项。用户点名由上层解析并传 user：普通项允许 on 和手动项；管理包子项（如 offices:xlsx）按 `packs/<包>/<子项>/SKILL.md` 读取，仅在父入口 `cosyee:<包>` 的有效模式为 off 或传入 model 时拒绝，不在目录中列出；普通磁盘项也可读取，读不到子项时回退到普通磁盘扫描。与旧 `manualSkill` 的差别：旧普通项只接受手动模式，管理包子项只看已存覆盖里的父入口是否 off。模型工具调用固定传 model，只能取 on 项。关闭项只出现在 `skills()` 面板。按扫描结果取正文，剥离 frontmatter，替换目录变量。 |
| `delegate/mcpSync.ts` 的 `readMainMcpServers`，`claude/manager.ts` 对 `mcp_status` 的处理 | `external.ts` 的 `externalServers`、`mcpInventory` | 同名优先级从低到高为账号 .claude.json 顶层、项目 .mcp.json、账号的项目配置，沿用两种 disabled 名单。策略 add 可覆盖并启用，remove 最后生效。驱动上报的连接状态优先，面板不返回启动参数和环境配置。 |
| `engine/kit/mcpBridge.ts` 的 `registerEngineMcp`、`engineRpc`，`delegate/mcp.ts` 的 `CosyeeMcp.handle` | `mcp.ts` 的 `createCosyeeMcp`、`listenCosyeeMcp` | 每会话独立入口，清单按启动快照，调用查当前权限。业务处理、角色禁用、卡片、Vault、调用归属和执行前授权仍交宿主。各 CLI 的工具前缀、发现方式和协议特有字段交驱动。 |
| `systemPrompt/assemble.ts` 的 `assembleMainPrompt`、`assembleDelegatePrompt`、`joinPromptSegments`，`claude/runner.ts` 的 `start` | `ResourceOptions.basePrompt` → `resolve` → `render.ts` 的 `renderer` | 业务段落由宿主生成，解析器再追加会话文本、映射位置和计算 revision。每次从原文重算，驱动启动和恢复时都下发。 |
| `claude/manager.ts` 的 `skillModesSig`，`server.ts` 的 `watchSkillAssets` 调用点 | `files.ts` 的 `ResourceWatch` 和 `resolve` 的 revision | 扩大到解析结果、有效 Skill 正文、提示和挂载的内容哈希。监听实际资源文件。原有生成插件、监听源素材和通知设置变更的职责保留在宿主。 |

## 目录外 import 与第 2 步清理

| 来源 | 本组引用文件 | 第 2 步处理 |
| --- | --- | --- |
| `@cosyee/shared` | catalog、external、index、index.test、render、skills、tools | 保留数据类型、模式常量、短名和工具锁定规则。 |
| `../contract.js` | catalog、external、files、index、index.test、mcp、mcp.test、render、skills | 保留契约类型及宿主侧 fault。驱动 mcp 只引类型。 |
| `../../paths.js` | index、external | 保留宿主账号路径与项目路径比较函数。 |
| `../kit/catalog.js` | catalog | 仅宿主静态目录依赖。第 2 步若删除旧 kit，先迁移 staticEngineTools、hostBridgeTools、buildToolCatalog 及其元数据和依赖，再移除此引用。 |
| `node:crypto`、`node:http` | crypto 用于 index、skills、mcp，http 仅 mcp | 保留哈希、随机路径和本位置回环。 |
| `node:fs/promises`、`node:fs` | 前者用于 files、index.test、render、skills，后者仅 files | 保留异步文件操作与监听。 |
| `node:path`、`node:os` | path 用于 external、files、index、index.test、render、skills，os 仅 index.test | 保留路径处理和临时目录。 |
| `vitest` | index.test、mcp.test | 保留测试依赖。 |

所有旧调用点完成迁移后，可删旧 `registerEngineMcp`、`engineRpc` 和对应 HTTP 路由、重复的资源扫描与模式计算、旧委派的重复 MCP 合并。先检查剩余调用方。保留工具业务 handler、Skill 编辑和备份、配置同步、提示段落组装与 CLI 传输转换。旧 `kit/tools.ts` 中仍承担卡片等业务的部分需先接到宿主执行器。

## 验证边界

- 本组测试使用系统临时目录、模拟 HostServices 和 127.0.0.1 随机端口，覆盖消息、POST、断连、错误脱敏、8 MiB 请求上限、关闭、禁用与重建。按 server/tsconfig.json 解析编译选项，仅以 resources 目录文件为根运行 TypeScript 诊断。esbuild 分别打包 mcp 和 tools，前者仅依赖 Node 的 crypto 和 http，后者仅引入 shared。
- 对照 `capabilities.md` §4，E 组验证到解析结果和桥调用。未运行真实 CLI、远端、虚拟机、外部 MCP 服务或模型。管理包子项的解析器读取、父入口关闭、路径限制和沙箱挂载已测；CLI 自带和仅 init 发现的 Skill、宿主对管理包子项的点名与真实斜杠命令、模型可见性、原生斜杠命令、重载时机、委派恢复时提示重传及热关闭仍需接线验收。不能从 enabled 或更新成功推断模型已看不到工具，驱动无法满足要求时需明确报告限制。
