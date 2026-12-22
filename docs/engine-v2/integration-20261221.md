# 首次整合记录（2026-12-21）

基线 `55003f06`，合入 main `98800a77` 与 `engine-v2` 上未提交的开发内容，再接入应用。未提交内容的原样备份在引用 `refs/cosyee/worktree-backup-20261221`。

## 合入内容

- main 到 `98800a77` 的全部提交，以及账号 SQLite 快照、Kiro、Agy、Pi 等已提交前的开发内容。
- 新引擎宿主接入服务，由 `COSYEE_ENGINE_V2` 控制：不设为旧行为；`direct` 为直连；`wsl2:<codex 版本>:<pi 版本>` 为虚拟机。非法值、与 `enginePlacement` 同时配置、拓扑文件损坏都拒绝启动并释放锁。
- 能力目录、技能发现、决策服务和能力中心界面。
- 第三阶段的协作、委派、提示词宿主部分，默认关闭。

## 行为变化

- 外部技能只从用户和项目的 `.agents/skills` 加载。放在 Claude 配置目录、项目 `.claude/skills`、已装插件里的技能不再自动加载；内置技能不受影响。
- 委派指引恢复“用户图片由主代理亲自解读”。
- 新引擎在 Windows 上经 `claude.cmd` 启动时，把系统提示词的换行压成空格，与旧执行器一致。否则 `cmd.exe` 会在换行处截断，后面的参数（含工具停用名单）丢失。

## 受限文件

- 六个文件按候选版原字节单独提交，来源、SHA-256 和影响面写在提交“并入六个受限文件的候选版”的说明里。`adapters/claude/accounts.ts` 有两个版本，宿主按候选版的接口传参，故取候选版。
- `adapters/acp/{driver,fake,resources,rpc,session}.ts`、`adapters/codex/driver.ts`、`adapters/codex/common/session.ts` 及相关压缩、停机用例和两份接线文档仍冻结，保持在工作区未提交，等待开放。候选的 `adapters/codex/common/conformance.ts` 会去掉 Agy 并打坏现有用例，没有收。

随 main 进入、影响旧委派路径的两个文件：

| 文件 | 影响面 |
|---|---|
| `delegate/codexAppServer.ts` | Codex 主会话与委派。进程绑定账号代次，账号失效即拒绝；最低版本提到 0.145.0；原生子代理按版本裁剪参数，`disable_native_tools` 只给 0.163.0 及以上；固定参数排在额外参数之后 |
| `delegate/acpPool.ts` | Agy、CodeBuddy、Kiro、dsh 等 ACP 委派。进程绑定账号代次，失效进程不再接单，空闲后关闭；模型缓存按账号代次隔离；区分进程退出与管道关闭 |

`codexAppServer.ts` 在版本未知时按全量参数启动，若实际是 0.145.0–0.162.x，可能因不认识字段而启动失败。

## 回归结果

类型检查 server、web、shared 均 0 错，Web 构建通过。服务端 598 个文件 10909 例，通过 10793，失败 66，跳过 50；网页 260 个文件 2747 例全部通过。

失败的 66 例里有 3 例是满载时的超时或耗时断言（`phase3-perf.test.ts` 1 例、`account-service.test.ts` 2 例），单独重跑全部通过。其余 63 例按**未通过或未测**处理：

| 原因 | 数量 | 文件 |
|---|---|---|
| 测试守卫禁止外部程序和非回环连接 | 44 | `delegate`、`exec`、`gh`、`scheduler/*`、`vm/*`、`pack/*`、`browser/skill`、`hello/skill`、`http`、`android`、`tailnet/api`、`proxy/monitor/windows`、`terminal` |
| 只适用 POSIX | 4 | `mcpSync` 2、`mail/routing` 权限位 2 |
| 禁止启动浏览器 | 10 | `uiDesign/ui` |
| 测试目录名含 `cosyee`，触发禁词断言 | 4 | `agents`、`delegateProbe`、`video/skill`、`rebuild/orchestrator` |
| 冻结夹具 | 1 | `engine/agy/agy` |

测试用的是隔离移动版守卫，只认可用于合并回归。“只在该守卫下通过”的用例没有单列，它也不能代替正式新版 Pi 双扩展守卫的验收。

独立服务端包（`server/scripts/bundle.mjs`）打包成功。产物在全新的用户目录里、只监听 127.0.0.1、找不到官方 CLI 的条件下启动：不设开关和 `direct` 都能启动、返回首页并正常退出；非法值退出码为 1，提示“引擎放置配置无效”。打包时没有 `chrome-extension/dist`，包里不含 Chrome 扩展。

## 回退

落地前的 HEAD 是 `55003f06`，未提交内容见上面的备份引用。

## 未验证

- Codex、Pi 主会话与委派的四种组合，经正常启动入口、虚拟机放置和官方 CLI 的验收。
- `engine-host/supervisor` 的 Go 源码没有编译，也没有接入。
- 整合过程的中间提交没有单独编译，只检查了这组提交的末端。
- 性能没有重新测量。

# 第二批：存储、用量、可观测性、安全管道与队列

以上各节描述首次落地的 `c2c1b5d7`。本批在它之上追加以下模块，**都没有接进应用**：不改变现有界面、用量口径和数据，也不清理任何热数据。例外是安全管道，它已用于新引擎的 ACP stdio 转接。

| 内容 | 状态 |
|---|---|
| 存储 v1（`server/src/storage/v1`） | 批量写入、按原号查询、按月分库、显式刷盘屏障。恢复登记实验没有合入 |
| 用量服务（`server/src/usageService`、`web/src/usageService`） | 采用 R15 版和 R16 的冷批适配；R16 的队列、写线程两版没有合入 |
| 可观测性（`server/src/observability` 等） | 覆盖早期版本，工作线程已加入打包入口 |
| ACP 安全管道 | stdio 转接与 Windows Job 已接。`resources.ts` 三处接线仍冻结，ToolBridge **尚未受保护** |
| 队列（`server/src/phase3`） | 同键请求共享在途提交；结果持久化，重启后仍可识别 |

## 使用新引擎前须编译安全管道组件

Windows 上，新引擎的 ACP 转接需要 `secure-pipe.node`，它是编译产物，不入库，编译方法见 `docs/hello/engine/private-pipe.md`。缺少时 ACP 引擎启动失败，不会退回默认权限的管道。打包脚本缺组件只给警告，因为不设 `COSYEE_ENGINE_V2` 时用不到它。

## 第二批回归

三端类型检查 0 错。全量：服务端 601 个文件 10925 例，通过 10669，失败 199，跳过 57；网页 2747 例全部通过。199 例失败中：

- 63 例为上文列出的未通过或未测项。
- 134 例因测试副本没有编译 `secure-pipe.node`（`acp/conformance.test.ts` 132、`acp/privateListener.test.ts` 2）。放入组件后重跑这两个文件，166 例中通过 165，跳过 1。
- 2 例是满载时序（`phase3-perf.test.ts`、`http.test.ts` 的 WebSocket 用例），单独重跑通过。

以上是全量加定向重跑的结果，装有组件的完整全量还没有跑过。

仍未测：移走组件后的拒绝路径（测试守卫拦截）、队列写线程被真实强杀、正式性能计时。刷盘屏障只证明执行了刷盘调用，不证明掉电安全。用量检查脚本与新版存储联测有 13 组受阻，原因是 Node 权限模型禁用 `fsyncSync`。
