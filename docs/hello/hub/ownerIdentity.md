---
paths:
  - server/src/hub/ownerIdentity.ts
  - server/src/hub/ownerIdentity.test.ts
---

## 概要

`classifyOwnerSession(store, workspaces, original, current)` 同步分类。管理器在请求受理时固定不可变 `SessionProof`，执行或重试时从真实运行实例另取当前证明；两者都不能来自模型或客户端。`generation` 是管理器分配的不可复用运行代次 symbol。库未就绪传 undefined，不得开空库代替。

- `ordinary` 要求原始和当前均明确证明同代普通会话且 `TaskStore.bySession` 查无归属。管家子代理不是普通会话。
- `owner` 要求原始和当前主会话授权一致、任务库固定负责人和版本匹配且 `HubWorkspaces.workspaceAllowed` 当前允许。返回只读 `binding` 供角色工具和上下文进一步核验，不授予执行、委派或目录权限。
- 其余 `denied`，禁止回退普通工具。未接真实宿主。

## 踩坑

撤权、合并中、终态、代次或任务版本漂移、查库异常都不能抹掉会话归属。不能用最新版本重建原请求证明，异步等待后须重新分类。
