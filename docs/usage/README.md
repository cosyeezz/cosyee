# 用量服务

服务端默认关闭。`COSYEE_USAGE_V2` 去空格、转小写后为 `1`、`true`、`on` 时开启；`StartOptions.usageV2` 优先。开启后在数据目录的 `usage-v2` 下创建独立实例，旧账本仍是对外口径。不得在真实数据上执行清热、换库、恢复或迁移。

旧账本每批提交后，按 `backend + id` 读取最终请求行并投递，不复制额度快照。镜像队列最多保留 1024 条，满时丢弃新行；停机等待排空最多 3 秒，未入库的数据可能丢失。以 `admission` 中已受理的版本和指纹判断修订，不重复发送相同内容；账号或会话变更违反既有身份约束时记失败，不另起请求计费。估价沿用 `pricing.table()` 的模型价格，使用新账本的纳美元精度；价格表不兼容时回退内置价并标记 `builtin-fallback`，不保证与旧账本浮点结果完全一致。

`GET /api/usage-v2/status` 查看开关、失败及积压。`POST /api/usage-v2/query` 传 `{query}`；`detail` 传 `{query,id}`，`export` 传 `{query}`，后两者要带查询返回的快照。仅普通界面会话可访问，机器固定为 `local`。

## 写入和查询

- `collect.ts` 按实际发送维护有限槽位，迟到绝对计数覆盖后重新归一计价。未确认的投递还在内存，不是持久发件箱。`ledger.ts` 的 `Ledger` 使用 Storage v1 的 `TaskQueue`、热库和汇总库，先 `start()` 再 `submit()`，结束时 `stop()`。未知提交先按原号查凭据，不生成新号重投。
- `flush()` 按修订撤旧补新，汇总操作号依赖原始逐条确认序列。归档、过期不再计费。`Queries` 按权限查明细、长期桶和健康状态；水位变化时整次汇总最多尝试三次。`exportJson` 复验权限与水位，最多 5 万行、32 MiB，超限缩小范围。
- `view.ts` 的 `createUsagePort` 每个主体独立实例，对接 `web/src/usageService/port.ts` 与 `UsageView`。按 UTC 日历日筛选，多币种分列，未知不补零。页面下载只导出授权的当前页，不等于整批导出。`preview.tsx` 使用合成数据；悬停、键盘、真实下载仍需浏览器验证。

## 只复制不清热

`copyArchive.ts` 默认每 60 秒一轮，每批最多 16 条。只复制已满 24 小时且无 pending 的明细到对应 UTC 月库（`mYYYYMM`），按原号结算并读回复核正文哈希后，才在热库 `usage_copy` 登记版本。新版本重新复制；不改 `head.location`，不重复计费。90 天仅为明细查询窗口，**冷热均保留，过期清理未放行**。本流程不启动 Maintenance、archiveGate 或 expire。

## 维护边界

`Ledger` 不默认创建后台维护器。只有显式 `enabled:true` 才调度过期和归档；直接调用 `expire()` 也能删除超过 90 天的热明细，不需要归档端口，不能暴露给业务。`archive()` 无 `archiveGate` 或通道未就绪时返回 0。仅在合成库测试这些入口。明细满 24 小时才可归档，按 UTC 月通过 `Partitions.pool.use`、`acquire` 或 `cold` 借用；缺失分区不能当作已清理。过期不删除长期汇总。

`ArchiveGate` 提供授权版本、目标实例证明和借用。单行或跨月走原路径，同月组在 `withBatch` 内默认逐原号接力；可选 `coldBatch` 端口使用 `writeBatch`、`lookupBatch`、`settled`。即使收到成功回包也须查全原号；读取失败或查无且未关闭时继续持有，不重写。`settled` 抛错会一直等待。超限二分后两半独立提交，后半失败可能留下前半冷副本。冷提交后仍须复核正文和源授权、租约、证明；`coldbatchfixture.mjs` 仅模拟，不能作为业务清热依据。

`sourcefinal.ts` 与 `sourceproof.ts` 独立验证单条 15 字段命令、收据与重开对账，不被 Ledger 调用。缺证据为未决，负决定不是清热许可。源协议表出现后旧 `finish` 全库拒绝；不保护外部写者、旧 SQL 或跨进程替换。`migration.ts` 只演练合成离线重放。真实存储批接口、跨进程保护、掉电与生产迁移未验。

## 怎么测

在已验证的隔离副本根、具备 Storage v1、外层守卫和依赖时运行。服务端检查使用 `.check.mjs` 避免 Vitest 裸收集；运行器接受 `.test.mjs` 参数，不能绕过运行器执行。

```powershell
node server/src/usageService/run.cjs types
foreach ($cosySuite in 'guard','ledger','recovery','contracts','admission','archivegate','archivebatch','coldpipe','boundary','scope','sourcefinal','sourceproof','migration','view','digest','lanes','coldbatch','collect','diagnostics','export','health','normalize','pricing') {
  node server/src/usageService/run.cjs "$cosySuite.test.mjs"
  if ($LASTEXITCODE -ne 0) { throw $cosySuite }
}
node web/src/usageService/run.cjs static
```

静态验证不替代浏览器验收。负载、追平、混合压力和高基数脚本不在功能检查范围内。

**联测限制：** 上述命令针对原始 Storage v1。Node 24.22.3 的 `--permission` 禁用 `fsyncSync`，因此使用在单查时补刷 WAL 的新版存储时，即使写入已返回 committed，`lookup` 仍可能返回 unknown。此时不能认定归档成功或清热；不要移除权限限制或跳过查证。新版存储需另行解决受守卫联测环境的兼容性。
