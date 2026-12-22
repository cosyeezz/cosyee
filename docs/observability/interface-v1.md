# 本地观测 v1

## 入口与权限

服务端默认关闭。启动参数 `observability` 优先于已有环境变量 `COSYEE_OBSERVABILITY`（去空格、忽略大小写，仅 `1`、`true`、`on` 开启）。宿主按本机范围创建一个实例，自动采集，关闭时排空队列并写完最后一批。不要为每个会话启动工作线程。

`/api/observability/` 仅限界面会话，不接受代理令牌。`GET status` 返回是否开启，关闭时其余接口返回 404。`POST overview` 返回服务健康、指标摘要、本机资源和丢样统计。`POST action` 支持 list、ack、mute、preview、expand、export 和 diagnose。每次查询及异步返回前校验主体、范围、用途、有效期和撤权；引用本身不授权。模拟诊断需确认，附带明细还需展开权限。不外发、不执行修复。

工具箱「系统健康」同时查询概览与最近告警，支持确认和静音一小时。可见时每次请求完成五秒后刷新，隐藏或关闭时取消。健康探测缺失不算成功，覆盖率和可用率分别计算。`healthRows` 只投影白名单汇总，未来或无样本显示未知，超过十五分钟显示过期，均不显示分位。缺少探测不代表服务故障。

## 历史与恢复

`POST /api/observability/history` 权限同概览。请求 `{range, metric?}`；`hour/day/week/quarter/year` 分别返回 60 分钟、24 小时、168 小时、90 天、365 天，按整格对齐，包含当前格，天按 UTC 切分。结果含 `from/to/widthMs`、指标 `metrics`（用 `id` 选指标）、最近 100 次运行 `runs`、范围内启停计数 `stops`（`starts/clean/unclean`）、最近 50 条异常 `alerts`。指定指标才返回 `slots`：`data` 有样本，`empty` 运行中无样本（含休眠），`stopped` 服务停止或监控未开启，`unrecorded` 尚无记录，`removed` 已按容量清理。参数无效 400，暂不可用 503。

历史和 `overview` 均返回 `persistence`：`state` 为 `healthy/degraded/off`，`reason` 为 `open/full/io/corrupt/newer/worker` 之一；另有 `bytes/limitBytes/lastWriteAt/windowMs/lost/recovered`。工作线程每 10 秒批写 `<dataHome>/observability/observability.db`。正常关闭写清，进程强杀通常损失最后约 11 秒（含攒批，两组各 10 次实测最大 9.802 秒）；队列阻塞或写故障不适用。WAL NORMAL 不逐次刷盘，突然断电可能多丢。意外中断按最后心跳记停机；重启恢复趋势、启停和最近 64 条异常及确认、静音，旧异常无现场明细，回归基线重新积累。

分钟、小时、天汇总保留 7/90/365 天；40 条活跃序列 × 12605 格 × 163 字节约 78.4 MiB，默认预算 256 MiB。有效页超过 90% 时分批清最旧分钟，再清小时、天；预写日志在大量积压时可短暂超过 5% 预留。剩余空间低于 256 MiB 停写。失败时保留内存聚合，待写最多 8192 格，可重试错误每分钟重试。坏库改名 `.corrupt` 留存，已有留存不覆盖；更高版本不写。

## 接入与计量

业务只持有 `shared/src/observability/v1` 的 `MetricsSink`，关闭时使用 `noop`。名称、单位、标签和值域见 `registry.ts`。用本地单调时钟计算耗时，用本节点毫秒时间标记 `at`，不跨时钟域相减。只传结构化元数据，不传正文、路径、凭据或自由标签。`tryRecord` 同步返回，成功只表示已接收，业务不能依赖它计费。

`storageSource` 对每个业务指标缓冲只设一个消费者，订阅后每次 `drain` 最多拉取 128 条。时间是拉取时间，来源丢弃包括无效输入；投递失败另计。事务和写入可能重叠，不能相加或当作 SQL 耗时。

## 过载与故障

- 默认队列上限 4096 条、2 MiB，异常及注册毫秒值至少 500 的记录可使用预留容量。普通记录冷启动可能拒收。最多两批在途，收到确认才释放额度。内存默认每批 128 条，首次确认后积压时可扩到 256 或 512 条。直方图合并同边界桶后估算分位，不能平均分位数。
- `overflow` 分为容量、预留和字节拒收；`filtered` 是入队前限速。`confirmed` 表示工作线程已确认；省略明细不等于丢失聚合。工作线程连续失败最多重启三次，然后熔断。
- 明细只保留在内存环形缓冲中，默认上限 2 MiB，五分钟过期。实时序列最多 512 个，10 秒、1 分钟、1 小时和 1 天四级窗口合计最多 8192 个。明细和 10 秒窗口不落盘，实时概览重启后重新累计。
- 性能未达标，长稳未测。

## 测试

在各包目录使用 Vitest，例如服务端运行 `vitest run src/observability/health.test.ts`，网页端运行 `vitest run src/ui/toolbox/ServiceTools.test.tsx`。`storage.test.ts` 需在存储守卫下运行，使用独立目录验证业务存储指标的双订阅。
