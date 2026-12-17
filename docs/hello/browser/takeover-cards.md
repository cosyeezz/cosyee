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
- 任务页可能与用户页共享窗口。本机显式调出指定 targetId 时用 `Target.activateTarget` 选中该页。暂停、继续和归属仍以页签为单位。
- POST /api/browser/takeover 和网页「⏸ 接管任务」共用 takeOver，暂停目标、标记 user 并中断运行中的主会话。POST /api/browser/handoff 校验 caller 与归属，默认用当前页，记录 steps 和 by=ai，AI 自行结束本轮。继续用 POST /api/browser/control，确认目标仍存活且暂停代次一致才恢复 ai，卡片变为 done 并唤醒等待，前端成功后再发消息。旧 target、未暂停或重复继续返回 409。
- 人工接管、AI handoff 和经 `POST /api/browser/control`（`owner=user`）发起的暂停都随身份归属表立即落盘。当前界面不提供手动暂停入口，接管与继续由会话卡片发起，浏览器面板只显示暂停状态。服务重启按同一 Chrome 实例的 target 恢复，冷启动也按主会话和身份读取未订阅的 user 卡片。关闭 Chrome 或销毁服务保留待接管卡片，单页关闭或释放时清理。
- 换实例按主会话快照原 target 重绑接管卡片，保留步骤和卡片 id。旧网址清单有未能对应的接管卡片时，重建页保守暂停，用户在面板逐页继续，最后确认后结束遗留卡片。暂停页即使是 about:blank 或未知协议也只重建为 about:blank 占位并保持阻断，不能跳转原地址。部分重建失败会保留剩余快照和接管卡片。最多五页的重建并行发起，每页完成即 claim 并同步保存（逐页可恢复），整批收尾后才释放身份串行队列；乱序回包时以原清单中最靠前的成功页为当前页。无接管证据的旧网址正常恢复。

## 踩坑

- 经 `POST /api/browser/control` 暂停时，归属表写入失败仍在内存阻断 AI。首次暂停先推送当前页的 `cosyee_state` 并更新页签列表，再由接口返回 500。重复暂停同一页仅补写失败的暂停代次，不重复通知。任一次归属表保存成功后重复暂停无需再写。接管卡片、AI handoff 和防抖保存沿用原有错误处理。
- 同网址可以有多张页签，不能靠 URL 猜卡片归属。先重建再判断是否全暂停，等待时让出串行队列，避免阻塞面板操作。暂停页创建失败保留快照供重试。

- 调度器按 `browser.takeover.poll:<profileId>:<targetId>` 每 200ms 做一次轻量探测（只读接管点击标记并检查浮层是否还在），浮层丢失（首次或页面跳转）时才注入完整脚本，浮层停止时注销。点击时间由页面记录，下一次探测读取，约 200ms 内生效。全程不调用 `Runtime.enable`，也不注册 CDP binding，避免新增页面可检测的全局对象。
- 浮层在 AI 操作主会话页签期间常驻，不因 AI 指令停顿或窗口隐藏而消失；`isSessionRunning` 判定回合结束、页签移交/接管/暂停、页签关闭或浏览器关闭时清除。
- 浮层带全屏透明遮罩拦截用户鼠标点击、滚动、触摸与键盘输入，必须点「⏸ 接管任务」才暂停 AI 并移除遮罩；AI 通过中转发 Input.* 前经 `beforeAiInput` 临时关闭遮罩命中（`window.__cosyeeAiPass`），按下/触摸开始/按键按下期间保持放行，直到松开回包后经 `afterAiInput` 立即恢复（普通指令回包即恢复，只有按下没有松开时 1 秒兜底恢复），不影响 AI 自己的点击与按键。`Input.insertText` 直接写入焦点编辑区、不经过遮罩命中，跳过放行切换以省一次往返。
- 切换投屏页会改变当前 CDP 会话。浮层通过 Chrome 自有连接独立附着指定 target，使用一次性 Runtime.evaluate，避免跟随投屏切错页。移交给其他调用方时清除旧浮层。

## 关键变更

- 用户接管需要立即停止当前回合，AI 主动交接则需要正常完成回复。两个入口共享按页暂停机制，只有前者调用 interruptSession。
