---
paths:
  - server/src/hub/treeFiles.ts
  - server/src/hub/treeFiles.test.ts
---

## 概要

`createTreeFiles(store, workspaces)` 返回宿主内部的 `register / revoke / execute`。只支持主会话、已登记隔离树、已有父目录、单个 ≤1 MiB 的 UTF-8 文本文件。分析员只读；架构师写入须通过 `HubExecutionGate` 的实时 `canImplement`。不开放 shell、委派、目录遍历或自由写。此模块未接入实际引擎。

宿主示意（`approved` 来自独立授权表，不是工具入参；`principal` 来自原调用登记，含 taskId、revision、ownerId、tree、runner、sessionId）。宿主先取得独占保护，登记资源，再把原调用和资源存为同一条不可改绑的内部记录：

```ts
const files = createTreeFiles(store, workspaces);
const resource = files.register({
  taskId: approved.taskId, revision: approved.revision, ownerId: approved.ownerId,
  tree: approved.treeIdentity, path: approved.relative, effect: approved.effect,
  exclusive: tree => locks.heldByThisCall(tree),
});
const original: HubInvocation = Object.freeze({ ...principal,
  request: Object.freeze({ kind: approved.effect, resource }) });
```

实际执行处重新持有保护，从受信记录取回 `original`、`resource`。`current` 必须认证实际执行者并重算实时授权，不得复制原调用或接受模型声明。模型只提供以下白名单字段，读写入口由宿主选择：

```ts
const call = { original, resource, current: () => manager.currentExecution(), path: args.path };
// 读入口：返回 { text, version }
const snapshot = JSON.parse(files.execute(call)!);
// 写入口（另一次独立登记的 write 调用）：替换传读得的 version，仅创建传 null
files.execute({ ...writeCall, path: args.path, text: args.text, expectedVersion: args.expectedVersion });
```

写成功返回 null，重新登记读资源获取新版本。执行结束或撤权用 `files.revoke(resource)`。资源引用仅在同一实例内有效。宿主另管调用消费和未知结果对账。

## 踩坑

- 同步不等于跨进程互斥。宿主必须从登记检查或执行开始到该次调用结束，独占保护授权、目录链、目标和同目录暂存区，禁止回调重入。`exclusive` 只核实已持有的保护，不加锁。Node 的 rename 没有比较版本后替换的原子语义；无法排除外部写者、挂载别名或不可信文件系统时不得接入。
- 路径只接受精确 `/` 分段，不规范化模型路径。父链、叶子身份或版本变化后重新核实，不自动重试。替换用同目录临时文件，保留普通权限位，不承诺保留 ACL、扩展属性或崩溃持久性。创建依赖硬链接支持，不支持时不回退覆盖。
