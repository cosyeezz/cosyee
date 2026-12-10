---
paths:
  - web/src/ui/composer/draft.ts
  - web/src/core/newDraftId.ts
  - web/src/core/lastSession.ts
---

## 概要

- 输入框草稿按会话存：`web/src/ui/composer/draft.ts`，键 `cosyee.draft.<会话id>`，值含正文与引用卡片，最多保留 50 个会话。
- Composer（`web/src/ui/composer/Composer.tsx`）以 `sessionKey` 为键：正文防抖 300ms 写，引用增删改与切会话立即写；`sessionKey` 变化时先把编辑区写回旧会话，再读新会话草稿。
- MainApp 传 `sessionKey={sel?.id}`。新建会话在发首条消息前也有 id（`draftSel` 预分配，右侧面板据此拉探测进程）。
- 每个工作空间「未发出的新会话 id」记在 `web/src/core/newDraftId.ts`（localStorage `cz-new-draft-ids`，按目录键不区分大小写）：`draftSel` 用 `newDraftId(cwd)` 沿用；`dispatchSend` 在 `isNew` 时 `forgetNewDraftId`，下次新建才分配新 id。
- 分支到「第一条消息之前」且需要预填原文时另起 id，并用 `setNewDraftId` 记成该工作空间的新会话，避免覆盖已有新会话草稿。
- `startInNewSession`（直接在新会话发命令）不沿用记忆 id，否则会把已存草稿载进刚发出的会话输入框。
- 服务端允许同一草稿 id 反复起探测进程（不发消息的 `--session-id` 进程不写会话文件，见 `server/src/claude/manager.ts` `startProbe`）。

## 踩坑

- 新建会话输入了没发，切到别的会话再点「新建」，草稿丢失 → 42dc02f0 改成按会话 id 存草稿后，`draftSel` 每次生成新 uuid，旧草稿成孤儿；刷新后 `lastSession.draft` 恢复也同样换 id → 引入 `newDraftId` 按工作空间沿用未发出的 id。
