---
paths:
  - server/src/hub/artifactRegistry.ts
  - server/src/hub/artifactRegistry.test.ts
  - server/src/hub/assemblyDelivery.test.ts
---

## 概要

`LocalArtifactRegistry(databasePath, collector, id => store.get(id))` 在宿主指定的本机 SQLite 库建 `hub_artifacts`。目录须已存在，路径须绝对，库及采集器不能交给模型或工作树进程写。运行总装保留 `register(ticket)` 和 `close()`，把同一 `reader` 传给角色工具与网页核验端；只有离线裸工具夹具允许传 `HubHost.artifacts`。不提供 HTTP 或模型登记工具。

`ArtifactCollector.take` 只按进程内 symbol 身份消费宿主采集回执，不从自报结果生成。`current` 独立核对授权，返回同一任务、工作空间、架构师、采集来源、授权代次、需求、目标契约和交付版本、提交、基线、环境。授权缺失返回 undefined。撤销后重授必须分配新的持久 grantId，重开不得重置代次。运行总装已串联设计和实测采集器，真实观测驱动仍须宿主提供。

- 提审前取待提审契约版本，复审及实施后取已提审版本；技术提交前取下一交付版本，验收和确认取本次交付版本。`ArtifactGrant.semantics` 必填，采集时用 `artifactSemantics(task)` 固定到回执，不能在消费时把旧回执套上最新指纹。`current` 另取当前授权和语义。登记和每次读取均由可信 `getTask` 重算核对，缺任务、基线、指纹或旧行缺证均拒绝。决定变化无需手动更换 `grantId`；撤权重授仍必须换代。
- 未观测到入口时可凭真实采集回执登记 `fail` 或 `untested`，不可登记 `pass`。失败和未测不计覆盖，不能验收通过。
- 登记时逐项比对，保存内容副本并计算 SHA-256。编号全库唯一，仅插入，不覆写。设计先于实施，读取时允许跨提交、交付版本和环境复用，但仍核对来源、授权、任务归属、需求及契约。实测还须匹配当前交付版本、提交、基线和环境。
- 快照固定追加序号上界，按唯一编号点查，每次回查当前授权，授权或目标发生变化须另取快照。不持有跨调用事务。单件内容最多 256 KiB，元数据最多 32 KiB，每快照最多 128 次查询（含未命中）及 4 MiB 内容与元数据。超限不能凭自报降级放行。

## 踩坑

`current` 和 `getTask` 在同步查询路径中反复使用，总装按任务号点查最新任务，宿主须提供及时、低开销的本机授权事实，不能每次查询都跑 Git 或请求网络。库内字节是保留的工件本身，不是外部可变文件的路径；真实工作树及合并事实仍须执行端独立查验。
