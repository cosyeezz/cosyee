# Observability v1 并行接入

冻结范围为 shared/src/observability/v1 的 index、registry、mock 和 server/src/observability/storage.ts 的外部签名，归观测会话。Storage v1 符号全部归存储会话。仅新增可选字段，单位、必填项、统计含义或不兼容桶边界变化须升级主版本。调用方可只用 shared，不自动挂载，不需要真实服务。详见 design.md。

在同一固定副本布局按相对目录复制。注册名、单位、合法标签、窗口、采样目标及权限见 registry.ts。moduleExamples() 为各注册项生成完整合成输入。使用本地单调时钟计算耗时，用本节点毫秒时间标记 at。禁止跨节点相减。tryRecord 的 true 只表示已接收，业务不能等待写盘或依赖返回值。关闭用 noop，统计拒绝和丢弃要分开。示例在 server/src/observability 下运行。

```ts
import { noop, MockSink, simulateChain } from '../../../shared/src/observability/v1/index.ts'
import type { MetricsSink } from '../../../shared/src/observability/v1/index.ts'
function measured(ms: number, sink: MetricsSink = noop) {
  sink.tryRecord({kind:'metric', name:'experience.accepted', at:Date.now(), value:ms, labels:{platform:'web'}})
}
const fixture = new MockSink()
measured(12, fixture)
simulateChain(fixture, Date.now())
```

ID 只接收不含敏感信息的内部代号，不能把凭据伪装成 ID。详情查询必须由可信宿主按账号、节点、会话和用途复核。无真实授权不接生产。Storage 在装配时显式启用有限 Metrics。只把业务缓冲交给 storageSource(buffer)，subscribe 后由节点调度器调用 drain，每次最多 128。禁止其他消费者直接 pull。时间为拉取时间，dropped 是溢出、无效输入等合计。每次换缓冲需建立新世代。八个可达发射项中 transaction 与 write 重叠，queueDepth 是在途快照。不能从这些数据推断真实 SQL 时间或按库归因。观测库自身关闭采集。

在自有固定物理副本根运行。storage.test.mjs 需要核验后的冻结 Storage v1，其他消费者可单独使用 shared。不得在交付目录裸跑。
```powershell
node server/src/observability/run.cjs guard.test.mjs
node server/src/observability/run.cjs contracts.test.mjs
node server/src/observability/run.cjs storage.test.mjs
node server/src/observability/run.cjs types
```
