---
paths:
  - server/src/browser/cards
  - server/src/browser/takeoverOverlay.ts
  - server/src/browser/ownership.ts
  - server/src/browser/manager.ts
  - server/src/browser/manager.children.test.ts
  - server/src/browser/relay.ts
  - server/src/browser/cli.ts
  - server/src/browser/skill.ts
  - server/src/browser/skill.test.ts
  - server/src/browser/assets/SKILL.md
  - server/src/social/assets/SKILL.md
  - server/src/social/assets/references/linuxdo.md
  - server/src/social/assets/references/youtube.md
  - server/src/claude/manager.ts
  - server/src/http.ts
  - server/src/server.ts
  - shared/src/protocol.ts
  - web/src/ui/flow/BrowserCard
---

## 概要

- BrowserSession.onRelayCommand 过滤初始化噪声后，只记录归属主会话的页签。Manager.currentTurnUserId 从 runner.snapshot() 首条 cosyee_user 取 id。BrowserCardStore 按会话、回合和页签合并，缺少回合 id 时用首次操作时间生成 id。每会话最多 200 张，合并写入 dataHome()/browser-cards/<sessionId>.json，临时文件原子替换。
- 订阅时在 delegates 后发送 browser_cards 完整快照，变化时重新推送：`touch` 只在 title/url/state/turnUserId/profile 变化时推送（仅 updatedAt 变化只落盘），推送按会话 250ms trailing 合并，`flush()` 同步发出。前端 `BrowserCardsProvider` 按轮结构签名（轮 id + 各段 userId/startedAt）memo 分组，流式 token 不重算。GET /api/sessions/:id/browser-cards 可补拉。回合结束只把 ai 改为 done，仍待用户完成的步骤跨回合保留。
- POST /api/browser/takeover 和网页「⏸ 接管任务」共用 takeOver，暂停目标、标记 user 并中断运行中的主会话。POST /api/browser/handoff 校验 caller 与归属，默认用当前页，记录 steps 和 by=ai，AI 自行结束本轮。继续用 POST /api/browser/control，确认目标仍存活且暂停代次一致才恢复 ai，卡片变为 done 并唤醒等待，前端成功后再发消息。旧 target、未暂停或重复继续返回 409。
- 人工接管、AI handoff 和经 `POST /api/browser/control`（`owner=user`）发起的暂停都随身份归属表立即落盘。当前界面不提供手动暂停入口，接管与继续由会话卡片发起，浏览器面板只显示暂停状态。服务重启按同一 Chrome 实例的 target 恢复，冷启动也按主会话和身份读取未订阅的 user 卡片。关闭 Chrome 或销毁服务保留待接管卡片，单页关闭或释放时清理。
- 换实例按主会话快照原 target 重绑接管卡片，保留步骤和卡片 id。旧网址清单有未能对应的接管卡片时，重建页保守暂停，用户在面板逐页继续，最后确认后结束遗留卡片。暂停页即使是 about:blank 或未知协议也只重建为 about:blank 占位并保持阻断，不能跳转原地址。部分重建失败会保留剩余快照和接管卡片。最多五页的重建并行发起，每页完成即 claim 并同步保存（逐页可恢复），整批收尾后才释放身份串行队列；乱序回包时以原清单中最靠前的成功页为当前页。无接管证据的旧网址正常恢复。

## 踩坑

- 经 `POST /api/browser/control` 暂停时，归属表写入失败仍在内存阻断 AI。首次暂停先推送当前页的 `cosyee_state` 并更新页签列表，再由接口返回 500。重复暂停同一页仅补写失败的暂停代次，不重复通知。任一次归属表保存成功后重复暂停无需再写。接管卡片、AI handoff 和防抖保存沿用原有错误处理。
- 同网址可以有多张页签，不能靠 URL 猜卡片归属。先重建再判断是否全暂停，等待时让出串行队列，避免阻塞面板操作。暂停页创建失败保留快照供重试。

- 调度器按 `browser.takeover.poll:<profileId>:<targetId>` 每 500ms 轮询，浮层停止时注销。轮询时刻可能比点击晚半秒。网页写入点击时间，服务端比较同页签最近的 AI mousePressed，600ms 内忽略。浮层每秒最多刷新一次，约 4 秒无刷新自行淡出。
- 浮层只在用户看得到时创建/刷新：有可见 full 观众，或本机 Chrome `display()` 为 front/normal；否则只更新卡片，已有浮层约 4 秒无 ping 自行过期。
- 切换投屏页会改变当前 CDP 会话。浮层通过 Chrome 自有连接独立附着指定 target，使用一次性 Runtime.evaluate，避免跟随投屏切错页。移交给其他调用方时清除旧浮层。

## 关键变更

- 用户接管需要立即停止当前回合，AI 主动交接则需要正常完成回复。两个入口共享按页暂停机制，只有前者调用 interruptSession。
