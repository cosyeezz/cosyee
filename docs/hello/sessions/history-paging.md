---
paths:
  - web/src/core/reducer/history.ts
  - web/src/core/reducer/delegate.ts
  - web/src/app/useSessionStream.ts
  - web/src/core/historyCache.ts
---

## 概要

- 会话历史按轮分页：首页 `HISTORY_PAGE_TURNS` 轮，向上翻页 `useSessionStream.fetchOlder` → `prependHistory`（`reducer/history.ts` 的 `prependFromHistory`）把更早一页拼到前面。
- 后台委派的最终状态只来自两处：完成 / 停止通知（`processEntries` 里 `noteDelegate` → `settleFromNotification`）和服务端任务快照（`applyDelegates`，快照只保留最近 50 个任务）。
- 每页解析时把本页通知收进 `DelegateNoteAt[]`（`buildFromHistory` 的 `notesOut`），会话流状态 `cur.delegateNotes` 累积已加载页的通知，并随 `historyCache` 一起缓存。
- 翻页时 `prependFromHistory(conv, older, startTurn, newerNotes, notesOut)` 先用已加载页的通知落定更早一页里的委派，再 `applyJobs()` 用任务快照兜底。

## 踩坑

- 子代理视图一直显示「进行中」、用时持续上涨（看起来像子代理跑了 1 小时以上）→ 委派调用在更早一页、完成通知在后面的页（中途 /compact 或用户续问后才完成），翻页只用本页条目构建，后台委派停在 running；翻页后也没重放任务快照 → 通知随页累积、翻页时重放，并在翻页后 applyJobs。
- 自我优化面板「看不到长任务」：长任务上报正常（`DelegateJobs.reportLongRun`，阈值 `monitor.longJobMs` 默认 20 分钟），优化后被转入「观察中」标签，不在「待处理」里。
