---
paths:
  - shared/src/observability/v1/
  - server/src/observability/
  - web/src/ui/observability/
---

# 本地观测与隔离健康中心

入口 service.ts 的 createObservability 只交付给可信宿主，业务只收 sink，默认缺省注入共享 noop。装配前按权限边界选择数据来源。禁止每会话启动 Worker。模式、计时、单消费者和接入示例见 docs/observability/interface-v1.md。独立面板 index.html 可读取已授权的 overview.rows。服务与主界面、生产鉴权和外发均未接线。

测试须用固定副本的 run.cjs。guard 为已有隔离守卫，protect 为观测附加限制。Worker 只准聚合入口及冻结存储入口。业务只传结构化元数据。详细证据仅在 action 中按用途鉴权。过载时核对 dropped、overflow、futureRejected 与 detailOmitted，百分位不可平均。
