---
paths:
  - server/src/hub/projectTurn.ts
  - server/src/hub/projectTurn.test.ts
---

## 概要

`projectTurn(deps, system, input, signal)` 是项目角色的一次性无工具文本回合。仅复用 `FrontTextDeps` 的受信宿主接口，不读取前台历史、系统段或数据库。角色系统段随 create 传入，输入用 rawMessage 单独发送，非空输出保留原始空白。不重试、不换号，不记录提示词、答复或原生错误。

宿主应提供 `createEngineRunnerFactory` 的 `frontOnly: true`、`actualModelOnly: true`、固定单账号及实时 generation。`authorize(runner)` 必须比较实际 registry.machine 和会话机器、验证 host 位置及授权，不能把逻辑值 local 当真实机器号。每轮独立 UUID 记账，账本分类及工作目录由宿主决定。

## 踩坑

`frontBinding.model` 是打开会话时的绑定，不能替代执行模型。未观察到 sent、实际结果模型缺失或不一致、用量点暴露工具或账号冲突、撤权或换代均拒绝交付。宿主与调用方均能取消，超时覆盖预热和执行；退出前另等运行与 stop，最多 5.5 秒。超时不证明引擎没有受理。

## 关键变更

无工具隔离由引擎 oneshot 打开时落实，不靠角色提示词约束。使用真实运行器配合测试注册中心覆盖 Pi 和 CodeBuddy，不需要 Claude。
