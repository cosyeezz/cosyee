---
paths:
  - server/src/hub/frontRecovery.ts
  - server/src/hub/frontRecovery.test.ts
---

## 概要

`new FrontRecovery(inbox, report)` 只处理前台收件。宿主启动恢复和收件提交后调用 `wake()`；并发唤醒共用一轮分页，最多同时对账四个不同原号。返回的 Promise 等待本轮在途请求，不等待未来退避计时。

`FrontInbox.reconcile(id)` 决定发送或查证。unknown、accepted 只查原请求；只有证实未受理且无在途才可回到 pending。未结收件分别再等 1、5、30 秒，每次发送后最多追加三次定时对账；发送预算耗尽且已退回 pending 时直接耗尽，不再计时。异常报告后不影响其他收件。已结记录不再计时。

宿主显式 `await recovery.reconcileExhausted(id)`，不接受外部回调。只领取本实例已耗尽、仍未结的原号，调用 `inbox.inspect` 只查并落库。已有 pending 不发送。未知或失败不投递、不续期，仍未结可再次显式查证。普通 `wake()` 和新来信不触发此入口。总装通过 `reconcileExhaustedFront(id)` 仅向可信宿主转交，不作为 HTTP 或角色工具。`frontText` 不能证明 absent，未知不会触发重发。

同号排队和在途调用合并，所有调用都返回当前整轮屏障（无在途则已完成），未耗尽、已结或不存在也一样；完成不表示本号查过或已结。自动或显式查证仅在本次收到 retry 时将原号单独放回就绪队列，不回退游标。重发共用四路、停止屏障，未结重新按 1、5、30 秒查证。再次 absent 返回 blocked，直接耗尽，不再自动发送。

## 踩坑

- 依赖收件 seq 单调且不复用。分页游标不会因新来信回退。重试耗尽后保留原记录，不再自动查证；重新创建恢复器从持久记录重新对账，但发送预算不重置。
- 关闭时先停止入口，调用 `stop()` 禁止新请求并清理计时，等在途回执落库后才能关闭收件箱。端口若一直不返回，宿主需要解除外部等待，不能提前关闭数据库。
