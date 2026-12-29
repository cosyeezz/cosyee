---
paths:
  - server/src/hub/workspaceAuthority.ts
  - server/src/hub/workspaceAuthority.test.ts
---

## 概要

`new HubWorkspaces(local, new LocalWorkspaceAuthority(() => ({ grants, trees })))`。回调仅由受信宿主提供，每次返回当前全部明确授权和独占树登记的原对象。`Workspaces.list()` 只登记，不是授权源。未配置真实目录或自动授权。

宿主核实本机存储和明确授权后调用一次 `pinWorkspace(id, dir)`；核实任务拥有独占工作树后调用一次 `pinTaskTree(taskId, grant, dir)`。从回调结果移除后，下次核验拒绝，不会停止已开始的操作。同 ID 只能在原路径、原物理目录重授新 symbol，旧通道与旧树不继承。冲突项按编号、路径和指纹隔离，不连坐其他授权。宿主保证 ID 永不改绑，重启必须独立复核原登记，不能在查询时按路径重签。不得把这些函数或路径参数开放给客户端。

## 重启重核原语

明确授权并登记树时，`issueWorkspaceCredential(grant, tree, generation)` 从原对象取出已固定的两份指纹，复核后返回 `{ encoded, approval }`。`encoded` 是含路径、指纹的内部 JSON 字符串，须原样保留。独立受信授权源须固定 `approval` 中的工作空间 ID、任务号、不可复用的授权代次、两条原路径及摘要。摘要不是签名，若从待恢复数据重算或允许同时改写两边，就没有独立证明。

`reopenWorkspaceCredential(encoded, current)` 的无参回调按宿主已知任务独立查询当前授权，撤权、缺证或不明确时返回 `undefined`。先比摘要和绑定，再核两个目录，全部一致才返回新进程的 `{ grant, tree }`。失败不得从路径重新登记或补签。同一冷启动批次的后续任务把首张重开得到的 `grant` 作为第三参传入；只有独立验真且同 ID、代次、路径和指纹才能共享，登记表只列一次该授权。未实现持久化和启动装配。

## 踩坑

`registered` 对其他活动树同样核双方物理祖先和原指纹，不含本机列表。`allowsLocalRoot` 反向拦截普通工作空间与任务树的重叠。执行方应走 `HubWorkspaces.registeredTree`：`isolatedFrom` 对全部本机根核对规范路径、链接及目录身份（设备号、文件号、创建时间），双向比较树与根的祖先。无法核实、junction 或交叠均拒绝，不把本机根变成授权项。

符号身份只在本进程有效，重核不提供操作期间的锁定，也不替代后续实时授权检查。不能据此证明 Git 所属、挂载介质或排除所有挂载别名；宿主须排除映射网络盘等非本机存储，执行点须重核并防止检查后替换。
