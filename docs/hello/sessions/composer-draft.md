---
paths:
  - web/src/ui/composer/draft.ts
  - web/src/ui/composer/Composer.tsx
  - web/src/app/rejectedSends.ts
  - web/src/app/MainApp.tsx
  - web/src/core/promptReply.ts
  - web/src/core/newDraftId.ts
  - web/src/core/lastSession.ts
---

## 概要

- 输入框草稿按会话存：`web/src/ui/composer/draft.ts`，键 `cosyee.draft.<会话id>`，值含正文与引用卡片，不按条数淘汰，也不在每次保存时扫描整个存储。配额不足时仅在本页保留，刷新前应另存。
- 待确认发送按会话和消息编号保存，不与恢复原文共用容量。引擎接收事件、重放、撤回成功或单发给原连接的 `send.settled` 释放记录；断线只保留 Socket 尚未发出的请求。只有明确拒发恢复原文，按应答顺序追加。同目录新草稿已换编号时，首条拒发退回现有草稿。
- 撤回、回退、失效回复和拒发按已提交的输入框编号恢复，未打开的直接写到所属草稿。组字或禁用时暂存，解除后进输入框，切走则进原草稿。
- Composer 以 `sessionKey` 为键：正文防抖 300ms 写，引用增删改立即写。切会话、关闭阶段面板、最大化或卸载时在布局清理中补存未写的正文、已插入的附件和引用，不重写已发送的内容；别处更新过草稿时保留新版并合入未保存文字。只有提交后的渲染能改变输入框所属会话，暂停渲染时仍能向原会话提交。
- 添加文件从打开选择器时绑定会话。本机选择、桌面或网页路径解析迟到时，将路径引用追加到原草稿，保留已有正文和引用，不聚焦新输入框。
- 听写从点击时绑定会话和上下文，切走后不把中间识别写到新编辑区。最终文字按原识别段替换原草稿里的中间结果，附件按一个编辑字符计，不改当前选区。
- 回退每会话同时只允许一个在途，成功按原行为替换正文，失败不改草稿。回复允许并行，批准成功才切 auto。回退和回复都核对会话、请求和目标编号，错误回执不消费，重复回执不生效。
- MainApp 传 `sessionKey={sel?.id}`。新建会话在发首条消息前也有 id（`draftSel` 预分配，右侧面板据此拉探测进程）。
- 每个工作空间「未发出的新会话 id」记在 `web/src/core/newDraftId.ts`（localStorage `cz-new-draft-ids`，按目录键不区分大小写）：`draftSel` 用 `newDraftId(cwd)` 沿用；`dispatchSend` 在 `isNew` 时 `forgetNewDraftId`，下次新建才分配新 id。
- 分支到「第一条消息之前」且需要预填原文时另起 id，并用 `setNewDraftId` 记成该工作空间的新会话，避免覆盖已有新会话草稿。
- `startInNewSession`（直接在新会话发命令）不沿用记忆 id，否则会把已存草稿载进刚发出的会话输入框。
- 服务端允许同一草稿 id 反复起探测进程（不发消息的 `--session-id` 进程不写会话文件，见 `server/src/claude/manager.ts` `startProbe`）。

## 踩坑

- 新建会话输入了没发，切到别的会话再点「新建」，草稿丢失 → 42dc02f0 改成按会话 id 存草稿后，`draftSel` 每次生成新 uuid，旧草稿成孤儿；刷新后 `lastSession.draft` 恢复也同样换 id → 引入 `newDraftId` 按工作空间沿用未发出的 id。
