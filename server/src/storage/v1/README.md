# 异步存储 v1

`Storage` 独占本机私有根。先注册额外库，再 `start()`，通过 `store(role)` 取得句柄，最后 `close()`。`reopen(role)` 后旧句柄关闭。宿主串行管理生命周期，业务只传可信的静态参数化 SQL，不拼接用户输入、路径或连接管理语句。

## 事务和凭据

- `DataStore.read`、`write`、`transaction` 按步骤返回 `rows`。单步最多一万行，整次结果最多 4 MiB。`expect` 检查变更行数。允许继续的冲突中，`join` 保留此前变更，`savepoint` 回滚子段；`rootOnly` 拒绝嵌套。取消和超时不能中断一次原生调用。
- 操作 ID 在库内唯一。重试保持步骤、参数和持久级别一致。`duplicate` 返回原结果，`conflict` 需重新核对，`unknown` 可能已提交，先按原号 `lookup`。默认 FULL；NORMAL 只用于可重建数据。显式 `batchable` 的兼容写可共享提交，独立后台写可用 `joinFullTail` 请求搭乘 FULL，仍独立校验和记账。
- `writeBatch([{id,steps}])` 按序在一个 FULL 事务内写 1–16 组，最多 4096 步、2 MiB，不允许嵌套。每号独立收据，冲突整批回滚；`notApplied` 不排除已有收据。`lookupBatch(ids)` 按输入顺序返回状态而非行。两者拒绝空批、重号和非法 ID。
- 写连接先取得独占权并刷已有 WAL。默认批查只看快照；`settle:true` 等待此前已接受的写入，再走写连接。单查和等待式批查命中时补刷 WAL，失败分别返回 `unknown`、`unavailable`。`barrierMs` 不是事务耗时，也不是掉电安全证明。

## 边界

`TaskQueue` 在事务外计算，回调可重试，只返回同库步骤。`FileStore` 写入后先保护，引用提交后释放，引用未知时保留。备份只能覆盖当前线程最近发布且身份不变的文件。跨库一致点由宿主协调，默认快照不包含分区。

`tierPorts` 和 `mockTier` 实现 `TierPorts`。模拟不提供真实锁、持久化或恢复保证。分区凭据只能证明目标内容，不能代替业务授权。没有独立防回滚水位与跨进程独占协调时，不启用业务清热、迁移、换库或恢复。

## 测试

在 `server` 目录使用支持原生 TypeScript 和 `node:sqlite` 的 Node.js 24：

```sh
node ../node_modules/vitest/vitest.mjs run src/storage/v1
```

用例自建临时目录。提交和刷盘故障由工作线程夹具注入；WAL 和归档中断用例需要启动子进程，归档恢复等待真实租约到期。功能检查不替代性能测试。
