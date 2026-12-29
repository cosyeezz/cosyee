---
paths:
  - server/src/hub/channelRegistry.ts
  - server/src/hub/channelRegistry.test.ts
---

## 概要

`HubChannelRegistry` 由可信进程长期持有。`attachChannel(bind)` 挂一个同步工厂，返回解绑函数；重复挂接须先解绑。`register({ original, current, registration })` 只接管理器证明一致的管家主实例，返回 `{ tools, detach }`。宿主将工厂接到 `createRoleChannel`，仅将返回的 `tools` 登记给该实例；注册表不签发身份、操作号或来信。未接真实引擎。

## 踩坑

- 同会话替换先使旧注册失效，再调用工厂。绑定失败不恢复旧工具；不同会话互不影响。清单、授权和已授权但未执行的调用都检查原注册是否仍有效，不转发到新实例。
- 解绑使整批注册失效，旧解绑函数和旧实例的 detach 不影响后来者。重挂须显式注册新运行代次。用弱集合记录已用的非全局 symbol，依赖运行时支持弱引用 symbol；不要用 Symbol.for 或重建注册表绕过代次核验。
- 注册表只管生命周期。任务版本、主回合、账号和原信的执行期复核仍由真实角色通道负责。撤销不回滚已经提交的业务操作。
