# 第 2 步 W3 · Windows 宿主 CLI 入口准备

## 调用边界

`server/src/engine/host/windowsCli.ts` 的 `prepareWindowsCli(type, cli, options)` 返回 `Promise<NonNullable<DriverContext['cli']>>`。当前只有工具和定向测试。宿主工厂、适配器、登录、探测和启动入口均未接入。

1. 先决定运行位置。VM 保留内置 CLI，不在宿主上定位，传 `placement: 'vm'` 时原样返回且不访问文件。其它系统沿用自己的定位器。
2. Windows 直连宿主按已有显式配置、PATH、默认目录的顺序选定一个绝对路径。调用 `await prepareWindowsCli(type, selected, { placement: 'host', node: selectedNode, arch: process.arch })`。传原始候选和已有前置参数，禁止用本工具重新排序、静默替换失效覆盖或把所有命令统一改成 Node。模块不读 PATH，不试跑版本，不缓存安装结果。
3. 准备成功后由宿主注入 `DriverContext.cli`。保留 `version` 和前置参数，Node 入口放在 `args[0]`，驱动在后面追加运行参数。已准备好的 Node 命令必须与所选解释器一致，首参数必须是对应包的固定入口。Codex 改用 EXE 时只移除被替代的脚本路径。ACP 见 `engine/adapters/acp/rpc.ts:152-157`、`engine/adapters/acp/driver.ts:66-82`。继续交给托管的 `ctx.spawn`，不经过 shell、不增加转义层。W2 的批处理拒绝规则及最终命令行长度限制保持原样。
4. `INVALID_ARGUMENT` 表示路径含混，`UNSUPPORTED` 表示无法验证该布局，`ENGINE_UNAVAILABLE` 表示缺文件、读取或解码失败、JSON 无效或未选定所需 Node。失败向上传递，不改走其它命令，不回退到垫片或自行 spawn。

## 能确认的候选

下表的路径相对 `node_modules`。可传完整包根、固定脚本，或同名 npm 垫片。独立 EXE 只接受对应的文件名。定位器仍负责判定安装来源是否可信。

| 类型 | 独立 EXE | npm 包与固定入口 | 证据及待接线约束（相对 server/src） |
|---|---|---|---|
| claude | claude.exe | `@anthropic-ai/claude-code/cli.js` | `engine/adapters/claude/cli.ts:10-26,35-42,59-78` 目前只转换全局批处理。沿用宿主选定的 Node，保留 JSON 设置和提示。 |
| pi | pi.exe | `@earendil-works/pi-coding-agent/dist/bundle/cli.js` | `delegate/pi.ts:46-56,80-116,191-196` 旧版可猜默认 bin 或用其它相对路径，本层只认有清单佐证的固定入口。原先使用当前 Node。`engine/adapters/pi/driver.ts:85-110,142` 还用首参数定位扩展。 |
| dsh | 无 | `@deepseek-ai/dsh/lib/bin.js` | `delegate/dsh.ts:15-18,37-83,124-154,184-207` 的邻近 Node、专用运行时、PATH、当前进程和版本筛选留给宿主。任意目录名的自定义包根暂不认。旧委派按包 engines 筛选，缺省门槛为 24.9。`engine/adapters/dsh/profile.ts:10-38,105-121` 另查 `^24.22.3` 或 `>=26.13.1`，两套判断未统一。 |
| codebuddy | codebuddy.exe | `@tencent-ai/codebuddy-code/bin/codebuddy` | `delegate/codebuddy.ts:36-110` 原先优先当前 Node，否则查 PATH。`cbc` 仅作同目标垫片别名。未知 shebang 不读取。`engine/adapters/codebuddy/protocol.ts:21-35` 的多行提示仍是一个参数。 |
| codex | codex.exe | `@openai/codex/bin/codex.js`，优先下述平台 EXE | `delegate/codex.ts:32-104` 和 `engine/adapters/codex/common/rpc.ts:19-33,65-66`、`engine/adapters/codex/pool.ts:57-65`。新适配器默认在 PATH 中只查 EXE，宿主需明确提供选好的 npm 候选，保留带引号的 `-c` 配置。 |
| agy | agy.exe | 无 | `delegate/agy.ts:10-30` 曾枚举批处理。`engine/adapters/agy/protocol.ts:65-82` 需要真实进程对应日志，只交原生入口，拒绝所有垫片，实际 PID 留待接线验证。 |
| kirocli 及其它 | 未登记 | 未登记 | 缺可迁移的 Windows 正式入口证据。不得按同名文件猜测，需单列调研后再登记。 |

Codex 的 npm 平台解析只认 x64 / arm64，对应 `x86_64-pc-windows-msvc` / `aarch64-pc-windows-msvc`。固定尾部为 `vendor/<三元组>/bin/codex.exe`。依次查主包下 `node_modules/@openai/codex-win32-<arch>`、同层提升的该平台包、主包自身。前两种要求平台包清单同名。只跳过缺失的 EXE，文件或平台身份异常立即失败。三个候选都没有时，仅在明确传入 Node 且主包和入口通过核对时返回 Node + `bin/codex.js`，此时直接 PID 属于 Node，不能据此认定内部原生程序可用。未支持异名 npm alias、任意祖先提升或其它 vendor 层级。显式给定 npm EXE 也核对平台、尾部路径和所属包，不重选其它版本。

## 文件验证和限制

- 只接收盘符绝对路径，允许正、反斜线、Unicode、空格和括号。拒绝 UNC、设备名、数据流、点段、空段、末尾空格或点。盘符转大写，余下部分需与 `realpath` 精确一致，大小写别名、短路径、目录重定向或链接可能被拒。各文件必须是普通文件。
- 全局垫片只认同目录 `node_modules/<包>/<入口>`，局部只认 `node_modules/.bin` 下的 `../<包>/<入口>`。支持已登记名称的 `.cmd`、`.bat`、`.ps1` 中已知 npm Node 转发样板，所有转发行必须指向同一固定目标。未登记样板、自定义附加命令、无扩展名 sh、任意绝对转发或其它上跳均拒绝。不解释脚本控制流。
- 每个垫片或 `package.json` 最多 64 KiB，先核对类型和大小，打开后再比设备、文件号和类型，最多请求原大小加一字节，长度变化即拒绝，始终关闭句柄。UTF-8 严格解码，JSON 禁止重复键。`name` 精确匹配，`bin` 的指定键必须对应固定入口，拒绝大小写冲突及别名分歧。Pi、DSH、Codex 也接受对应入口的字符串 bin。只归一化分隔符及单个前导 `./`，清单或垫片文字不参与路径拼接。
- 只核对布局和文件身份，不读脚本入口或二进制正文，不验证签名、来源或版本，不解决检查结束后的文件替换。宿主须选可信的安装目录和 Node，不能把任意会话目录当作搜索根。保留原定位器的错误与覆盖语义，接线时不得因校验失败再试 PATH。

## 每次定位开销

2026-12-18，Windows x64，Node 24.22.3，同机本地临时目录内的虚拟 npm 安装（Unicode、空格、括号），只用占位文件。主清单 4096 B，平台清单 512 B，极限样本把垫片和清单各补至 65536 B。临时脚本通过现有 esbuild 内存加载模块，逐案先核对结果和文件调用数，撤去计数后计时。每轮每类串行预热 30 对、测 300 对，交替先后顺序。三轮均用相同脚本和负载，未控制其它系统负载。

新增环节此前无同功能基线。以已知最终目标、只做一次异步 `stat().isFile()` 并构造相同结果作对照，衡量完整校验增加的成本，不代表旧定位器端到端速度。观察目标为本地热缓存单次 p95 在 5 ms 内、路径探测有界、不读二进制。箭头为基线到 W3，耗时单位 ms。第一轮在补充 bin 大小写冲突和预选 Node 存在性校验前，第二、三轮为最终代码。

| 入口 | lstat / realpath / 打开次数 / 读取 B | 首轮 p95 | 复测 p95 | 再测 p50 / p95 |
|---|---|---|---|---|
| Agy 独立 EXE | 1/1/0/0 | 0.219 → 1.029 | 0.058 → 0.254 | 0.039/0.058 → 0.185/0.265 |
| Claude 全局 cmd | 4/4/2/4440 | 0.197 → 4.937 | 0.077 → 2.387 | 0.038/0.056 → 1.564/1.787 |
| Pi 局部 .bin/bat | 4/4/2/4448 | 0.158 → 3.854 | 0.071 → 2.297 | 0.036/0.054 → 1.552/1.805 |
| DSH 包根 | 3/3/1/4096 | 0.279 → 6.256 | 0.060 → 1.082 | 0.039/0.056 → 0.825/1.018 |
| CodeBuddy 固定脚本 | 3/3/1/4096 | 0.182 → 4.144 | 0.063 → 1.128 | 0.039/0.064 → 0.836/1.025 |
| Codex 内嵌平台包 | 5/5/3/4946 | 0.325 → 10.845 | 0.066 → 2.561 | 0.044/0.064 → 2.044/2.398 |
| Codex 同层提升 | 6/5/3/4946 | 0.932 → 38.897 | 0.054 → 2.288 | 0.038/0.055 → 2.054/2.378 |
| Codex 主包 vendor | 6/4/2/4434 | 0.502 → 11.128 | 0.056 → 2.021 | 0.043/0.064 → 1.808/2.190 |
| Codex 无 EXE 转 JS | 7/4/2/4434 | 0.237 → 7.387 | 0.054 → 1.996 | 0.039/0.060 → 1.885/2.353 |
| Claude 两个 64 KiB 文件 | 4/4/2/131072 | 0.224 → 7.683 | 0.053 → 1.867 | 0.037/0.057 → 1.701/1.950 |

每次打开还有一次句柄 stat、一次有界 read、一次 close。上表为成功路径，失败提前终止。已选 Node + JS 的 Node 只查一次，若转 Codex EXE 还须确认原 Node 存在。显式 npm 平台 EXE 查平台清单和 EXE，各一次 lstat 和 realpath，打开一次清单。每次定位最多探测 7 个文件、打开 3 个小文本文件，不扫描目录，不按事件或 token 重做定位。

首轮多类超出观察目标，提升包的基线和 W3 尾延迟均升高，原因未定位。两次最终代码复测均达观察目标，不能据此推断优化幅度或保证延迟。未测冷缓存、并发启动、真实安装、版本探测、进程创建、会话总耗时或界面流畅度。

## 并行阶段自证

- 使用独立 `cosyee-w3-*` 临时根，每次单独设置 HOME、USERPROFILE、应用数据、临时目录、npm 与 Vite 缓存、COSYEE_HOME、COSYEE_PORT=0。临时 Vitest 配置仅收集本包文件，`npm.cmd --prefix F:/Cosyee-engine run test -w server -- --config <隔离配置> F:/Cosyee-engine/server/src/engine/host/windowsCli.test.ts`，正常 43/43。W2 只调用命令准备函数。文件替换、重定向和无权限由内存文件系统模拟，不建链接。
- Vite 前置插件逐次核对原文件与转换输入，唯一命中替换一次，每次独立跑全部 43 项，检查对应失败用例和业务原因。M01–08 覆盖 VM、白名单、绝对路径，M09–20 文件身份、长度、解码和关闭，M21–28 转发、名称、后缀和局部目录，M29–37 包名、重复键和 bin，M38–47 架构、候选优先级、错误和直接 EXE，M48–60 预选 Node、参数、入口和版本，M61–64 错误脱敏、PowerShell 转发和相对路径。64 个均检出。M62 初试消息含 JSON 解析错误字样，未计入，改为只泄露模拟路径后由脱敏断言检出。
- 撤去插件后正常 43/43，变异前后 SHA256 相同。实现 `6BE11BCF9C0CDB8FD8B891C97BFF3886B20E2053713F5AE789ABAA237DC2A899`，测试 `A454C5AE8DA8C8E1D0ADC5079C0B9E8B6CB3C3FF94648829BB775DBA33755280`。
- 待独占窗口跑 engine 全量、server tsc。后续单列宿主注入、真实 npm 版本及模板、真实 CLI、Agy 日志 PID、Windows Job 回收和各适配器参数实测。本阶段不改生产入口、旧链路、VM、知识库或进度表。
