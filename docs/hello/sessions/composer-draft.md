---
paths:
  - web/src/ui/composer/draft.ts
  - web/src/ui/composer/draftWrites.ts
  - web/src/ui/composer/dictationRange.ts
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
- MainApp 的 `DraftWrites.write` 统一接收撤回、回退、失效回复、拒发、分支预填、听写和文件结果。按编号写当前已提交的编辑器，阶段最大化换实例也一样；组字或禁用时暂存，解除后写入，切走则在补存后写原草稿。分支只预填无正文且无引用的空稿。永久删除只在发起删除的页面阻止迟到回执和卸载补存，断线不清，其他浏览器页面不拦。
- Composer 以 `sessionKey` 为键：正文防抖 300ms 写，引用增删改立即写。切会话、关闭阶段面板、最大化或卸载时在布局清理中补存未写的正文、已插入的附件和引用，不重写已发送的内容；别处更新过草稿时保留新版并合入未保存文字。只有提交后的渲染能改变输入框所属会话，暂停渲染时仍能向原会话提交。
- 选文件、路径解析、上传和听写从发起时绑定会话。禁用只锁入口，不卸载已打开的文件框。`DraftWrites` 按编号保管在途上传、进度和发送门禁；阶段换实例时在稿尾接手占位，不保留原光标位置。组字或禁用期间不改编辑区，解除后显示占位或完成结果。删除占位只丢弃结果，不中止请求；请求结束前仍禁止发送。粘贴多图整组成功才插入，失败只在挂载的编辑器提示。无编号时仅本输入框首发可认领新编号，登记和待存正文同步转到正式编号，同批输入与未显示的听写都归下一稿；主动切走则提示无可写会话。
- `DictationRange` 按 beforeinput 目标范围或 DOM 选区移动识别段。`scanDictation` 统一换算正文和选区：正式附件占一格，在途占位不占格，完成时按占位处插入正式附件。段内插入的分隔空格仍属于用户编辑。段首插入平移，段尾插入不动；没有目标范围时按编辑后光标和前后正文推算替换区间；后缀不符或没有光标时按首尾差异取可能区间的并集。仅派发 input 且正文完全相同时无法识别重输，错位光标若碰巧匹配后缀也不能可靠定位。段内编辑（含选中重输同字）后保留用户改字，只续上识别增量，旧前缀不符则接整段。切走后不逐帧写后台草稿，只记最后一次识别；最终结果为空时用最后识别到的文字写回，不动前台选区。已有识别文字时发送会结束听写；尚无文字则跟随下一稿。录音中卸载会中止，已停录的流式结果和整段兜底继续写回。
- 回退每会话同时只允许一个在途，成功按原行为替换正文，失败不改草稿。回复允许并行，批准成功才切 auto。回退和回复都核对会话、请求和目标编号，错误回执不消费，重复回执不生效。
- MainApp 传 `sessionKey={sel?.id}`。新建会话在发首条消息前也有 id（`draftSel` 预分配，右侧面板据此拉探测进程）。
- 每个工作空间「未发出的新会话 id」记在 `web/src/core/newDraftId.ts`（localStorage `cz-new-draft-ids`，按目录键不区分大小写）：`draftSel` 用 `newDraftId(cwd)` 沿用；`dispatchSend` 在 `isNew` 时 `forgetNewDraftId`，下次新建才分配新 id。
- 分支到「第一条消息之前」且需要预填原文时另起 id，并用 `setNewDraftId` 记成该工作空间的新会话，避免覆盖已有新会话草稿。
- `startInNewSession`（直接在新会话发命令）不沿用记忆 id，否则会把已存草稿载进刚发出的会话输入框。
- 服务端允许同一草稿 id 反复起探测进程（不发消息的 `--session-id` 进程不写会话文件，见 `server/src/claude/manager.ts` `startProbe`）。

## 踩坑

- 新建会话输入了没发，切到别的会话再点「新建」，草稿丢失 → 42dc02f0 改成按会话 id 存草稿后，`draftSel` 每次生成新 uuid，旧草稿成孤儿；刷新后 `lastSession.draft` 恢复也同样换 id → 引入 `newDraftId` 按工作空间沿用未发出的 id。
