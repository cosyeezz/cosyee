---
paths:
  - server/src/hub/policy.ts
  - server/src/hub/policy.test.ts
---

## 概要

`allowsHubExecution(task, run, tree, request, child?)` 是宿主逐次调用的纯判断，不签发可缓存的许可，不读取数据库，不执行工具。尚未接入真实引擎。

- `run` 固定原任务、原版本、原负责人和工作树身份，实际执行会话由管理器认证。每次重算 `allowed`（宿主已有权限全部通过）与 `readOnly`（主会话或执行会话任一只读即为真）。主会话角色从任务登记推导。不得用最新版本替换旧请求版本。
- `tree` 是宿主对当前任务及主人的有效资源授权。树用进程内唯一 symbol，资源按对象身份匹配。宿主只登记不可变的、绑定精确目标和效果的受控操作；普通工作空间只读。写入和测试还要求隔离树、非只读和最新 `canImplement`。预审阶段不开放骨架写入。
- 委派使用宿主预登记的 `child`，续聊和子任务执行必须取回原登记；逐一限制到当前主人的资源，禁止递归委派。重启后先对账并重新核验登记，不能从聊天内容恢复授权。

宿主调用示意（下列登记表和执行器由宿主提供，不是本模块导出）：

```ts
// 在执行边界，先持有本次目标与授权的保护，避免检查后被换掉。
const task = store.get(run.taskId);
const tree = registry.currentTree(run.ownerId);
const child = registry.boundChild(run, request); // 主人直接读写返回 undefined
if (!allowsHubExecution(task, run, tree, request, child)) throw new HubError(403, '当前任务无权执行');
executor.executeBound(request);
```

## 踩坑

- 检查和执行必须使用同一个绑定，排队、异步等待、重试和续聊后重新检查。宿主负责实际路径、链接、目标替换和副作用隔离；不能把工具名、cwd 或客户端声称的效果包装成资源。无法保证的执行器、自由写和任意 shell 不开放。
- 只读调研也需受控。子任务不能把父会话的资源全集当作自己的授权；更不能只在初次创建时检查。
