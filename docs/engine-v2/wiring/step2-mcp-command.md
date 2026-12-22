# 第 2 步 MCP 命令路径

本包只有测试文件 `server/src/engine/resources/mcpCommand.test.ts`，没有产品改动。被测产品代码是 `server/src/engine/resources/command.ts`（下文简称 `command.ts`）和 `server/src/engine/resources/external.ts`（`external.ts`）；相关接线在 `server/src/engine/resources/index.ts`（`index.ts`）、`render.ts` 和 `server/src/delegate/mcpSync.ts`。下文行号如未特别说明均指 `server/src/engine/resources/` 下的文件。测试只在自己创建的临时目录中放置空占位文件和 `.mcp.json`，不执行占位文件、不读取真实 MCP 配置。现状：8 个测试、27 处变异只在内存里设计过，均未运行。

## 做什么

1. `resolveMcpCommand` 把 stdio MCP 的 `command` 解析为宿主上的绝对路径：绝对路径原样返回，含路径分隔符的相对路径按 `cwd` 解析，裸命令按 `env.PATH` 查找；找不到时保留原值，留给后端报错（`command.ts:18–22` 注释、23–69 行）。
2. `externalServers` 合并用户配置、项目 `.mcp.json`、项目配置和会话策略中的外部 MCP，按禁用名单过滤，并对宿主上的 stdio 命令调用命令解析（`external.ts:47–85`）。
3. `validateMcp` 校验策略中的 `mcp.add` 规格（`external.ts:28–45`）；`mcpInventory` 合并配置来源、隐藏的禁用项和驱动上报的实际状态（`external.ts:87–100`）。
4. 沙箱/VM 放置（`ResourceRequest.paths` 存在）时不在宿主解析命令，保留裸命令和主机路径，由 `renderer(...).server` 做路径映射（`external.ts:80–83`、`render.ts:54–63`）。

## 对外接口与接线点

| 符号 | 位置 | 接线与约定 |
| --- | --- | --- |
| `resolveMcpCommand(command, cwd, env, platform)` | `command.ts:23–69` | `platform` 默认 `process.platform`（27 行）。`external.ts:5,82` 在宿主 stdio 规格上调用；`server/src/delegate/mcpSync.ts:7,9,57` 重导出并在旧委派读配置时调用。 |
| `validateMcp(policy?)` | `external.ts:40–45` | `index.ts:55`、`104–105` 在策略校验和 `effective` 中调用；非法 `add` 抛 `INVALID_ARGUMENT`，文案「MCP 配置不合法或占用了内置服务名」。`policy.mcp.remove` 的名单校验在 `index.ts:47–50`。 |
| `externalServers(r, json, policy, env, watch, pathEnv)` | `external.ts:47–85` | `index.ts:185`（`mcp` 查询）和 `199`（`resolve`）调用，传入 `options.env`、共享 `ResourceWatch` 和 `pathEnv`（`index.ts:34–35,184,199`）；测试也直接调用。返回 `{ servers, specs, disabled }`。 |
| `mcpInventory(external, ids, seen)` | `external.ts:87–100` | `index.ts:188` 调用，合并外部配置、Cosyee 工具 id 与驱动上报的 `seen` 清单。 |
| `renderer(...).server` | `render.ts:54–63` | `index.ts:216` 对 `external.specs` 调用；仅在 `r.paths` 存在且为 stdio 时映射命令、参数和环境值，把 `node`/`node.exe` 归一为 `node`，路径映射要求 guest 以 `/` 开头（`render.ts:24–25`）。 |
| 宿主资源解析入口 | `index.ts:100–108,181–189,191–224` | `effective` 合并策略并校验；`mcp` 做清单查询；`resolve` 把外部 MCP 与工具、Skill、提示词一起生成 `ResolvedResources.mcp`。 |
| 运行时消费 | `server/src/engine/runtime/common.ts:29–51`；`server/src/engine/runtime/engine.ts:135–139` | `resolveResources` 处理临时会话的 MCP 覆盖后交给驱动；`Engine.mcp` 调用解析器的 `mcp` 或退回 `seen.mcp`。 |

## 行为约定

### `resolveMcpCommand`

- 绝对路径直接返回原字符串，不规范化、不检查是否存在（31 行）；含 `/`（Windows 还含 `\`）的相对路径用对应平台的 `path.resolve(cwd, command)` 解析（29–32 行）。
- 只在按 `platform` 选定的平台上解释 PATH：Windows 的 PATH 项先 `trim` 再去掉一对首尾引号，POSIX 不裁剪；空项和非绝对目录被丢弃（33–36 行）。Windows 环境变量名大小写不敏感，只取第一个大小写无关匹配的键（4–8 行）。
- Windows 按 `PATHEXT`（缺省 `.COM;.EXE;.BAT;.CMD`）补扩展名：命令本身已有扩展名时先查原名再依次追加每个扩展名，否则依次追加扩展名；外层按 PATH 目录、内层按候选名查找（53–61 行）。`isFile` 用同步 `statSync`，Windows 只要求是文件（10–16、39–40 行），不检查执行权限。非 Windows 宿主上以 `win32` 模拟调用时还会尝试宿主 `path.join` 的兼容分支（41–42 行）。
- POSIX 要求文件存在且 `accessSync(X_OK)` 成功，同名的不可执行文件跳过（45–51、62–66 行）。
- 找不到命令时原样返回 `command`（68 行），由后端报错。全过程是同步文件查询，不读文件内容、不启动进程、不经过 shell、不缓存结果。
- `externalServers` 只在 `spec.transport === 'stdio' && !r.paths` 时解析命令（`external.ts:80–83`）；因此宿主放置会解析，VM/沙箱放置保留供 `render.server` 映射。

### 外部配置合并、校验与清单

- `parse` 支持 `type`/`transport` 缺省为 stdio；stdio 要求 `command` 是非空字符串（trim 后），`args` 只保留字符串项并展开，`env`/`headers` 保留字符串、数字、布尔值并转成字符串；http/sse 要求 `url` 非空（`external.ts:11–25`）。 `${VAR}` 与 `${VAR:-fallback}` 用 `env` 展开，`env[key]` 为空字符串时使用 fallback 或保留原样（`external.ts:14–15`）。
- 插值环境 `env` 与命令查找环境 `pathEnv` 是两个独立参数；`pathEnv` 缺省为 `process.env`（`external.ts:47–50`、`index.ts:34–35,184,199`）。测试分别用 `env` 验证插值、用 `pathEnv` 验证 PATH/PATHEXT 查找。
- `externalServers` 在 `!r.ephemeral` 时读取用户配置的 `mcpServers`、项目的 `.mcp.json`、按 `pathKey(cwd)` 匹配的项目 `projects[...]` 配置，优先级依次为 user < `.mcp.json` < project（`external.ts:53–73`）；项目条目的 `disabledMcpServers` 和 `disabledMcpjsonServers` 都进入禁用集合（56–58 行）。名称为空或 `cosyee` 的项被忽略，同名项解析失败会删除已有的同名项（61–65 行）。读取 `.mcp.json` 通过 `readJson`，缺失、超过 16 MiB 或 JSON 无效时视为 `{}`（`files.ts:11–33`），并登记父目录监听（`external.ts:69–70`、`files.ts:57–89`）。
- `policy.add` 逐项以 `source: 'session'` 覆盖并清除同名禁用，随后 `policy.remove` 删除（`external.ts:75–79`）。`validateMcp` 拒绝空名称或 `cosyee` 名称、空白 stdio 命令、非字符串 map/args 值以及非法 http/sse url/headers（`external.ts:28–45`）。
- `mcpInventory` 先放入外部 `servers`（禁用项状态为 `disabled`，其余为 `unknown`），有 Cosyee 工具 id 时加入 `cosyee` 项，再把驱动上报的 `seen.mcp` 覆盖进来并沿用配置项的 `source`（保留「配置已移除但会话仍连着」的实际连接）（`external.ts:87–100`）。
- 临时会话（`r.ephemeral`）跳过磁盘配置、`.mcp.json` 和项目配置，只保留 `policy.add`/`remove` 的结果（`external.ts:53,75–79`）；`server/src/engine/runtime/common.ts:43` 还会在没有显式 `mcp.add` 时清空临时会话的 `mcp`。

## 测试覆盖

`server/src/engine/resources/mcpCommand.test.ts` 的夹具在 16–39 行：用 `mkdtemp` 建 `cosyee-mcp-command-` 临时目录，在 `MCP tools` 下建空占位文件 `sample tool.BAT`、`sample tool.CMD`、`sample tool.CMD.CMD`、`direct.exe` 和 `sample tool.EXE`，非 Windows 再建 0600 的裸名文件及 0755 的已安装文件，并写临时 `.mcp.json`；注释说明空文件只供解析器检查、绝不执行（20 行），`afterAll` 递归清理（37–39 行）。

8 个测试：

1. `42–45`：Windows PATH 项去外层空白和引号，混合大小写环境键（`Path`/`PathExt`）生效。
2. `47–51`：Windows 默认扩展按目录逐项查找，未加引号的空格不拆分，缺默认扩展时按顺序命中 `.EXE`。
3. `53–58`：命令已带扩展名时原文件优先，即使该扩展不在 PATHEXT 内。
4. `60–68`：绝对路径原样保留，`./` 相对路径按 cwd 解析，Windows 反斜杠相对路径解析，未命中保留裸名，无 PATH 环境也返回原名。
5. `70–73`：POSIX 跳过同名不可执行文件，选中 PATH 中另一个可执行文件；Windows 上按 `skipIf` 跳过。
6. `105–126`：user/`.mcp.json`/project/session 四类来源覆盖顺序，策略 `add` 恢复禁用项，插值环境与命令查找环境互不借用，`mcpInventory` 显示禁用状态与来源。
7. `128–131`：`validateMcp` 拒绝纯空白命令，错误码 `INVALID_ARGUMENT`。
8. `133–155`：Guest（传 `paths`）不读取宿主 PATH（测试用抛错 getter 证明），保留裸名，绝对命令、参数和环境值被 `render.server` 映射为 `/guest/...`。

测试只覆盖命令解析、配置合并、策略校验和 guest 渲染映射；不启动 CLI、不访问真实 MCP 服务器或真实 MCP 配置。相邻的 `server/src/engine/resources/index.test.ts:521–597` 与 `server/src/mcpSync.test.ts:86–121` 覆盖相关的 `pathEnv` 和旧委派解析路径，但属于其他文件，本包不声称有新的运行结果。当前 8 个测试和 27 处只存在于内存设计中的变异均未运行，没有通过/失败结论。

## 未测项与风险

- 正式 Vitest 运行、27 处变异执行、Windows 与 POSIX 两端实机差异都未验证；本包没有产品改动，测试是否稳定还不能据此判断。
- 后续待 W3（Windows CLI 解析/宿主入口）完成后再测七种驱动的实际启动和 guest；目前未验证真实 CLI 接收解析后的命令、VM 内 `render.server` 映射后的路径能否执行、真实 MCP 服务器连接，也未读取真实 MCP 配置。
- `resolveMcpCommand` 每次调用都同步执行 `statSync`，按 PATH 目录数 × PATHEXT 候选数逐项查询，没有缓存、超时或异步；它在宿主资源解析和 `mcpSync` 读取路径上运行，PATH 很长、目录位于慢盘或频繁重解析时会阻塞事件循环并增加延迟。
- 绝对路径不校验存在性和类型；未命中的裸命令原样交出，真正错误要到驱动启动时才能发现。Windows 环境变量名重复大小写时只使用第一个匹配键；`PATHEXT` 大小写和引号处理、POSIX 可执行位受宿主文件系统影响，未在真实 Windows/POSIX 双端运行。
- Guest 路径映射完全依赖 `render.server`，`externalServers` 只负责在 `r.paths` 存在时跳过宿主解析；映射覆盖的根目录、非 ASCII/空格路径以及 `node` 归一化需要随 guest 实际运行验证。`.mcp.json` 无效、缺失或过大时会静默当作空对象，属于现有容错读取行为。
