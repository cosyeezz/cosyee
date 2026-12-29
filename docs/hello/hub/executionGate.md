---
paths:
  - server/src/hub/executionGate.ts
  - server/src/hub/executionGate.test.ts
---

## 概要

`new HubExecutionGate(store, workspaces, host).execute(key)` 是内部同步执行入口。参数只有宿主原调用的 symbol，不接受客户端路径、工具名、权限声明或执行回调。只返回受控结果字符串或 null；拒绝抛 403，不能拿到可缓存的通过标记。当前只支持经 `HubWorkspaces.registeredTree` 核实的隔离树，未接真实引擎。

- `ExecutionHost.original` 取不可改绑的原调用和请求；`current` 在实际调用处认证执行会话，重算工具权限和父子只读限制。重启不得从客户端恢复句柄。句柄不是授权，也不保证操作幂等。
- 每次执行重查任务版本、合法目录身份、当前 `grant`、适用的 `child` 和实际目标 `resource`。委派登记范围变化必须更换 scope 身份；委派和续聊核实范围内每个资源。资源对象必须不可变且精确绑定目标、效果和执行器，不能按名称或 cwd 推断。`allowsHubExecution` 复核后直接调用宿主 `perform`，不返回可自行调用的执行器。
- 宿主接线示意：先登记不可变调用 `key`，`await prepare(key)` 只能做无受限副作用的准备；等待结束后 `return gate.execute(key)`。后续排队、续聊和子任务操作在各自执行点重新入闸，不能用准备阶段检查代替。

## 踩坑

- 同步调用不能防止其他进程换目标。宿主必须在整个查询和执行期间保护实际目录、目标、授权与绑定；查询不得重入或触发执行。`perform` 只对传入的已核实绑定同步完成操作或登记，不能重新解析路径、启动任意命令或延迟执行。无法保证就不接入。
- 结果未知或宿主异常不等于未执行，不自动重试。实际接线还要由宿主管理调用消费和对账。
