# Agy 旧会话恢复与工具策略

## stage1 边界

本包给第 1 步的 Agy 驱动补离线验收。下表行号按 `dd5eb326` 和 `a084b0d7` 的已提交源码，路径从 `server/src/engine/` 起算，驱动文件在 `adapters/agy/`，共用代码在 `adapters/codex/common/`。未改变启动链、权限模式、压缩标记或旧实现。

`legacyStrategyFixture.ts` 在 `DriverContext.spawn` 的另一端用内存流收发 ACP。驱动、RPC、Agent 文件、日志检测和 hook 登记照常运行，替换了桥的监听和 HTTP 请求。消费者测试捕获 `openSession` 的参数再交给驱动。没有建立账号、执行 CLI 或 hook、监听端口、请求网络或调用模型。

| 接线点 | 已有行为和验证范围 |
| --- | --- |
| 会话用途 | `consumers/session.ts:30-38` 为委派、自动化、单次任务设置无人值守。驱动取启动标志与已解析工具策略的并集，去掉 `ask_question` 和 ACP 表单能力。单次任务用显式空工具策略验证，未测试资源解析器。见 `common/resources.ts:45-53`、`resources/tools.ts:31-42`、`protocol.ts:196-200`。 |
| 启动与隔离 | `protocol.ts:65-81` 各路径只发 `agy acp`，`--gemini-dir` 指向账号目录的父级，`--app-data-dir` 取目录名，每次启动单独指定日志。兄弟目录仍共享父级的 `config/agents`、`hooks.json` 和 `cosyee-main-hooks`，见 `hooks.ts:93-124`。 |
| Agent | `agents.ts:13-60,73-102,126-157` 主会话显式列 9 项，委派列 5 项，摘要列空数组，均保留默认组件。主会话显式包含 `manage_task`，委派不写。9 项宿主封禁、3 项 MCP 元工具和未知名均不能安装，部分名称先被已知工具集合拒绝。文件内容不能证明 CLI 最终可见的所有工具。 |
| 续接和迁移 | `driver.ts:197-237,309-320` 仅 `native.extra.agent` 相同才正常续接。缺失或变化先回放，旧会话不发 prompt。有历史时把待交付摘要与历史交给独立摘要 Agent，新建工作会话保存 `extra.pendingSummary`，正常首轮回注一次。无历史时告警后新建空会话。迁移发自动压缩开始和完成或失败事件。见 `compact.ts:22-38,70-197`。 |
| 外部 MCP | `common/resources.ts:149-164` 对按名 disable 同步拒绝。启动在 `driver.ts:221-235` 调用 `agents.ts:167-251`，仅整服保留或移除。only 引用 HTTP 服务时先枚举，部分覆盖、无法验证的 stdio 或 SSE 均拒绝。已取得会话头时在 finally 尝试 DELETE。 |

## 配置何时生效

- 在线 `configure` 只做同步校验，成功后更新桥内策略，工具字段返回 `next-start` 和 `enforced: true`。当前 Agent 仍按启动时的工具表运行。见 `common/session.ts:73-92`、`common/resources.ts:283-290`、`driver.ts:120-132`。
- `runtime/operations.ts:63-101` 合并覆盖，按字段跳过错误项，将已接受的字段写入 `r.resources`，先保存再重启。无在线实例时跳过驱动配置。空闲时立即重启，忙时由 `runtime/session.ts:554-560` 接手。下一次启动重新解析并调用驱动，见该文件 485-500 行。因此即使重启时拒绝部分 only，先前的覆盖也可能已经保存。这里按调用链核对，未跑运行时持久化。
- `runtime/engine.ts:107-138` 查询工具时，在线用会话目录，冷态走 `driver.inventory` 后交资源解析器。冷目录 HTTP 探测在 `common/resources.ts:96-147`，不执行启动时的整服覆盖判断。不能用目录结果或配置返回值证明模型侧已经裁剪。

## 隔离副本的最小反例

两份提交副本都复现了下列 16 个临时红测，均只在内存中追加，未加入常规套件。前五行涉及恢复、工具限制或回收风险，最后两行需要确认预期语义。

| 输入及复核条件 | 观测和定位 |
| --- | --- |
| 回放 load 或摘要 new 应答前只写回退日志，立即应答，期望拒绝并且无摘要请求 | 两处都继续发了摘要请求。轮询间隔 50 ms，临时 RPC 结束前没有像工作会话那样主动扫尾。见 `compact.ts:41-55,125-142,157-195`、`protocol.ts:133-165`、`driver.ts:174-185`。 |
| HTTP only 只选 read，返回 read 但游标重复、第 20 页仍有后页，或同时含无名项，期望无法证明整服覆盖时拒绝 | 分别读取 2、20、1 页就启动，未确认枚举完整。见 `agents.ts:194-200,244-248`。 |
| 在 load 或摘要 prompt 挂起时 release，随后送迟到成功响应，期望已停且无后续启动 | release 返回时临时 RPC 未停，迟到后各多启动一次。见 `driver.ts:197-217,702-718,746-754`、`compact.ts:74,153`。 |
| 旧 load 回错 ID，或工作 new 返回旧 ID，期望不采纳。另一复现为 A 迁移，B 按原策略续接旧 ID，关闭 A 后 C 再续接该 ID 应冲突 | 前两种仍成功，第三种 C 也成功。回放未核对返回 ID，迁移清掉旧引用后再绑定，释放还会删除初始 ID 的写入锁。见 `compact.ts:127-134`、`driver.ts:94-100,210-213,793-822`。 |
| 有待交付摘要又改策略但回放为空，或首轮同步模型失败还没发 prompt，期望摘要可重试。摘要 new 没有 ID 时检查创建次数 | 两种情况下 `pendingSummary` 均丢失。缺 ID 时先重复 new，再抛错。见 `driver.ts:203-213,309-320`、`compact.ts:157-162`。 |
| 两页分别返回 read、write，只选 read，若要求 configure 和冷 inventory 立即拒绝 | 前者返回下一次启动生效，后者列出两项。已明确的是启动前拒绝，是否前移检查以及如何处理已保存的设置需定案。见 `driver.ts:226,789-794`。 |
| 直接以 delegate 和 `unattended: false` 启动，若要求仍禁用表单 | 仍声明 `elicitation.form`。正式消费者会传 true。驱动是否还需按 kind 强制收紧需定案。见 `protocol.ts:196-200`。 |

## 定向验收

两次 `git archive` 分别取已提交源码，离线按锁文件版本物理复制依赖，`@cosyee/shared` 从对应归档复制。仅加入本包四个 TS 文件。每轮独立设置 HOME、USERPROFILE、应用数据目录、临时目录、COSYEE_HOME 和 COSYEE_PORT=0。临时 Vitest 配置沿用服务端设置，改用外层预建和核验回收的目录，关闭缓存，单 worker 运行。

- 命令为 `npm --prefix <副本>/server --offline run test -- --config <隔离配置> --root <副本>/server <副本>/server/src/engine/adapters/agy/legacyStrategy`。两份副本和共享工作树均通过 42 项，其中恢复 18 项、策略 10 项、MCP 14 项。
- 在 `a084b0d7` 上，临时 Vite 插件每轮对单文件的一处唯一匹配做一次内存替换，按 `-t` 选择对应断言。迁移与 RPC 23 项、回放与摘要 24 项、策略和启动 22 项、MCP 23 项均因预期业务断言失败。撤除插件后复跑全绿，15 个受检源文件 SHA256 一致。
- 同机 Windows、Node 24.22.3、Vitest 2.1.9 下，42 项变异前、撤除后分别耗时 2.23 秒和 2.45 秒。目标是验证用例恢复且源码不变。只测了套件耗时，未评估生产性能。

未覆盖真实 CLI 工具表、跨账号及并发配置写入、Windows hook 命令、真实模型、网络及用量回落。压缩关联标记、权限模式和生产接线由对应包复核。
