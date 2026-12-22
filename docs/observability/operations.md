# 隔离装配和验收

业务仅依赖共享 v1 模块，默认注入 noop。观测归属 shared/src/observability、server/src/observability、web/src/ui/observability、docs/observability 和 docs/hello/observability。共享索引、现有导航和业务入口没有修改。固定接口包的测试保留原名。完整包测试采用 .check.mjs 后缀避免被 Vitest 无守卫发现，运行器仍接受 .test.mjs 参数。

## 使用边界

在可信宿主为单个授权范围装配 createObservability。仅管理端持有其返回对象。auto 省略时宿主驱动 tick，开启后由定时器调度。独立入口不触发业务写入。observe 使用本地收到的状态，不以空窗推断健康。resolve 每次按主体查当前授权，缺失和过期拒绝，异步返回前再校验。onNotice 只通知有更新，不传正文。action 支持 list、expand、preview、export、diagnose、ack、mute。诊断需要 confirmed，附带明细还要 expand。export 返回受控结构，由授权宿主保存。UI 单独打开 index.html 使用合成数据，或导入获准的 overview.rows 数组。禁止把底层 pipeline.snapshot 作为对外接口。

每实例一个聚合 Worker。默认内存；temporary 仅允许 guard 下的 Storage v1，自动创建临时根和独立角色，故障退化到内存。冻结 Storage 的默认三库成本计入压力测试。保留期是上限，热环默认 2 MiB、最多 8 MiB，窗口 8192 项，序列最多 512 项。半满后常规无关联短流间隔仅留 1/16 明细，完整分布仍统计所有已入队记录。正常批次最多等待 750ms，告警和显式读取主动刷新。当前自动增强仅提高相关资源巡检频率。默认普通采样不作固定速率限制。普通 span 按 trace 采样。异常和注册毫秒值 ≥500 的记录可用普通队列之外的 20% 预留、主动刷新，优先 span 跳过详情采样，仍受硬容量与故障限制。

内存通常每批 128 条，首次确认后若队列有至少 256/512 条则按 256/512 条发送；两批在途仍计入准入容量，直到收到 ACK 才释放。显式 batchSize 默认不扩批。内存批中无附加字段的首正文/间隔指标可用可转移数值缓冲，其余记录保序克隆。冷启动首批确认前普通准入上限仍为 3276，突发可能拒收。临时库传输最多 256 条；Storage 单请求最多 4096 步、2 MiB。提交前按实际步骤拆分，后组重读窗口，部分失败不重放。confirmed 不是落盘凭证。memoryProcessed 计处理量，当前可见性须查快照；committedInputs 计成功事务涵盖的输入，committedDetails 计提交的详情行。存储计数属于当前 Worker，重启后新建临时库，不恢复旧库历史。diskBytes 是写前值，并非硬磁盘配额。

## 复现

在本次自有固定副本根执行。独立分支不包含存储实现、参考凭证、守卫或 node_modules。复现临时库及存储联测需按固定版说明另行校验安装冻结依赖。

```powershell
node server/src/observability/run.cjs types
foreach ($cosySuite in 'guard','contracts','storage','diagnostics','resources','health','service','ui') {
  node server/src/observability/run.cjs "$cosySuite.test.mjs"
  if ($LASTEXITCODE -ne 0) { throw $cosySuite }
}
node server/src/observability/run.cjs pipeline.test.mjs temporary
node server/src/observability/regression.cjs
node server/src/observability/run.cjs bench.mjs short 5 1000 60
node server/src/observability/run.cjs bench.mjs full 1 32
node server/src/observability/run.cjs paced.test.mjs
```

停用时切换 noop，调用 close 停采并排空已接收的批次。正式合并需主开发协调，按独立提交逆向撤销；禁止回滚其他会话的更新或删除观测数据库。原双引擎独验未通过。
