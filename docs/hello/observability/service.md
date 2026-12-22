---
paths:
  - shared/src/observability/v1/
  - server/src/observability/
  - web/src/ui/observability/
---

# 本地观测与系统健康

- `host.ts` 负责开关和宿主埋点；`service.ts` 装配采集、查询和授权。首输出从运行开始计到首个主线程内容块或助手消息；推送计到写回调，不代表客户端收到。
- `pipeline.ts` 管理有界队列，`worker.ts` 处理聚合、告警和证据。`health.ts` 生成健康摘要，工具箱按需加载 `HealthPanel.tsx`。
- [接口、权限、计量边界、已知限制和测试](../../observability/interface-v1.md)
