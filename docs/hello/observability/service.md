---
paths:
  - shared/src/observability/v1/
  - server/src/observability/
  - web/src/ui/observability/
---

# 本地观测与系统健康

- `host.ts` 负责开关和宿主埋点；`service.ts` 装配采集、查询和授权。`beginSpan`、`turnObserver`、`cancelRequest` 支持挂载纯随机 `operationId` / `turnId`（不接受 `sessionId`，维持既有隐私边界）；主会话受理、首输出和结束共用一次操作编号，按引擎回合编号可关联同轮工具、停止和切换操作；创建草稿或切换到空闲会话时尚无回合，只记操作编号。`turnObserver` 仅在当前回合进行中持有回合编号，结束即清。首输出从运行开始计到首个主线程内容块或助手消息；推送计到写回调，不代表客户端收到。`collectors.ts` 仅保留外部时钟驱动的 `Scheduler`，不提供假在线回放入口。
- `pipeline.ts` 管理有界队列，线程稳定 10 分钟后重启次数重新计；`worker.ts` 处理聚合、告警和证据，告警目前没有线上采集来源。`health.ts` 生成健康摘要，心跳由 `host.ts` 每 10 秒上报、按 30 秒一格去重，进程卡住只降低覆盖率，不计为故障；工具箱按需加载 `HealthPanel.tsx`。概览与告警分开读取，一方失败不影响另一方，5 秒后重试。开关见[前端](../engine/frontend.md)。
- `COSYEE_OBSERVABILITY` 默认关闭。开启后界面会话通过 GET 或 POST `/api/observability/overview` 读取实时聚合和 `persistence`；新增行 `name` 为中文名，`unit` 为 `ms` 或 `count`，计数只看 `n`。取消计到执行器首次成功回执，不计排队撤回；原生压缩按运行进度或放行的 PreCompact 计时，仅有结束边界不计时。
- `POST /api/observability/history` 查重启前后的趋势、异常和启停，返回与概览相同的 `persistence`。`history.ts` 在工作线程每 10 秒批写 `<dataHome>/observability/observability.db`，正常关闭写清，强杀窗口约 11 秒（`windowMs` 仅正常保存时返回）；WAL NORMAL 断电可能多丢，大批积压时日志可短暂超出 5% 预留。分钟/小时/UTC 天保留 7/90/365 天，预算 256 MiB。恢复确认和静音，不恢复明细、10 秒窗口或回归基线。休眠时可能显示运行中无数据。
- [接口、权限、计量边界、已知限制和测试](../../observability/interface-v1.md)
