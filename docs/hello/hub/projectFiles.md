---
paths:
  - server/src/hub/projectFiles.ts
  - server/src/hub/projectFiles.test.ts
  - server/src/hub/fileTools.ts
  - server/src/hub/fileTools.test.ts
---

## 概要

`createProjectFiles({ root, tree, task, current, paths })` 由受信宿主构造。`root` 是已有的本机规范私有根，含已登记任务树；先初始化 taskTrees。`tree(taskId)` 返回当前物理登记，`task(taskId)` 返回实时任务，`current(sessionId)` 核实此人当前会话，`paths(taskId)` 只给本版批准的精确相对文件名，不从请求取值。换版后宿主须撤掉过期路径。`authority.scope` 核对双主、版本、阶段与工作空间，分析员只读，架构师写还需实时 `canImplement`。`createFileTools` 在登记前取得租约，撤销资源后释放；路径安全与版本条件由 treeFiles 执行。

## 踩坑

- 提交与其他写者须使用同一根、同一任务号。用工厂返回的 `authority.acquire(tree)` 取得释放函数；冲突直接失败。操作前和每次异步边界后重新核对 `authority.exclusive(tree)` 及提交自身的版本、主体、权限、路径，等子进程彻底停止后在 `finally` 调释放函数。不可借用别人的 `exclusive`，它只证明该实例持锁，不授予提交权。
- `close()` 立即拒绝授权，不提前释放在途操作的锁；仍须执行 `finally`。根、树、锁文件或登记身份变化后旧证明失效。私有根必须隔绝非协作写者，不得手动删除或替换锁文件。

## 关键变更

每任务独立的 `task-N.files.sqlite` 使用零等待 `BEGIN IMMEDIATE`，不占任务库事务。连接关闭或进程退出由系统释放锁，文件留存不是仍持锁；不靠过期时间强拆可能仍在运行的宿主。
