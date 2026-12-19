# 第 2 步 · 七种引擎与陌生引擎的覆盖清单

**新层尚未切换生产。** “旧”表示生产代码有旧路由，“会话”表示真实适配器与协议替身跑通 `chat`，“消费者”表示经新业务入口和测试驱动跑通。“待”表示尚缺该引擎经该消费者的端到端证据。真机验收仍待补齐。

| 引擎 | 主会话 | 委派 | 自动化 | 翻译 | 工具 | 技能 | 历史 | 账号 |
|---|---|---|---|---|---|---|---|---|
| claude | 旧、会话 | 旧、待 | 旧、待 | 旧、待 | 协议 | 三态协议 | 原生 JSONL | 隔离、声明登录 |
| codex | 旧、会话 | 旧、待 | 旧、待 | 旧、待 | 协议 | 三态协议 | 宿主转录 | 隔离、声明登录 |
| agy | 旧、会话 | 旧、待 | 旧、待 | 旧、待 | 协议，外部 MCP 按整服 | 三态协议 | 宿主转录 | 隔离、声明登录 |
| pi | 旧、会话 | 旧、待 | 旧、待 | 旧、待 | 协议 | 三态协议 | 宿主转录 | 隔离、需注入登录 |
| codebuddy | 会话 | 旧、待 | 旧、待 | 旧、待 | 协议 | 三态协议 | 宿主转录 | 隔离、需注入登录 |
| dsh | 会话 | 旧、待 | 旧、待 | 旧、待 | 协议，插件粒度 | 三态协议 | 宿主转录 | 隔离、需注入登录 |
| kirocli | 会话 | 旧、待 | 旧、待 | 旧、待 | 协议 | 声明但停用 | 宿主转录 | 隔离、需注入登录 |
| unseen | 消费者 | 消费者换号 | 消费者 | 消费者 oneShot | 仅声明 | 仅声明 | 宿主转录 | 假账号隔离、换号 |

## 当前门禁（2026-12-19 UTC，自测通过）

父版 `80cfcb519e7dd2122725de29c56e4b4cce8e35ac`。本包仅改测试与夹具。七驱动与陌生引擎使用假 CLI 和协议替身，未验证真实账号、模型、网络、引擎进程、VM 或四种运行位置的端到端链路。本轮未改生产代码，未作性能判定或独立验收。

- `mx01-engine`（15:25:42.217–15:27:47.818）引擎全量 107 文件、193 套件、2,405 项，2,398 过、既有 7 跳、0 败。`check-engine-run` 核对父版 106 文件加新增 `cross-engine-smoke.test.ts`，文件清单和 7 项跳过身份逐一匹配。`mx01-tsc` 退出 0。
- `default mx02d`（15:33:37.609–15:33:56.356）六文件共 214 项，212 过、既有 2 跳。首次运行时门禁夹具误判这两项跳过，复跑核对为原有两项。
- `gated mx02g`（15:33:59.576–15:34:04.211）开启 `COSYEE_ENGINE_CONFORMANCE=1`，Codex、Agy 契约各 41/41 通过，另 47 项被筛选条件排除。
- `mut mx02m` 在写入变异前拦下重复语句。门禁副本 `G/base` 的 `runtime/placement.ts:163、187、314` 语句相同，改用第 163–164 行唯一组合定位，只改第 163 行。行号不适用于工作树在制的 held-C。

### `mut mx03m` 五项变异均命中

15:43:35.150–15:43:55.325，耗时 20.17 秒，Node v24.22.3，退出 0。工具、清单和五个候选文件的 SHA256 均匹配，共同回归文件 SHA256 前 12 位为 `44C382E93862`。变异前后基线均 5/5 通过、零跳过。每次均确认变异模块已加载，5 项中仅 1 项在下表对应业务断言失败，退出 1。回执 `logs/matrix-mx03m/summary.jsonl:35` 记录 `{"ok":true,"caught":5}`。

| 变异 | 副本 `runtime/` 源行 | `cross-engine-smoke.test.ts` 断言行与命中内容 | 回执行 |
|---|---|---|---|
| `accounts` | `index.ts:296` | 168，停止账号影响范围越界 | 7–11 |
| `unregister` | `index.ts:180` | 181，注销误清其他引擎会话 | 12–16 |
| `lookup` | `index.ts:234` | 166，查询返回错误会话 | 17–21 |
| `account-type` | `index.ts:211` | 150，账号类型错误 | 22–26 |
| `site` | `placement.ts:163` | 153，站点目录串用 | 27–31 |

脚本仅在 `G/base` 逐项改写磁盘源码，内存保留原件并独占创建 `.bak`，每项在 `finally` 中回写并复核。逐项恢复回执、最终文件与备份的 SHA256 均与原件一致。

- `runtime/index.ts` `6682D7FC962EAD64F90360E63341587C240C9BAE780160A2E2B8ECA2DBA0174A`
- `runtime/placement.ts` `614AE3958D8283BB608E2DD2A5DFE97061615C78CE9497AC71582CC8000A4607`

## 证据和缺口（旧轮）

- [共同回归](../../../server/src/engine/conformance/cross-engine-smoke.test.ts) 默认运行。一个本地 RuntimeRegistry 同时注册七个工厂的产物和陌生适配器，按命令与首参数分流。七个同名账号各用独立目录。核对目录、能力、跨类型拒绝、未知类型拒绝、八路并发请求与历史，注销 Codex 后其余七路续聊，释放后检查句柄、账号占用、工作目录与假进程。
- [统一契约](../../../server/src/engine/conformance/suite.ts) 每种 41 项，七种合计 285 通过、2 项原有跳过。Claude 已声明子代理，跳过未声明时的拒绝测试。Kiro 无法按会话确认关闭原生技能发现，跳过三态测试。九项必备能力均有声明。[账号检查](../../../server/src/engine/adapters/capabilities.test.ts) 核对登录声明与实现，Codex/Agy 实际登录还需 Placement。见 [账号接线](step2-accounts.md)、[Claude](B.md)、[Agy](C.md)、[Pi 与 ACP](D.md)。
- [陌生引擎](../../../server/src/engine/consumers/unseen.test.ts) 已跑通浏览器桥主会话、委派换号、自动化及临时流式翻译。七种仍需逐项接入 [主会话](step2-d1c.md)、[委派](step2-delegate-backend.md)、[自动化](step2-automation.md)、[翻译](step2-oneshot.md)。旧路由见 `server/src/engine/sessionEngines.ts:19–23` 与 `server/src/server.ts:775,878–899,924–927,1626–1629`。
- 按 [待实测清单](../capabilities.md#5-待实测清单) 抓真实模型请求，核对白名单、按名及类别禁用、无人答复时隐藏提问和计划、技能开关与仅点名加载。另验旧历史迁移、换出口续聊、账号单写与刷新。Agy 既有真机探测遇 429，模型侧仍待验。

复核时先在独立测试进程中将系统临时目录和 `COSYEE_HOME` 指向本次新建的 `cosyee-` 临时目录，设 `COSYEE_PORT=0`。从仓库根运行，第二条测试命令只选 Codex 和 Agy 的内存 RPC 契约。

```powershell
npm run test -w server -- --no-file-parallelism src/engine/conformance/cross-engine-smoke.test.ts src/engine/consumers/unseen.test.ts src/engine/adapters/capabilities.test.ts src/engine/adapters/claude/conformance.test.ts src/engine/adapters/acp/conformance.test.ts src/engine/runtime/performance.test.ts
$env:COSYEE_ENGINE_CONFORMANCE = '1'
npm run test -w server -- --no-file-parallelism -t '^(codex|agy) ' src/engine/adapters/codex/driver.test.ts src/engine/adapters/agy/driver.test.ts
```

## 7+1 变异验证（旧轮）

下表行号对应前轮共同测试（SHA256 前 12 位 `4B37A2400B61`）及当时的运行时源码。

**测试夹具变异（首轮 8/8）**。错引擎、串答、跨类型账号、共用目录、漏注册、额外注销、未知类型回落、串历史，逐项触发对应断言。这里只验证测试能识别错误输入和结果。

**产品源码变异（旧轮 5/5）**。按绝对路径、原文件 SHA256 和唯一匹配行锁定 Vite 内存替换，每次只注入一处。原用例放过了按 ID 回查和账号影响范围两处错误，补上断言后逐项得到下列 `AssertionError`。移除插件后单跑共同回归通过，两份源码的磁盘 SHA256 前后一致。

| 生产位置 | 单项变异 | `cross-engine-smoke.test.ts` 失败行与实测差异 | 变异 SHA256 前 12 位 |
| --- | --- | --- | --- |
| `runtime/index.ts:278` | `byAccounts` 只比账号 ID | 167，Claude 应只影响 1 个会话，实得 7 个 | `BDAD0CB6FA6B` |
| `runtime/index.ts:180` | 注销时去掉引擎筛选 | 180，注销 Codex 后 Claude 的活跃会话变为空 | `621963803910` |
| `runtime/index.ts:232` | 忽略会话 ID，取首个句柄 | 165，按 Codex 的 ID 查到 Claude，ID 也不同 | `CFD3F6987F61` |
| `runtime/index.ts:211` | 新会话账号类型固定为 Claude | 149，打开 Codex 得到 Claude 账号 | `578812CCF998` |
| `runtime/placement.ts:164` | 只按账号 ID 复用站点 | 152，Claude 取到其他引擎的账号目录 | `ADA98A4013EB` |

### Codex 停止契约复核

`c8ab46c5` 的真实池在 `rpc.ts:144` 核对退出通知。内存进程原先只释放屏障，调用方可能先看到 `stop()` 返回。现在合成进程等待自己暴露的同一个 `exited`，保留真实池的错误处理和未确认退出检查。

- 开启 `COSYEE_ENGINE_CONFORMANCE=1`，仅在 Codex 的 `driver.test.ts` 筛选 `^codex `。原夹具 1 过、40 项退出未确认，修复后 41/41。
- 仅在共同回归文件筛选 `^Codex 停止契约 `。启动即停、池内交互正常关闭、停止提前返回、底层拒绝共 4 项通过。后两项同时检查退出前仍保留错误和进程归属、真实退出后可释放。
- 内存单点撤回 `await exited`，夹具与修前 SHA256 一致。四项均失败，契约重现相同 40 处失败。恢复后 4/4、41/41。其余引擎及性能沿用前轮记录。

## 四种运行位置

| 位置 | 7+1 覆盖 | 既有分层证据与待补 |
|---|---|---|
| 本地直连 | 同一宿主、协议替身 | 真 CLI、模型和登录态待测 |
| 本地代理 | 未联跑 | `runtime/placement.test.ts` 用假沙箱测阻断和切换，[H](H.md) 有独立 VM 链路实测 |
| 远程直连 | 未联跑 | `runtime/remote.test.ts` 用模拟驱动和内存 Link 跑契约，待跨机 WSS |
| 远程代理 | 未联跑 | 远端注册中心与账号沙箱组合待验，需独立服务器核对出口和故障时零直连 |

四处都要按 [验收标准](../plan.md#六验收标准) 逐引擎验证打开、对话、提问、中断、断线续传和继续旧会话。陌生引擎仅作扩展性对照。

## 性能（旧轮）

同机 Node 24.22.3，`runtime/performance.test.ts` 使用模拟驱动和临时 SQLite，预热 10 组、交替采 100 组。下表为本包改前一次、改后两次，单位 ms。共享树并发开发和宿主负载会引入波动，真实首字须另用同机同引擎旧版作基线。

| 项目 | 目标 | 改前 | 改后或历史证据 |
|---|---|---:|---|
| 直连首字增量，热会话 / 重启 p95 | ≤50 | 0.913 / 1.070 | 2.611 / 1.187、1.738 / 1.385 |
| 同 epoch 按序补发 10000 条，每条 1 KiB | ≤1000 | 49.38 | 58.66、57.58 |
| VM 事件额外延迟 p95 | ≤50 | 未测 | [H.md 第 176–200 行](H.md#L176-L200) 记录了 100 条事件，p95 为 1 ms，本轮未复测 |
| VM 项目搜索 | 超宿主 3 倍先报告 | 未测 | **历史超线**。1600 文件、20 命中、预热后 7 次，rg 宿主 / VM p50 为 36.77 / 530.29（14.42 倍），另一次 10.15 倍 |

[H 第 225 行](H.md#L225) 和 [第 242 行](H.md#L242) 记录了宿主隔离缺口。真实 OS 级只读、禁联网、固定无链接视图的 broker 尚未实现。继续省略 `isolate`，回退 VM 原生搜索并报告超线，禁止将假隔离用于生产加速。
