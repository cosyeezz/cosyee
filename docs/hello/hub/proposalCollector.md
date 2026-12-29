---
paths:
  - server/src/hub/proposalCollector.ts
  - server/src/hub/proposalCollector.test.ts
---

## 概要

运行总装保留 `runs = new RunCollector(runPort)`，将 `collector = new ProposalCollector(runs, proposalPort)` 作为 `new LocalArtifactRegistry(path, collector, getTask)` 的唯一采集器，第三参按 ID 从总装任务库读取最新任务。宿主只传两类端口，通过 `attachChannel` 第二参指定 `proposal` 或 `run` 和观测句柄。设计用 `collector.collect(taskId, workspaceId, handle)`，实测用 `runs.collect(taskId, workspaceId, run)`，等待返回后均立即 `registry.register(ticket)`。只将 `registry.reader` 给核验方。不提供模型或 HTTP 登记入口。

- `ProposalPort.target` 同步查宿主独立锁定的设计快照：与 `runs.current` 一致的授权、全库唯一引用、原字节 SHA-256 小写摘要及同一快照的有序接线清单。`grant.contract` 是待提审契约版本，不能用交付版本 `grant.version` 替代。不得把模型提审参数当作快照。
- 宿主用 `artifactSemantics(task)` 生成授权语义。采集前复制两项指纹，登记沿用该副本。设计比较 `semantics.proposal` 和原有授权字段；复审改变 `semantics.run` 不使设计失效。用户决定改变后即便版号未变，旧设计也不能转用于新决定；登记库另核最新任务，防止宿主授权滞后。
- `consume` 按宿主 symbol 原子领取一次只读观测，含实际执行归属、引用和原字节。采集前后和消费登记票据时比对授权与快照。对字节副本计算摘要，拒绝空白、错版、错任务或替换内容。最终登记摘要仍由原登记库计算，不新建登记表。
- `take` 先按本地设计票据身份查找，命中先移除再验权，失效不回退；未命中交给原实测采集器。两类票据各保留最近 16 张，单件最多 256 KiB，登记信息最多 32 KiB，设计清单 1–128 项。重启不保留未登记票据。

## 踩坑

- 设计登记完成后可以解除待提审快照；实测及登记库读取只依赖统一授权，不要求一直存在待提审快照。撤权重授或更换实例须更换持久 `grantId`。决定变化由设计语义指纹识别，即使不换授权号也会使旧设计失效。设计修订必须更换契约版本与引用。
- 宿主须提供低开销的本机授权和快照查询，并保证清单与快照内容绑定、观测不可重放。本模块没有生产读取驱动，不解释设计文档语义，不代替分析员复审。合成测试不能证明真实接线。
