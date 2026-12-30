# 通用 Engine 架构实施方案

> 现状：历史实施方案；旧引擎、旧委派后端类、旧进程池与旧翻译执行器已全部删除，现行实现统一位于 `server/src/engine/**`。

**目标**：上层只通过一个 Engine 入口使用所有引擎；是否走代理由网络拓扑页按"引擎类型 + 账号"决定；本地与远程、直连与代理用法完全一致。

## Context

现在主会话、委派、自动化各有一套启动引擎的代码。引擎名写死在前端约 165 处、服务端约 142 处、委派约 78 处。多一种引擎或多一种运行位置，就要到处改。旧的内置代理靠给进程注入环境变量实现，不能保证不漏流量，已决定放弃。

做完后的样子：

- 新增引擎只需写一个适配器并注册，上层不改。
- 主会话、委派、自动化都是同一种会话，都能点开看过程、接着对话。
- 在拓扑页把账号放进 Namespace，它的全部流量就走那里的节点；节点故障时断网报错，不会改成直连。

**开工条件**：你明确说可以。方案卡倒计时自动通过不算，届时我会再问一次。

## 一、改动清单

| 改什么 | 为什么 | 代价 |
|---|---|---|
| 新增 Engine 契约、注册中心、会话运行时 | 给上层唯一入口，接口先定死才能并行 | 现有接口依赖同进程回调和即时返回值，要改成异步消息 |
| 七种引擎各写一个适配器 | 主会话与委派合并成一份实现 | Codex、Agy、Pi、Claude 现有两套实现要合并，回归量大 |
| 统一工具、Skill、MCP、系统提示词 | 每个引擎都必须具备，含 Skill 三种模式 | 各引擎做法不同，需逐个实测 |
| 主会话、委派、自动化改用 Engine | 去掉三套启动代码 | 要改 7 千行的 `manager.ts`，集中由一组接线 |
| Linux 虚拟机、Namespace、网关、节点 | 代理引擎在里面运行，断网保护由系统保证 | 工作量最大、风险最高，先验证最小链路 |
| 拓扑页接真实数据 | 出口只在这里配置 | 演示页要补改名、删除、节点管理和故障状态 |
| 隔离浏览器 | 防止账号走代理、网页却直连 | 虚拟机里要跑有界面的 Chrome |
| 删除旧内置代理 | 新架构取代它 | 44 个服务端文件引用，需逐个替换，客户端更新下载也要改 |

**不做**：账号页界面；跨机器同步账号或项目文件；旧内置代理的修复。

## 二、已定规则

**登录态**
- 保留现有存放位置和刷新机制，一个账号只存一份。虚拟机按账号映射整个登录目录，不单独映射文件，因为刷新时会整体替换文件。
- 一个账号的登录、刷新、查额度、查模型、运行，全部走它当前的出口。
- 去掉两处多余副本：Claude 子代理空间的凭据副本、agy 查额度时的临时令牌副本。

**出口**
- 按"引擎类型 + 账号"绑定，会话里不提供选择，也不保存出口。
- 未放进 Namespace 为直连；放进后有节点才能出网；没节点或节点故障一律阻断。
- 修改绑定时列出受影响的会话，确认后停止再切换，旧会话下次运行走新出口。

**会话**
- 打开会话只传：引擎类型、账号（可选）、项目目录、模型与思考强度、系统提示词、工具和 Skill 设置。继续会话只传会话 ID。
- 没传账号时由 Engine 按现有默认规则选，并返回实际账号。指定的账号不可用就报错，不换号。
- 由宿主在执行前按[管家协作方案](../architecture/fleet.md)复核角色、阶段、资源、写入边界和有效契约。引擎不能自行扩大授权；无法执行限制时停止该操作。
- 提问由打开会话的一方答复。委派和自动化通过系统提示词约束，并禁用提问类工具。

**机器**
- 账号属于它登录的机器，选定账号就确定了机器。远程会话使用对方机器的目录。

## 三、能力清单

以 Claude 现在当主代理的能力为基准。下表是起点，**开工第一步逐项盘点后定稿**，盘点出的新增项直接补进表里。

| 类别 | 必备 | 参考现有机制 |
|---|---|---|
| 会话 | 打开、继续、发送、中断、关闭、流式事件、断线续传、历史读取 | `MainEngine`、`EngineCore` |
| 排队 | 排队、取消、立即发送；引擎不支持时由运行时代做 | `Runner` 队列、`queueStore` |
| 工具 | 列举、按名或按类别禁用，禁用后模型看不到 | `lockedTools.ts`、`kit/catalog.ts` |
| Skill | 列举、设置模式，覆盖用户和项目目录里的 skill | `SkillMode`、`skillModes()` |
| MCP | 列举、接入、移除，含 Cosyee 自己的工具 | `kit/mcpBridge.ts`、`mcp_status` / `mcp_toggle` |
| 系统提示词 | 追加，继续会话时仍有效 | `server/src/systemPrompt` |
| 模型 | 列举、思考强度、会话中切换 | `EngineCaps.models()` |
| 账号 | 列举、状态、额度、会话换账号 | `server/src/accounts` |
| 用量 | 每轮消耗、上下文占用；没有数据返回"未知" | `context.ts`、`shared/src/ledger.ts` |

**Skill 三种模式**沿用现有的值，不另造：

| 模式 | 现有值 | 效果 |
|---|---|---|
| 打开 | `on` | 模型能看到，可自行使用 |
| 手动 | `user-invocable-only` | 模型看不到，只有用户点名才加载 |
| 关闭 | `off` | 模型看不到，点名也不加载 |

现有默认规则保留：内置 skill 默认打开，部分内置和新发现的外部 skill 默认手动。

**可选**：中途插话、回退、分叉、手动压缩、图片输入、提问卡片。引擎未声明时界面不显示入口，调用时返回"不支持"。

**以后加能力**：每项能力有 ID 和版本号。新能力先作为可选项加入，旧字段只增不改；不认识的能力直接忽略。

## 四、结构

```
主会话 / 委派 / 自动化 / 界面
            │  只认 Engine 契约
      注册中心 + 会话运行时（事件序号、续传、排队、答复）
            │  内部查拓扑绑定，决定放在哪里运行
   ┌────────┼─────────────┐
 同进程    本机虚拟机      远程机器
 适配器    引擎宿主程序    对方的注册中心
            │ WebSocket     │ WebSocket
         Namespace → 网关 → 节点
```

- 适配器总是跑在 CLI 所在的地方。直连时在 Cosyee 进程里；代理时由虚拟机里的引擎宿主程序加载同一份适配器。
- 虚拟机和远程机器使用同一套 WebSocket 消息，双方都能发起请求。Cosyee 自己的工具由虚拟机反向调用宿主机执行。
- 事件内容沿用现有统一格式，外面加会话 ID 和序号，所以前端消息渲染基本不动。

### 虚拟机

- Windows 用独立的 WSL2 发行版，不碰用户已有的 Ubuntu；macOS 用系统虚拟化框架。两者藏在同一个 `VmHost` 接口后面。
- 每个拓扑 Namespace 对应一个网络命名空间，只有一条通往网关的路，没有默认外网路由，IPv6 关闭。
- 每个账号进程只能看到自己的登录目录和所用项目目录。浏览器身份各有独立的网络命名空间和虚拟显示，挂在所属 Namespace 的网关下。
- Kiro 的共用服务、CodeBuddy 网关、dsh 查询都由宿主机发请求，改为走所属 Namespace 的专用入口。Kiro 使用已有的账号级代理设置。

## 五、执行方式

在独立分支和独立工作目录里做，不影响 main。分四步，前一步过关才进下一步。

### 第 0 步：盘点和定接口

1. 盘点 Claude 主代理的全部能力，以及其他六种引擎现在的做法。
2. 写好契约代码、模拟引擎、接口测试。模拟引擎必须全部通过。
3. 跑通虚拟机最小链路：Windows 上让一个 Claude 账号在 Namespace 里完成一轮真实对话；拔掉节点后确认断网；登录态刷新后宿主机仍可用。macOS 单独验证钥匙串里的 Claude 登录态如何映射。
4. 修订架构稿：出口按 Namespace 绑定、页面可新建 Namespace、不再分原生和代理两种注册类型。

**停止条件**：虚拟机最小链路不通，或登录态无法安全共用时，停下来和你商量，不进入并行开发。

### 第 1 步：并行开发

各组对着契约和模拟引擎开发。**每个文件只归一组；并行期间任何组都不改热点文件；契约只由我改，改后通知所有组。**

| 组 | 负责 | 独占范围 |
|---|---|---|
| A 运行时 | 注册中心、会话运行时、事件续传、WebSocket、远程机器 | `server/src/engine/runtime/`、`transport/` |
| B Claude | Claude 适配器，去掉凭据副本 | `engine/adapters/claude/` |
| C Codex、Agy | 合并主会话和委派两套实现，去掉 agy 令牌副本 | `engine/adapters/codex/`、`agy/` |
| D Pi、CodeBuddy、dsh、Kiro CLI | 四个适配器 | `engine/adapters/` 下对应目录 |
| E 工具与 Skill | 工具目录、Skill 三种模式、MCP、系统提示词 | `engine/resources/` |
| F 上层服务 | 主会话、委派、自动化对 Engine 的调用层 | `engine/consumers/` |
| G 会话界面 | 引擎选择、能力显示、模型、工具和 Skill 面板 | `web/src/engine/` |
| H 虚拟机 | 启动、映射、引擎宿主程序、打包 | `server/src/vm/`、`engine-host/` |
| I 网络 | Namespace、网关、节点、绑定存储、断网保护 | `server/src/egress/` |
| J 拓扑页 | 演示页改为真实数据 | `web/src/ui/evolve/topology/` |
| K 隔离浏览器 | 虚拟显示、Chrome、画面与接管 | `server/src/browser/vm/` |

每组交付：代码、单元测试、接口测试结果、接线说明（哪个旧入口换成哪个新入口、可删哪些旧代码）。

### 第 2 步：统一接线

由一个接线组独占热点文件，按"服务端会话 → 委派 → 自动化 → 账号后端 → 前端 → 拓扑 → 浏览器"的顺序替换，每换一处就跑全部测试。最后删除旧实现和旧代理。接线时发现接口对不上，退回原组修，不在接线处打补丁。

**剩余工作的依赖顺序**
1. d1A 三修 → held 队列（d2-held）→ JournalIdentity → Receipt。
2. held 与额度、Codex 压缩、ACP 关闭、主机会话启动 → 运行时压缩与 prompt 排空；Claude 原生预压缩依赖 Claude 关停；到点动作接手手动重试、改期、取消、换号与压缩的 HTTP/WS 入口；最后主会话一次集成。
3. W3（Windows CLI 解析）→ 七引擎宿主 cliResolver；W2（Windows 进程与 Job）→ Windows 宿主 `server/src/engine/runtime/process.ts`；POSIX 监护原生件 → 打包与 Node 控制协议 → Linux 宿主、guest 托管与 systemd 示例。改同一文件的工作串行。
4. 主会话等待、Bridge 全帧与错误、意图确认与重要决定、长历史分页、管家分流与契约复审、描述与资源目录、历史导入、旧状态迁移；用量元数据 → 原生用量 → 消费方；委派路由、自动化、翻译、邮件、一次性后端、跨机；账号切换与 Kiro 兼容；MCP 与会话生命周期。
5. 前端按 cursor → resume → pending → choose → resources；服务拓扑与出站代理；更新、邮件、语音、视频、下载；浏览器 runtime、binding、owner、routes、UI；最后在 `server/src/engine/host/assemble.ts` 一次切换，并同步 `docs/hello`。
6. 会在 `consumers/main.ts`、`runtime/session.ts`、`consumers/bridge.ts` 上冲突的接线必须串行。

### 第 3 步：独立验收

由没参与开发的代理按下一节实测。不合格退回原组。全部通过后合并到 main；推送和发版前再问你。

**验收矩阵**

七种引擎 × 四种位置（本地直连、本地代理、远程直连、远程代理；位置含 VM 与跨机）。每个组合都覆盖第三节「能力清单」的 9 类能力，验收记录按该节逐项对应。

| 引擎 | 本地直连 | 本地代理 | 远程直连 | 远程代理 |
|---|---|---|---|---|
| Claude | 未测 | 未测 | 未测 | 未测 |
| Codex | 未测 | 未测 | 未测 | 未测 |
| Agy | 未测 | 未测 | 未测 | 未测 |
| Pi | 未测 | 未测 | 未测 | 未测 |
| CodeBuddy | 未测 | 未测 | 未测 | 未测 |
| DSH | 未测 | 未测 | 未测 | 未测 |
| Kiro CLI | 未测 | 未测 | 未测 | 未测 |

- 状态分为：实测通过、隔离模拟通过、未测、阻塞（写明缺少的实机、账号或授权）。隔离模拟不能算实测通过。
- Kiro CLI 的测试不能代替 Kiro 账号和现有后端能力的单独兼容验收。
- 未知引擎通过注册扩展接入，也要有一个用例。

## 六、验收标准

**功能**
- 七种引擎通过同一套接口测试，必备能力一项不缺。注册一个上层从未见过的测试引擎，不改上层代码就能完成主会话、委派和自动化。
- 注册和适配目录之外，搜不到按引擎名写的业务分支。账号页除外。
- 四种运行位置（本地或远程 × 直连或代理）都能打开、对话、提问、中断、断线续传、继续旧会话。
- Skill 三种模式和工具禁用，以实际发给模型的请求内容为准。
- 升级前的旧会话能继续，账号、模型和历史不丢。同一会话切换出口后能接着聊。

**登录态**
- 同一账号在直连与代理间来回切换、期间触发刷新，登录不掉。全机查找每个账号只有一份登录态（登录过程中的临时文件、账号页的"从本机导入"除外）。

**网络**
- 以独立服务器实际收到的来源 IP 为准，覆盖 TCP、UDP、QUIC、DNS、子进程、脱离父进程的程序。
- 分别停掉网关、节点、虚拟机，直连流量为 0；恢复后无需重启即可继续。
- 一个 Namespace 换节点，不影响另一个。宿主机、局域网和 Tailscale 不受影响。

**安装与生命周期**
- 全新安装：干净环境安装后能启动并列出引擎，不依赖开发机文件或已有账号目录。
- 从旧版升级并迁移数据：账号、登录态、模型和历史迁移后不丢，旧会话可继续。
- 重启恢复：重启后账号绑定、登录态、会话历史与待恢复状态可用，已确认数据不丢。
- 进程崩溃：孤儿进程被系统或下次启动回收；残留锁和临时状态按规则回收或明确报告，损坏或归属不明的不静默删除，已确认数据不丢。
- 断网与重连：断网时代理流量被阻断并报错，不回落直连；恢复网络后无需重启即可继续。
- 打包缺少原生件时拒绝启动：明确报错并拒绝启动，不静默降级或让进程脱离托管运行。
- 卸载或停止后无残留进程：引擎、宿主、沙箱子进程与代理网关退出，端口、锁和临时挂载不残留。

**性能**（同机、同引擎、对比改造前）

| 项目 | 目标 |
|---|---|
| 直连首字延迟 | 增加不超过 50 毫秒 |
| 虚拟机事件额外延迟 | 95% 在 50 毫秒以内 |
| 补发 1 万条事件 | 1 秒以内 |
| 虚拟机内项目搜索耗时 | 记录前后数据，超过宿主机 3 倍时先报告 |

**性能测量口径**
- 每项都在同机、同引擎上对比改造前，固定预热次数与样本数；改造前后交错配对运行，正反两种顺序都跑。
- 每项报告 p50、p95、样本数、读写次数、资源归还和未测项。
- 计时端点：首增量从发出请求到收到首个非空顶层文本增量；VM 事件从 guest 产生到宿主收到；补发从请求续传到最后一条送达；VM 搜索由 VM 与宿主跑同一份数据、同一条命令。
- 完整 assistant 消息、假进程、进程内事件、模拟 CLI 的结果不能当作真实首字或生产性能。

## 七、需要你知道的风险

- **代理账号在 Linux 里执行命令**。项目在 Windows 上装的依赖（例如 `node_modules` 里的原生程序）在里面可能不能用，需要在虚拟机里单独装一份，不覆盖宿主机的。跨系统读写项目文件也会更慢。
- **新账号第一次登录仍是直连**。账号页这次不改，登录前还没有账号可绑定。已绑定的账号重新登录会走它的出口。
- **macOS 的 Claude 登录态在钥匙串里**，没有文件可映射。第 0 步验证不通过时，macOS 上的 Claude 先只支持直连，并明确提示。
- **工作量大**。并行期间 main 还会变，需要每天同步，接线阶段最容易出冲突。

---

## Execution handoff

### 工作环境
- 仓库 `<主仓库>`，基线 main `07cd05e8`。新建分支 `engine-v2`，独立工作目录 `<仓库根>`，在其中单独 `npm install`。禁止用 junction 共享 `node_modules`。用 npm，不用 pnpm。
- 不动 `tmp/`、别人的未提交改动、用户运行中的服务、内核和 Chrome。`network-foundation` 分支已停用，不合并、不删除。测试和打包在副本里做，使用独立的 `COSYEE` 数据目录和端口。
- **测试门禁隔离**：在物理独立副本中运行。子进程环境从白名单重建，`HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`TEMP`、`TMP`、`TMPDIR`、`COSYEE_HOME` 全部指向私有临时根，端口变量为 `0`，不继承 `CLAUDE_CONFIG_DIR`、`CODEX_HOME` 等覆盖项。保留项目自带 `setupFiles`（`server/vitest.config.ts`），不改写 `fs` 或 `child_process`。项目的 setup 只隔离 `COSYEE_HOME`，而 agy、codex、pi 三个旧引擎测试会经 `baseClaudeHome()` 读用户目录。
- 提交信息末尾加 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。只本地提交；推送、合并到 main、发版前先问用户。
- 主代理不写代码，只定契约、分派和验收：盘点派 research，开发派 implement，验收派 verify。implement 避开账号 `账号1`、`账号2`、`账号3`，可用 `账号4`、`账号5`、`账号6`、`账号7`。
- 检查命令：`npm run typecheck`、`npm run test -w server`、`npm run test -w web`。改完同步 `docs/hello/engine` 等知识库。

### 契约（第 0 步落地为 `shared/src/engine/contract.ts`，纯数据、可序列化）

```ts
export const ENGINE_CONTRACT_VERSION = 1;
export type EngineType = string;                       // 不透明，禁止解析或按值分支
export interface AccountRef { machine: string; type: EngineType; accountId: string }

export interface CapabilityDecl { id: string; version: number; disabledReason?: string }
export interface EngineDescriptor {
  type: EngineType; label: string; icon: string; machine: string;
  contractVersion: number; available: boolean; reason?: string;
  capabilities: CapabilityDecl[];                      // 未知 id 忽略
}

export interface ToolInfo {
  id: string; name: string; source: 'builtin' | 'mcp' | 'cosyee';
  category?: 'ask' | 'shell' | 'edit' | 'read' | 'web' | 'agent' | string;
  server?: string; locked?: boolean; enabled: boolean;
}
export interface SkillInfo { id: string; name: string; source: 'cosyee' | 'user' | 'project' | 'plugin'; mode: SkillMode }
export interface ResourcePolicy {                      // 引擎默认值，会话可覆盖
  tools?: { disable?: string[]; disableCategories?: string[] };
  skills?: Record<string, SkillMode>;                  // 复用 protocol.ts 的 SkillMode
  mcp?: { add?: McpServerSpec[]; remove?: string[] };
}

export interface OpenSession {
  account?: AccountRef; machine?: string; cwd: string;
  model?: string; effort?: string; systemPrompt?: string; resources?: ResourcePolicy;
}
export interface SessionInfo {
  sessionId: string; account: AccountRef; cwd: string; status: RunStatus;
  model: string; effort?: string; lastSeq: number; epoch: string;
  egress: { mode: 'direct' | 'proxy'; label?: string; state: 'ok' | 'applying' | 'blocked' | 'fault' }; // 只读
}

export interface EngineEvent {
  v: 1; sessionId: string; epoch: string; seq: number; ts: number; turnId?: string;
  kind: 'message' | 'status' | 'phase' | 'queue' | 'request' | 'request.closed'
      | 'usage' | 'settings' | 'background' | 'turn.end' | 'closed' | (string & {});
  data: unknown;                                       // message 沿用现有 CC 事件形状
}
export interface EngineError {
  code: 'AUTH_REQUIRED' | 'QUOTA_EXCEEDED' | 'MODEL_UNAVAILABLE' | 'ENGINE_UNAVAILABLE'
      | 'EGRESS_BLOCKED' | 'UNSUPPORTED' | 'ACCOUNT_NOT_FOUND' | 'SESSION_NOT_FOUND' | 'INTERNAL' | (string & {});
  message: string; retryable: boolean; retryAt?: number;
}
```

服务端接口（`server/src/engine/contract.ts`）：

```ts
interface EngineRegistry {
  register(f: EngineFactory): () => void;              // 重复类型报错
  list(machine?: string): Promise<EngineDescriptor[]>;
  get(type: EngineType, machine?: string): Promise<Engine>;   // 未知类型报错，不回落
  resume(sessionId: string): Promise<EngineSession>;
}
interface Engine {
  describe(): Promise<EngineDescriptor>;
  accounts(): Promise<AccountInfo[]>;                  // 无凭据、无目录
  quota(a: AccountRef): Promise<QuotaInfo | null>;
  models(a?: AccountRef): Promise<EngineModel[]>;
  tools(s: Scope): Promise<ToolInfo[]>;
  skills(s: Scope): Promise<SkillInfo[]>;
  mcp(s: Scope): Promise<McpInfo[]>;
  open(o: OpenSession): Promise<EngineSession>;
  invoke(cap: string, op: string, payload: unknown): Promise<unknown>;  // 扩展入口
  dispose(): Promise<void>;
}
interface EngineSession {
  info(): Promise<SessionInfo>;
  events(after?: { epoch: string; seq: number }): AsyncIterable<EngineEvent>;   // 游标失效先发快照
  send(m: { messageId: string; content: ContentBlock[]; mode?: 'queue' | 'now' }): Promise<void>; // messageId 幂等
  interrupt(): Promise<void>;
  configure(p: { model?: string; effort?: string; account?: AccountRef; resources?: ResourcePolicy; systemPrompt?: string }): Promise<{ effective: 'now' | 'next-turn' }>;
  reply(requestId: string, r: PromptReply): Promise<{ ok: boolean; reason?: string }>;
  invoke(cap: string, op: string, payload: unknown): Promise<unknown>;          // steer / rewind / fork / compact …
  close(): Promise<void>;
}
```

内部接口（不向上层导出）：
- `Placement.resolve(type, accountId): { mode: 'host' } | { mode: 'vm'; namespaceId }`；绑定无节点或故障时抛 `EGRESS_BLOCKED`。另提供 `placement.spawn(account, spec)` 和 `placement.fetch(account, req)`，账号后端的登录、额度、模型查询都改用它们。
- `VmHost { ensure(); exec(); mount(); portForward(); status(); stop() }`，实现为 WSL2 和 macOS 虚拟化框架。
- 传输帧：`hello`（契约版本、描述列表）、`call` / `result`（双向，带 id）、`subscribe`（带游标）、`event`、`ping`。断线重连后按游标补发。
- `HostServices { callCosyeeTool(); … }`：虚拟机内会话反向调用宿主机上的 Cosyee 工具。
- 拓扑存储新文件 `~/.cosyee/network-topology.json`：`{ version, namespaces:[{id,name,nodeId|null}], nodes:[…], bindings:[{kind:'account',type,accountId,namespaceId}|{kind:'browser',profileId,namespaceId}] }`；写入带版本号，过期版本拒绝；节点密钥不返回前端。旧代理的节点和订阅只读导入，不删原文件。

### 阅读与改动位置（基线 07cd05e8，行号可能小幅漂移，以函数名为准）

| 位置 | 内容 |
|---|---|
| `server/src/engine/types.ts`:20-150 | `EngineId`、`EngineCaps`、`EngineHooks = RunnerHooks`、`MainEngine`；接线后由新契约取代 |
| `server/src/claude/runner.ts`:108-235 | `RunnerHooks`、`RunnerTimings`、`RunnerInit`，Claude 适配器的来源 |
| `server/src/engine/kit/core.ts`:24-74 | `Delivery`、`EngineDriver`、`EngineCore`；运行时的排队、卡片可复用 |
| `server/src/engine/kit/catalog.ts`:126-264、`shared/src/lockedTools.ts`:37-249 | 工具目录、锁定与按引擎过滤；E 组来源 |
| `server/src/engine/kit/mcpBridge.ts`:15-116、`kit/tools.ts`:55、`kit/shaper.ts`:59、`kit/transcript.ts`:8 | Cosyee 工具注入、卡片工具、事件整形、历史 |
| `server/src/engine/{agy,codex,pi}/` 与 `server/src/delegate/{agy,codex,pi}*.ts` | 同一引擎的两套实现，合并到适配器 |
| `server/src/delegate/{codebuddy,dsh,kirocli}*.ts`、`acp.ts`、`acpPool.ts` | D 组来源 |
| `server/src/delegate/backend.ts`:40-180 | `BackendRunOptions`、`BackendResult`、`DelegateBackend` |
| `shared/src/protocol.ts`:2243-2298 | `SkillMode`、`SKILL_MODES`；另有引擎联合类型（77、2332 附近）和 `DelegateBackendId`（375-383 附近） |
| `server/src/claude/manager.ts` | 热点，仅接线组改：`toolNamesOf` 626、`deliverSessionMessage` 2113、`validateEngineChoice` 2213、`startPeerTurn` 2265、`checkRewind` 2827、`sessionAccount` 3852、`engineList` 3872、`createEngine` 3937（最后的 else 落到 pi，必须改成报错）、`skillModes` 4342、`setDraftAccount` 4807 |
| `server/src/{http,server,workspaces}.ts`、`server/src/delegate/{jobs,routes,agents}.ts`、`server/src/scheduler/{spec,executors/agent}.ts`、`shared/src/{protocol,ledger}.ts`、`web/src/app/{MainApp,useEngineData,useDraftModelMemory,useSessionAccount}.tsx?` | 热点，仅接线组改 |
| `web/src/ui/composer/DraftEnginePicker.tsx`、`ui/header/HandoffDialog.tsx`、`ui/sidebar/SessionCard.tsx`、`ui/icons/BrandIcon.tsx` | 前端写死引擎的代表，接线组替换为 G 组组件 |
| `server/src/workspaces.ts`:993-1013 | 不认识的思考强度会丢整条配置，必须改为保留未知字段 |
| `server/src/accounts/subagent-space.ts`:472-563、`server/src/usage.ts`:279-304 | 要去掉的两处登录态副本 |
| `server/src/claude/bin.ts`:33-63、`server/src/accounts/*-env.ts`、`server/src/codebuddy/credentials.ts`:1-215 | 各引擎登录目录与刷新锁，映射依据 |
| `server/src/kiro/`（`proxy.ts`、`service-admin.ts`、`accessToken.ts`） | 给账号写 kiro.rs 的 `proxyUrl` |
| `server/src/proxy/`、`client/src-tauri/src/via_server.rs` | 旧代理与客户端更新转发，接线末尾删除或替换 |
| `web/src/ui/evolve/network-topology.html`、`NetworkTopology.tsx` | 拓扑演示，J 组来源 |
| `docs/engine-architecture-plan.md`（第七节浏览器决策有效）、`docs/network-proxy-decisions.md`（验收标准有效） | 修订与验收依据 |

已有调研可用 `delegate_result` 重读：服务端写死点 `res_7d4bcfd16b9a43e2b4ef554270c16006`，前端 `res_3c7a73686ce24688afb5cea3dc8bf674`，委派、自动化与旧代理 `res_9d69ec765e9e495a853c600438a1993c`。能力盘点两项已停止、没有结果，第 0 步重派。

### 步骤依赖
1. 第 0 步：盘点 → 定稿能力表和契约 → 模拟引擎与接口测试（`server/src/engine/conformance/suite.ts`，导出 `runEngineConformance(name, makeEngine)`）。虚拟机最小链路与之并行。两者都通过才继续。
2. 第 1 步：A–K 并行。B、C、D 依赖 E 的接口而非实现；K 依赖 H、I 的接口。先用模拟实现。
3. 第 2 步：接线组单独进行，每步跑 typecheck 和全部测试。
4. 第 3 步：verify 独立验收 → 合并前同步 main → 询问用户。

### 已否决
- 分期上线：用户要求全部完成后统一接线。
- 原生和代理注册成两种引擎类型：出口改由拓扑页按类型加账号配置。
- 会话里选择直连或代理：用户否决。
- 原生与代理分开登录：会多处存放登录态、互相踢下线。
- 前台、后台两种运行方式：都是同一种流式会话。
- 权限确认：按宿主有效授权执行，不因进入调试模式而扩权。
- 不支持禁用工具的引擎只靠提示词：工具和 Skill 管理是必备能力。
- 在旧 `MainEngine` 外包一层：它依赖函数回调和同步返回值，不能跨网络。
- 继续修旧内置代理：已放弃。

### 未确定与风险
- 会话历史按项目路径存放（Claude 用路径编码成目录名）。虚拟机内路径不同，切换出口后可能找不到历史；适配器需把两种路径指向同一历史目录，列入第 0 步最小链路验证。
- Windows 共享目录上的文件锁、原子替换和文件监听是否可靠，未实测。账号目录内的 junction 在虚拟机里不可用，需按账号逐项映射。
- 同一账号同一时间只允许一种出口，切换必须先停全部进程，包括额度和模型查询。
- kiro.rs 账号级代理故障时是否会回落直连，未实测；会回落则不能按此方式接入，需改为阻断宿主机侧请求。
- Codex 登录回调固定使用 1455 端口，在虚拟机里重新登录需要端口转发。
- WSL2 各发行版共用一个内核，网络规则须限定在自己的命名空间和规则表，不得影响用户已有发行版；不修改全局 `.wslconfig`，确需修改先问用户。
- 宿主机已开 TUN 时的叠加行为未验证。
