---
paths:
  - server/src/hub/managedHost.ts
  - server/src/hub/managedHost.test.ts
  - server/src/hub/managedAccount.ts
  - server/src/hub/runnerBridge.ts
  - server/src/hub/runnerBridge.test.ts
  - server/src/hub/routeCards.ts
  - server/src/hub/fileTools.ts
  - server/src/hub/fileTools.test.ts
---

## 概要

单工作空间受信总装 `createManagedHost` 依次构造隔离树、双主登记、运行器桥和 runtimeHost。需要独立提供账号和授权代次、当前隔离证明、权威未创建证明、Git 和证据端口。受信 `StartOptions.managedHub` 不接收外部前台，恢复前由 `bindFront` 一次绑定应用的无工具前台模型，使用同一任务库中的有限前台会话历史。未作为普通启动默认值。临时 Git 联合测试使用替代运行器，不代表生产已启用。

`StartOptions.managedHub` 另须固定 SQL `accountGeneration`，不能用授权代次 `generation` 代替。`pinManagedAccount` 在服务账号就绪之后单次绑定原账号，复核 Claude 登录、目录、账号库与实际引擎均为本机。不可核实期间不展示工作空间、不备树、不提供未创建证明；确认换代则本实例永久关闭该授权。校验不签发 UUID 隔离证明，也不自动选择其他账号。

## 分流和恢复

`routeCards` 只消费 frontText 经校验的结构化意图。前台已有原号，确认写任务使用原号摘要派生的稳定独立号，避免触发同库互斥。HubApi 仅在装配路由时接受 route pick/confirm；快照不下发代次。用户选择生成新 key，确认将原任务版本传给 sendReviewed 及存储 CAS。分流状态参与快照指纹。独立问答既不挂卡也不开放动作。

## 执行边界

pending 首信可准备资源；accepted/unknown 冷开仅恢复既有树与身份。runnerBridge 绑定 Manager 登记的实例，首次 resolve 尚无 engine session，begin 时必须核对实例、账号、驱动、版本和原信；按首次授权快照校验，登记移除、原对象换版均永久撤销缓存，不能复用旧实例领取新权限。联合测试覆盖补充和新建两种手动复核、账号暂不可用时隐藏目标并拒绝确认、原代次恢复后同号只写一次。

fileAuthority 由受信宿主提供逐人逐文件范围和真正的独占保护。没有该端口不注册文件工具。角色通道按原调用代次复查，分析员只读，架构师另需 canImplement；读取返回 text/version，替换须提交版本，新建显式传空串。写入成功不等于通过测试、交付、合并。禁止用模型路径、布尔常量或普通会话补造许可。
