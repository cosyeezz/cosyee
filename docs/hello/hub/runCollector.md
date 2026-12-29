---
paths:
  - server/src/hub/runCollector.ts
  - server/src/hub/runCollector.test.ts
---

## 概要

`RunCollector(port)` 实现 `ArtifactCollector` 的实测部分。运行宿主通过 `attachChannel` 第二参调用 `collect('run', taskId, workspaceId, run)`。总装将实测采集器交给 `ProposalCollector` 统一取票并绑定 `LocalArtifactRegistry`，`getTask(id)` 按任务号读取最新可信任务，缺失返回 undefined，实测分支由 `runs.collect(taskId, workspaceId, run)` 签票，总装随即 `registry.register(ticket)`，由 `ProposalCollector.take` 转交原实测采集器验票。宿主拿到的是工件引用与摘要，不是内部票据。两个 symbol 分别是宿主执行句柄和登记票据，不能由请求体、模型或路径恢复。只将登记库的 `reader` 暴露给核验方。没有生产执行驱动，也不触发测试、进程或账号操作。

- `RunPort.current` 同步返回独立核准的 `RunGrant`（`ArtifactGrant` 加 `instanceId`）。缺授权返回 undefined。采集前后和取票时重查。`consume` 只领取一次已完成观测，必须原子防重，不能重跑或用当前授权倒填 `actual`。宿主保证来源、原任务、架构师会话、实例、授权与版本来自本次实际执行，断言、入口、漏测和覆盖出自可信探针，不从模型文字或日志猜测。
- `RunGrant.semantics` 必须含 `artifactSemantics(task)` 生成的 `proposal`、`run` 两个小写 SHA-256 摘要。前者绑定基线、决定等任务事实，后者还绑定契约与提审、复审工件。宿主在实际执行时独立留存语义；采集器在等待前复制两项值，与 `actual`、等待后的授权及消费时授权逐项比对，原值透传到 `Measurement`。不得以当前任务补造缺失的执行证据。登记库另查最新任务，不能只靠授权端自证。
- 退出非零或任一断言失败记 `fail`。通过须观察到入口、零退出、有断言且全通过、无漏测；完整路径还须有接线覆盖。其余记 `untested`。失败与未测要求日志含明确原因，保留原字节，不拼接说明。`artifactTransition` 另核整份清单，失败和未测只供退修。
- 日志最多 256 KiB，元数据最多 32 KiB，断言最多 4096 条，覆盖与漏测各最多 128 项。最多保留最近 16 张未读票据，先消费再验权，失效也不退票。重启不恢复未登记的票据。

## 踩坑

- 登记库不单存实例、退出码、断言或漏测列表。实例更换或撤销重授须更换不可复用的持久 `grantId`。决定变动即使不换授权号也会使旧实测失效；需留档的细节由执行端写入原日志，原因按 UTF-8 查找。采集器不能独立证明端口实际执行过测试。
- 仅支持实测，不签发设计票据。运行总装让两类采集器共用授权来源与代次，由 `ProposalCollector.take` 分流。合成端口用例不证明真实接线。
