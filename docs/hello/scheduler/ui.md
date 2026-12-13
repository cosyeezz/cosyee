---
paths:
  - web/src/ui/tasks/
  - web/src/dev/tasks-panel.tsx
  - web/src/core/api.ts
  - web/src/app/MainApp.tsx
---

## 概要

- **入口**：右上角工具箱「定时任务」（`registry.ts` id `tasks`、图标 `schedule`，`prefs.ts` 的 `ToolboxToolId` 含 `tasks`）；`MainApp.tsx` lazy 加载 `TasksPanel`，`cosyee:tasks` 事件切换开关，打开态经 `cosyee:tasks-state` 和 `useClientToolbox.active` 同步（`clientToolbox.ts` 的依赖数组曾漏掉 `active.tasks`，导致客户端工具箱高亮不刷新，已补上）；客户端兼容层 `client/src-tauri/src/toolbox.js` 的旧工具表也登记了 `tasks`。
- **面板** `web/src/ui/tasks/TasksPanel.tsx`：居中模态（外壳仿 AddressPanel：createPortal + `useAlwaysPresence` + focus trap + `useDismiss`），≤600px 全屏单栏（列表 / 详情切换，详情带返回）。顶部 SegmentedControl 两个页签：
  - **我的任务**：左列表（类型图标、名称、触发描述 + 下次时间、状态点）；右详情（名称 + 状态、立即运行 / 暂停恢复 / 编辑 / 删除（`ConfirmActionButton` 二次确认）、三个关键数字卡：下次运行 / 已运行 / 连续失败、配置摘要 dl、运行记录 `TaskRuns.tsx`：点开按 `runDetail` 拉完整输出，有会话时给「打开会话」）。
  - **系统任务** `SystemJobs.tsx`：四个数字（后台任务 / 运行中 / 最近出错 / 已暂停）+ 按 group 分组清单；同 baseId 的 keyed 实例聚合成「标题 ×N」可展开，组标题取各实例标题的共同前缀（`taskFormat.ts` 纯函数，如「登录态续期 ×3」）；展开后每个实例和单任务一样可立即运行 / 暂停 / 恢复、点开看自己的执行历史（critical/observe 实例同样只读）；单任务点开看最近执行历史；critical 显示锁、observe 显示「未收编 · 强实时」徽标且只读；非 critical 单任务可立即运行 / 暂停，已暂停时只给「恢复」。系统页签可见时每 5s 刷新，`useNow` 每秒刷新倒计时。
- **表单** `TaskForm.tsx`（kit `Dialog` size lg、dismiss form、有改动时 guard）：类型 script / remind / agent 切换字段；触发 间隔 / Cron（预设 Chip + 300ms 防抖调 `cron/preview` 显示后 3 次）/ 单次；判定（agent 只有 report / change，非 agent 没有 report）；停止条件；通知时机与渠道（选「发回会话」才出现会话选择）；更多选项：时段窗口、截止时间、超时、运行机器（本机值 `__local__`，Radix Select 不允许空串）、退避。
  - 智能体路由 `AgentRoutePicker.tsx`：`useSubagents` 取账号，账号类型 → 具体账号 → 模型 → 思考等级；payload `backend=backendForGroup(group)`、`account` 为具体账号 id，model / effort 空表示账号默认；切类型清空 model / effort，claude 不给只读开关（服务端对 claude + readOnly 返回 bad_spec）。
  - 会话选择 `SessionSelect.tsx`：数据来自 MainApp 的 `allSessions`（`TaskSessionOption`），已删除的会话补一项「（会话已不存在）」。
- **数据**：`TasksClient` 接口（list / create / update / remove / pause / resume / runNow / runs / runDetail / cronPreview / internal / internalHistory / internalAction / machines / subscribe）；默认实现走 `api.schedule*`（`web/src/core/api.ts`，前缀 `/api/schedule/`），订阅 WS `schedule.changed` 与 `onReconnect` 重拉。
- **通知**：MainApp 订阅 `schedule.notify`：`channels` 含 `app` 走应用内 notice（按 level 着色）；含 `system` 走浏览器 `Notification`（首次申请权限，点击打开面板）。
- **纯函数** `taskFormat.ts`：状态 / 触发 / 时长文案、`describeCron`、`defaultSpec`、`validateSpec`、`groupJobs` 等。
- **预览页** `?dev=tasks-panel`（`web/src/dev/tasks-panel.tsx`，注入假 client）：参数 `scene=list|empty|error`、`tab=system`、`form=new|edit`、`theme=light`。

## 踩坑

- 面板 scrim 是 z-index 105，kit `Dialog` 的 scrim 是 100：表单会被面板盖住。`TasksPanel.css` 用 `.ui-dialog__scrim:has(.cz-tasks-form) { z-index: 120; }` 抬高（同 MailPanel 做法）。表单打开时面板的 focus trap / dismiss 要停用。
- 表单里 kit `SegmentedControl` 默认撑满字段宽度，用 `.cz-tasks-form .ui-seg { width: fit-content }` 收回。
- `cronPreview` 传给表单要 `useCallback`，否则预览 effect 每次渲染都重跑。
- 截图验收列表项点击：`li > button.cz-tasks-item`，选择器写 `.cz-tasks-list__items > li:nth-child(2) .cz-tasks-item`。
