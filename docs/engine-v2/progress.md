# 进度（主代理维护）

## 2026-12-17

- 工作树 `F:/Cosyee-engine`、分支 `engine-v2` 已建，`npm ci` 完成，`@cosyee/*` 链接指向工作树自身。
- 本机条件：Windows 11、WSL 2.7.10、内核 6.18.33.2、无 `.wslconfig`、内存 128 GB、F 盘剩 258 GB、C 盘剩 32 GB（虚拟磁盘放 F 盘）。
- 其他机器：`dane-mac`（macOS）、`office-win`（Windows）。
- 推送、合并 main、发版前要问用户。

### 第 0 步

| 项 | 状态 | 结果 |
|---|---|---|
| ① 盘点（R1–R6、V0 基线、R4 登录态） | 完成 | `research/00`–`08`、`05` |
| ② 契约 | 完成 | `shared/src/engine/contract.ts`、`topology.ts`、`api.ts`，`server/src/engine/contract.ts`（`98750f81`、`7ae4f74d`） |
| ② 能力表 | 完成（必备 9 项七种引擎均为支持，可选项按证据标支持/不支持/待实测） | `capabilities.md` |
| ② 状态折叠、模拟引擎、接口测试 | 完成：95 例通过，独立验收通过（6 种变异全部捕获、全量测试无新增失败），提交 30828b4c | `shared/src/engine/state.ts`、`server/src/engine/testing/mock-engine.ts`、`server/src/engine/conformance/` |
| ③ S1 网络隔离 | 通过 | `research/09-vm-spike-s1.md` |
| ③ S2 真实 Claude 账号（Windows） | 通过 | `research/10-vm-spike-s2.md` |
| ③ kiro.rs 出口查证 | 完成，定为每 Namespace 一个实例 | `research/11-kiro-rs.md` |
| ③ macOS | 未通过（无已登录账号，钥匙串三种做法未实测）→ 按方案 macOS 的 Claude 先只支持直连 | `research/12-macos.md` |
| ③ S3 项目目录提速 | 完成：宿主受限代跑 rg/status/diff，搜索 1.45 倍、枚举 1.65 倍 | `research/13-vm-spike-s3.md` |
| ④ 修订架构稿 | 完成初版 | `docs/engine-architecture-plan.md` |

- 验证脚本与证据在 `spike/engine-vm/`（被 `.gitignore` 忽略，不入库，结论都已写进 `research/`；第 3 步验收按真实实现重新测）。
- 委派注意：账号额度用尽时委派工具会自动换到禁用账号续接（已上报）。遇到额度中断不要用续接，停掉后用允许的账号重派。

### 进入第 1 步前还差
1. （完成）能力表。待实测项由 B、C、D 组在第 1 步实测后再声明。
2. 模拟引擎通过接口测试与独立验收（完成）。
3. 向用户报告项目目录访问慢约 20 倍及 S3 推荐、macOS 的 Claude 先只支持直连（已报告，等用户意见）。
4. 进入第 1 步 A–K 并行开发（任务书 `groups.md`，契约 2026-12-17 冻结为版本 1，之后只增不改）。

### 第 1 步

- 用户 2026-12-17 同意 S3 推荐、放开 Codex 账号 7bb7f23daa 与 dcc40f87c8，要求不再消耗 Claude 额度（implement 用 Codex，verify 用 DeepSeek）。
- Codex 六个账号与 Antigravity 先后用尽；用户 2026-12-17 把 implement 改为 DeepSeek（f887544b11、6073e6db81），十组与修复并行。各组中断时的进度与剩余工作存于系统临时目录 engine-handoff/round3。

| 组 | 状态 | 验收 |
|---|---|---|
| A1 运行时 | 通过，已提交 e73bd14b、fe6d86d4、5c3d4a6e（用量按 turnId 归原回合，分叉与回退同步用量） | 160 例连续 5 轮；7/7 变异；补发 1 万条 81–100 ms |
| A2 链路 | 通过，已提交 | 33/33 连续 5 轮通过；P95 0.068–0.113 ms，补发 1 万条 70–110 ms；6/6 变异捕获；本组类型诊断 0 |
| B Claude | 通过，已提交 fb645930；手动压缩进程可能发现已关闭 Skill，记为待入契约 | 82 过 1 跳过（接口套件 40 过 1 跳过）；复验 6/8 变异，缺口已补测试 |
| C Codex 与 Agy | 通过，已提交 4406272c、6e53d05b（Codex 外部 MCP 按 other 类别整服禁用）；Agy 改用自定义 Agent 工具白名单待用户放开账号实机验证，ask/plan/mcp 能力声明随之统一 | 26 例连续 5 轮；复验变异捕获 |
| D 四个 ACP 类 | 通过，已提交 598f490b、e87a57f6（低项：CodeBuddy 固定 deny 补 SkillManage/REPL/子代理/队友/A2A 共 46 项，套件临时目录兜底清理） | 214 过 1 跳过连续 3 轮；接口套件 Pi/CodeBuddy/dsh 41/41、Kiro 40/41+1 跳过；复验 15/15 变异 |
| E 工具与 Skill | 通过，已提交 975d4b7f | 复验 A–G 全过：51 项连续 5 轮；8/8 变异捕获；类型诊断 0；3 处缺陷已修，与旧默认值、插件同名先到先得对齐 |
| F 上层服务 | 通过，已提交 0e4767c0、eb29a95f（换号失败保留最后账号原始错误码） | 委派 75 例；第三轮复验 8/8 变异 |
| G 会话界面 | 通过，已提交 199b8b4f | 35 例；复验 8/8 变异捕获；tsc 0 |
| H 虚拟机 | 通过，已提交 fc373322、88070024（低项：setfsuid 核对、槽位按 netns inode）；host.ts 不加令牌为已接受风险 | src/vm 56 过 9 跳过；WSL 集成 7 过 1 跳过；复验 12/13 变异；事件 P95 1 ms |
| I 出口 | 通过，已提交 2d68a982（.recovery 目录锁协议）及低项（崩溃窗口遗留的死守卫、死 D、锁 tmp 在正常获取时安全清理）；低项未另派复验，留第 3 步覆盖 | 95 过 1 跳过连续 3 轮；8 进程×100 轮三模式 0 双持 0 残留；强杀 20+10 轮恢复；复验 12/12 变异 |
| J 拓扑页 | 数据层通过，已提交 34563512、2553ee55；视图按用户要求改为原样沿用原型外观，5 个待定项等用户确认 | 23 例连续 5 轮 |
| K 隔离浏览器 | 通过，已提交 ae117e37；宿主 onFailure 回调抛错未隔离，接线时由调用方保证不抛或包裹 | 116 过 1 跳过连续 3 轮；真实 WSL 通过；第三轮复验 10/10 变异 |

已入契约：EngineUsage.turnId?（0072cd73）。

待入契约（第 2 步接线前由主代理统一处理）：
- 套件：原版接口套件已与锁定定案对齐并按 disabledReason 跳过（验收中）；需补契约注释：REQUIRED_CAPS 允许以 disabledReason 声明当前不支持；夹具给 ResolvedResources 加了 unattended:true，需确认是否入契约。
- I/F：KiroEndpoints 入契约；TopologyAccount 补 groupLabel/icon/locked/kiroId；浏览器专属网络 attachBrowser；engine.topology 推送帧；WebSocket 会话帧可选 epoch/seq、subscribe 可选 after。
- H：同 Namespace 多沙箱同号 loopback 端口冲突；engine-host 未进构建；内部驱动协议是否入契约。
- K：SandboxHost 缺浏览器专用入口；浏览器宿主接线选项与 release(actor) 生命周期。
- A1：SandboxHandle.link 缺统一驱动、流式 HTTP、进程转发协议（局部 SandboxClient）；EngineRegistry 缺远程连接与暴露（局部 connectRemote/exposeRegistry）；unqueue 返回 boolean 与能力表“撤回返回原文”不符（暂由上层从队列镜像取原文）。
- A2：Link 的创建、重拨、接收承载暂由 transport 局部导出（LinkOptions、AcceptingLink.accept）；H 组须提供可重拨的桥工厂（每次拨号给一条新承载），不是一次性 connect(stream)。
- E：ResourceResolver.mcp()；区分用户点名与模型调用的 Skill 正文读取（局部 skillContent()）；ResolvedResources.skills 不含关闭项。
- G：会话视图完整资源覆盖策略；WebSocket 游标字段。
- K：NamespaceNetwork 只能拿整个 Namespace 的网络；SandboxHost.open 只支持引擎账号。
- C：Codex 登录需宿主 127.0.0.1:1455 转发到沙箱同号端口，与 AccountSite.loopback 注释方向相反。
- kiro.rs 按账号取地址的接口，等 D、I 提议。
- C：E 组 EffectiveToolPolicy.unattended 未进入 DriverStart.resources.tools 类型。
- J：ServerMsg 缺拓扑推送帧；虚拟机操作独立于预览令牌、无停止影响预览；kind:'none' 与 state 组合约束；changes 批处理入口。
- B：EngineAdapter 缺统一登录入口（局部 login）；压缩前后提醒走局部 hostCall 操作 compactContext，契约无通用宿主操作。
- B/E：ResolvedResources 增加可选的关闭 Skill 名单（解析器填入 off 项），Claude 驱动在所有启动路径（含手动压缩进程）把它们以 off 写入 skillOverrides。
- 套件：conformance/suite.ts 的夹具在 afterEach 清理，Vitest 动态 skip 时不执行 afterEach 会留临时目录；D 组已在 acp/conformance.test.ts 用 afterAll 兜底，接线时在 suite.ts 统一修。
