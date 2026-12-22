---
paths:
  - shared/src/observability/v1/
  - server/src/observability/
  - web/src/ui/observability/
---

# 本地观测与隔离健康中心

入口 service.ts 的 createObservability 只交付给可信宿主，业务只收 sink，默认缺省注入共享 noop。装配前按权限边界选择数据来源。禁止每会话启动 Worker。模式、计时、单消费者和接入示例见 docs/observability/interface-v1.md。独立面板 index.html 可读取已授权的 overview.rows。服务端由 server.ts 在启动回滚已指向 stop 后调用 host.ts 的 openObservability；COSYEE_OBSERVABILITY 去空格、不分大小写，仅 1/true/on 开启，StartOptions.observability 优先。性能未达标，默认关闭；冷启动大量灌入可能拒收。单实例、自动采集、纯内存，关闭时等待退出，重启不恢复。固定 local 边界，启动随机主体，逐请求短授权，不采集业务标识、路径和正文，不外发。

GET /api/observability/status 与 POST overview、action 只允许界面会话，不接受代理令牌。关闭时 status 为 false，其余 404。overview.rows 仅含 healthRows 白名单投影（如订阅快照耗时 switch 和委派排队 queue），不是全部事件清单；未探测的可用性保持未知。首输出从 runner running 到首个主线程内容块或 assistant；推送计到 WS 写回调，不代表客户端收到。缺价按旧账本汇总查询每次至多报一次，不等于缺价请求数。

测试须用固定副本的 run.cjs。guard 为已有隔离守卫，protect 为观测附加限制。Worker 只准聚合入口及冻结存储入口。业务只传结构化元数据。详细证据仅在 action 中按用途鉴权。过载时核对 dropped、overflow、futureRejected 与 detailOmitted，百分位不可平均。

overflow 按 capacityRejected（容量满）、reserveRejected（普通队列预留）、byteRejected（字节预算）分账；filtered 是入队前显式限速，sampledOut 是已提交输入中按设计省略的明细，不扣减聚合确认。committedPriorityDetails 是成功事务中的优先明细。noise.test.mjs wake/warm 分别测空 ACK 和延长预热；coverage 0/2 分别为急速与每 2 ms 计划到达。长窗 CPU 与其他基准、长稳互斥。十万历史同步遍历只在 bench-fixtures.mjs 合成交互内，不是服务查询。bench.mjs noscan 预先折叠同一合成索引，仅隔离扫描成本；普通预留拒收按两槽已满 reserveBothInFlight 与仍有槽 reserveSlotAvailable 分账，ACK 后释放，不代表纯 Worker 耗时。实时聚合与十秒切片单遍复用键，筛选或拆分写入另算。#16 正式起点是预热 32 次且排空，noscan C 校验 544 条全确认，冷启动拒收单列风险。#16、#24 可做十轮 noscan 与原扫描对照。toggle 四轮交叉或十轮正反配对核算诊断开启减关闭的延迟差，trace 仅在启用时预分配时序槽，toggle 整轮结束后离线关联合成请求与 FIFO 批时序，缺批、截断或未映射不得判完整，paired 为相邻交替对照，burst 为急速等量块 CPU 分账，均见 bench.md。事件循环等待不等于管道排队，ACK 不等于磁盘刷新。

临时库仅在写入与内存处理为同一完整批时复用本批窗口增量；不得将累积窗口再次写入。压力筛选及预算拆分均须重算子集。

临时库最多传 256 条。默认内存批基础 128，首个 ACK 后积压可扩至 256/512；显式 batchSize 默认固定。transport.ts 仅对简单流指标用可转移数值缓冲，其他记录保序克隆。refusal.test.mjs ready 仅做非计时阶段计数；条数不能保证单次写入安全。按 Storage v1 扁平步骤和 UTF-16 计费预检，写前超限才按输入二分，后组重新读取重叠窗口。失败或提交不明不重投。confirmed 是管道确认，memoryProcessed 是当前 Worker 内存处理量，不保证仍可见；committedInputs 是已提交事务覆盖的输入，committedDetails 是实际明细行数。persistenceUnconfirmed 是临时库已处理但未确认提交的输入量，含压力跳写，不直接等于确定丢失；persistenceHealth 区分未配置、未知、正常、部分和降级。重启只恢复新库写入，不恢复旧库。异常和注册毫秒值 ≥500 的样本使用预留容量，仍受硬上限约束。
