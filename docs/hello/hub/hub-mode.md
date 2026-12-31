---
paths:
  - web/src/ui/hub/
  - web/src/core/hub.ts
  - web/src/core/hubMode.ts
  - web/src/core/hubModeTitlebarCompat.ts
  - web/src/ui/layout/AppShell.tsx
  - client/src-tauri/src/titlebar.js
  - web/src/ui/hub/task.test.tsx
  - web/src/core/hub.test.ts
  - web/src/core/hubMode.test.ts
---

## 概要

「管家」是默认界面：居中会话流、任务抽屉和主输入。MainApp 通过 `web/src/core/hub.ts` 的 `useHub` 接 `HubShell live`。GET `/api/hub` 读取 `revision/items/flow/workspaces`；仅在管家可见时读取，默认间隔 10 秒，快照换版且有未结问答时在随后 30 秒内按 1 秒间隔只读刷新，收到答复后恢复默认频率，恢复可见、重连立即刷新。同一范围内 GET 与 POST 都按 revision 更新，不覆盖较新快照；切换身份清空并取消请求。本机项目 GET 另带可选 UUID `scope`，提交通过 `x-cosyee-hub-scope` 请求头原样带回。只有 GET 可切换范围，切换后重新比较版本，撤销旧回调与在途写入并重建 HubShell，防止同号任务、草稿或确认跨项目复用。不插入本地任务，不要求 WS 新消息。

普通 Tauri 桌面通过无全局令牌的独立服务提供本机和远程问答，访问范围与普通界面一致，未配置任务宿主不代表问答停用。若 GET 返回 503 且带 `HUB_DISABLED`，本次启动未启用管家，提示可手动进入调试模式并停止定时重试；恢复可见、重连或重新进入时再读取，不自动改投普通会话。其他 503 仍按临时故障重试。

GET 返回 401/403/503 时保留快照和主输入草稿，撤下发送、回复、卡操作并拦截旧回调。切换身份或禁用使旧回调永久失效。仅同版或更高版本且任务 id、流条目 key、工作空间 id 各自唯一，且元素结构（含可选任务详情的子项及各类卡片）校验通过的 GET 恢复可写；普通网络失败提示可能过期，不解除已有只读状态。

### 任务协作界面

机制总图：`docs/architecture/cosyee-fleet-tasks.svg`（同名 png）。描述的是网页接线，不代表服务端执行、验收或合并已验证。展示类型在 `web/src/ui/hub/types.ts`，不作授权依据。

- 对话里的卡（`HubFlow.tsx` 按 `FlowEntry.kind` 分发，外框 `PanelFrame.tsx`）：真实入口不自动匹配开工；`IntentPanel` 手动确认或纠正，`DecidePanel` 逐项选择，`DeliverPanel` 合并 / 继续修改 / 放弃（放弃二次确认）。POST `/api/hub/action` 携带原卡 key 和 clientId；`settled` 收成一行。点击合并不代表已合入。倒计时、推送及路径编辑只留给演示。
- 目标澄清：真实 `route` 由 `RoutePanel.tsx` 展示原文和新建 / 补充提示，`routeChoices` 只取候选 ID 与当前可用工作空间、可补充任务的交集。点选仅发 `pick + target`，不在本地选中；服务端换发不透明 key 并返回 `selected` 后，用户手动 `confirm`，不带目标、不倒计时。`frozen` 只可重试原目标，撤权禁用；`useHub` 提交前按最新快照复核。
- 发给谁：`HubComposer.tsx` → POST `/api/hub/send`，`auto`（有可用工作空间时显示自动识别，否则问答）/ 同任务补充 `task`（含抽屉和卡内回复）/ 已授权工作空间 `new`。受理后清空并回 `auto`。只对 `canReply === true` 且未完成的任务开放补充；目标失效保留原文，不改投问答。
- 同号重试：同一 MainApp 身份内，完整规范签名保留目标、卡 key、选项及原文空白。未明表至多 32 条，400/403/409 单独按签名 SHA-256 摘要保留原号，不存被拒原文，不按条数淘汰。先查两表再限新号；满额仍允许旧号核对，再超时沿用拒绝表原号，不挤掉其他 32 条。成功清对应记录，改目标或成功后再发同文用新号；身份变更清两表。不自动重发，不写浏览器持久存储。
- 任务详情：`HubItem.task` 有值时用 `TaskDetailPanel.tsx`（进度 `StageRail` + `BlockList`、架构 `ModuleMap` + 修订、成员与消息），否则是旧的交付报告。
- 工作空间：真实入口只选未禁用项，不打开 `WorkspaceDialog.tsx`。角色、阶段、状态的显示名集中在 `types.ts` 的 `*_LABEL` / `STAGES`。
- 演示：`?dev=fleet-demo&scene=0..17&speed=1|4&theme=dark|light`。`web/src/dev/fleet-demo.tsx` 是页面，`dev/fleet/data.ts` 是模拟数据，`engine.ts` 是纯函数回放，`scenes.ts` 是 18 个场景脚本。测试：`dev/fleet/scenes.test.ts`、`ui/hub/task.test.tsx`。

### 默认管家与设置调试

- `core/hubMode.ts` 的 `useHubMode` 默认 `hub`，忽略旧 `cz-mode`。仅当前有效身份可从设置进入 `work` 调试，工作台顶栏退出调试。调试状态不持久化，不跨身份。
- 网页移除 `ModeSwitch`，不监听 `cosyee:mode`、不广播 `cosyee:mode-state`。桌面 `titlebar.js` 不再挂切换控件；`core/hubModeTitlebarCompat.ts` 监听旧标题栏并移除 `#hubmode`，不再注入。
- `app/MainApp.tsx` 按身份常驻 `HubShell`；调试时用 `suspended` 隐藏，暂停刷新及抽屉 Esc 监听，保留主输入原文、目标、抽屉与在途写入。退出调试立即补读，不自动重发。
- `DrawerDrafts` 随外壳常驻，按事项 ID 保存抽屉回复。关闭重开、切换事项、旧报告与 task 详情互换均保留；当前事项消失时提示不可用并只读展示草稿。回复受理只清对应事项仍匹配的原文，不改主输入。切换身份、卸载外壳或整页重载清空内存草稿。
- 抽屉：Esc / 点遮罩关闭，<600px 占满宽。

## 踩坑

- 稿里的 28px 大数字不在字号阶梯，改用 `var(--fs-xl)`（同 CollabPanel）。
- 演示页的深浅色只认网址里的 `theme`，截图检查时 `--themes light` 要配 `&theme=light`，否则测到的还是深色。
- 卡片类名含 `card`、`tag` 会被 `spec lint` 的 no-custom-component 判为自造组件，结果卡片用 `cz-hub-result*`。
