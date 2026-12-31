---
paths:
  - web/src/ui/manage/ManageDialog.tsx
  - web/src/ui/manage/ManagePanel.tsx
  - web/src/ui/manage/shell.tsx
  - web/src/ui/manage/shell.css
  - web/src/ui/manage/open.ts
  - web/src/ui/manage/UserPage.tsx
  - web/src/ui/manage/githubApi.ts
  - web/src/ui/manage/NodesPage.tsx
  - web/src/ui/manage/linesApi.ts
  - web/src/ui/manage/VmPage.tsx
  - web/src/ui/manage/vmApi.ts
  - web/src/ui/manage/ModelsPage.tsx
  - web/src/ui/manage/UsagePage.tsx
  - web/src/ui/sidebar/useDismiss.ts
  - server/src/egress/lines.ts
  - server/src/egress/lineStore.ts
  - server/src/egress/region.ts
---

## 概要

- 前后端契约在 `docs/architecture/manage-center.md`，改接口或规则先改它。
- 外壳在 `shell.tsx`：`MANAGE_TABS` 固定六个页签（用户、代理节点、虚拟机、模型配置、账号、用量），`PageHead` 是等高页头，二级内容传 `onBack` 出现返回，`ListDetail` + `ListItem` 是列表加详情两栏。新页面用这几件，不自造页头和列表。
- 打开入口只有 `open.ts` 的 `openManage(target)`；会话里的授权事件和 `?add=kiro` 也转到这里。
- 外框尺寸只由视口决定，滚动发生在栏内；加载、切页、空状态都不能改变外框。
- 选中态只用底色和字重，不画边线。
- 弹层分级靠 `useDismiss` 的层栈：弹层打开时入栈，Esc 和点外面只作用于最上层。管理弹窗内新增浮层必须用 kit 的 `Dialog`、菜单组件或 `useDismiss`，自己监听 Esc 会连带关掉整个管理弹窗。页内返回键要带 `data-manage-back`，外框的 Esc、遮罩和关闭按钮会先触发当前可见的那个。焦点由 `DialogFocusScope` 归还；窄屏进出列表详情的焦点由 `ListDetail` 处理。退出行为用 `web/scripts/manage-browser.cjs` 在 `?dev=manage` 预览页回归。
- 线路全局一份，由 `lines.ts` / `lineStore.ts` 管理，接口 `/api/engine/lines`；虚拟机拓扑接口不再接受节点和订阅的增删。国家先按节点名识别（`region.ts`），再用运行中的虚拟机实测覆盖；不为实测启动虚拟机。
- 虚拟机页的「拓扑」只读展示线路，账号的位置和线路在登录时选定，之后固定。原线路已删除或订阅已过期时，重新登录可在同一台虚拟机里另选。到期时正式和临时登录出口都断网，提示「线路已过期」；续期后刷新订阅可恢复原线路。
- 打开虚拟机终端只允许本机请求，未运行时报错，不自动启动。

## 踩坑

- 点菜单项时整个弹窗被关：Radix 菜单在 pointerdown 就出栈，随后的 mousedown 会被当成点在外面 → `useDismiss` 用按下那一刻的层栈快照判断，不要改成实时读取。
- 展示组和按标签共享映射没有管理入口，单账号映射仍可编辑；既有组映射的优先级见 [模型与别名](model-map.md)。
- 删除在用线路默认拒绝并列出占用账号；强制删除后这些账号不可联网，不会改走直连或别的线路。

## 相关

- 账号卡、菜单与改名 → quota-panel.md
- 登录信息存放与引擎接入 → guest-credentials.md
- 拓扑图与隔离 → ../engine/topology.md
