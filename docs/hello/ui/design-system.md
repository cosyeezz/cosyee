---
paths:
  - design/ui-spec.json
  - design/baseline.json
  - web/src/styles/designSpec.test.ts
  - web/src/styles/tokens.css
  - server/src/uiDesign/assets/scripts/spec.mjs
  - server/src/uiDesign/assets/spec/presets/
  - server/scripts/sync-design-preset.mjs
  - web/src/core/theme.ts
  - web/src/ui/designSystem/themePacks.ts
  - web/src/ui/designSystem/DesignPopover.tsx
  - web/src/ui/kit/Dialog.tsx
  - web/src/ui/sidebar/ActionButtons.tsx
  - web/src/ui/sidebar/useDismiss.ts
---

## 概要

- 规范：`design/ui-spec.json` 是唯一来源（角色、阶梯、组件契约、规则），`design/designs/<id>.json` 只填取值，`active.json` 选当前设计。
- 生成物：`spec gen` 用两者刷新 `tokens.css` 标记区（`@spec-gen:start/end`）、`design/ui-spec.md`、`design/gallery.html`；tokens 与 `kitDir` 不参与 lint。生成区整段替换，新变量加进 `designs/<id>.json`（如 `passthrough.dark/light`）再 gen，不要手改生成区。
- 测试拦截：`web/src/styles/designSpec.test.ts` 跑 `spec validate` 与 `spec lint --baseline --max 50`，任一「规则 × 文件」超基线即失败。
- 主题包（Cosyee 自身外观）：`web/src/ui/designSystem/themePacks.ts` 直接打包 `design/ui-spec.json` 与 `design/designs/*.json`，每套含白天与黑夜配色；默认主题包 = `design/active.json`（已在 tokens.css）。设计系统浮层顶部「外观」区选白天 / 黑夜 / 跟随系统与主题包，顶栏不再有外观按钮。非默认主题包用 `html:root` 选择器生成变量，CSS 缓存在 localStorage（`cz-theme-pack`、`cz-theme-pack-css`），`core/theme.ts` 的 installTheme 首帧前注入 `<style id="cz-theme-pack">`，main.tsx 启动后按最新设计数据刷新。试穿期间 `suspendThemePack` 暂停主题包。
- 预设（随安装包分发）：`server/src/uiDesign/assets/spec/presets/cosyee/` 是 `design/` 的逐字副本，`preset.test.ts` 校验一致；改了 `design/` 运行 `node server/scripts/sync-design-preset.mjs`。`spec init` 默认 `--preset cosyee`（项目字段 tokensOut / scan / ignore / kitDir 换成 starter 值，去掉 gallery），`--preset starter` 为通用模板；`/api/design/init` 收 `preset`，面板空状态两个按钮对应两种预设。
- 收紧：单模块先 `spec lint --files <文件…>` 自查；修完跑 `node server/src/uiDesign/assets/scripts/ui.mjs spec baseline`，有增项会拒绝，`--force` 才覆盖。

- 居中弹窗统一用 kit `Dialog`（`web/src/ui/kit/Dialog.tsx`，类 `ui-dialog`，宽 sm 320 / md 400 / lg 520 / xl 820）：右上 ✕、Esc、取消都走 `close()`；`dismiss="outside"` 点外面关，`"form"` 不关；`busy` 时一律不关。`guard` 有值时关闭前把底栏原地换成「继续 / 放弃」询问（再按 Esc = 继续），确认放弃先 `onDiscard` 再 `onClose`；提交成功用 `leave()` 跳过询问。收回动画期间内容冻结（`frozenRef`）。内部用 `useDismiss` 的 `escOnly` 层，处理过的 Esc 会 `preventDefault`，面板里手写的 window 级 Esc 监听要先判断 `e.defaultPrevented`。预览 `?dev=dialogs`。
- 删除确认分两级，都走 `ConfirmActionButton`（`web/src/ui/sidebar/ActionButtons.tsx`）或同款：单条可恢复用按钮旁气泡；批量、不可恢复用居中卡（`card`），红色实底按钮（`variant="danger"` + `is-solid`）写后果和数量。
- `sidebar/Field` 整个是 `<label>`，只放输入框；放按钮组要用 `div.cz-field` + `role="group"`，否则点文字会误触第一个按钮。

## 踩坑

- tokens.css 生成段手加变量（b80f9f7 的 `--dot-error` / `--dot-retry`）而设计 JSON 没加 → `tokens.test.ts` 逐字比对失败、主题包缺变量 → 变量写进 `designs/*.json` 的 passthrough 再 `spec gen`。
- 截图脚本（`server/src/uiDesign/assets/scripts/lib.mjs` 的 `launchBrowser`）每次用全新 `%TEMP%\ui-shot-*` 起无界面 Edge/Chrome。Windows 上 Chromium 发现 `Local State` 没有 `password_manager` 缓存，会用空密码 LogonUser 一次当前账户，失败计入锁定次数，十来张截图就把账户锁 10 分钟（远程桌面弹「已锁定该用户账户」）→ 启动前 `seedLocalState` 写入 `os_password_last_changed`=当前时间，缓存时间不早于密码修改时间就不试登录（实测 `[ADSI]"WinNT://./dane,user"` 的 BadPasswordAttempts：不写 +1、写了不变）。脚本被强制结束时 `close()` 不执行，Edge 和目录残留 → 目录里写 `ui-shot-owner.json`（属主 pid），每次启动 `sweepOrphanProfiles` 杀掉并删除属主已退出、或无属主记录超 1 小时的目录。
- kit `Select` 的选项弹层是 modal 的（开着时 `body` 为 `pointer-events:none`，选项 portal 到 body）：组件内部已用 `useDismiss(open, contentRef, close, { modal: true })` 登记成一层，外层 `useDismiss` 对话框点选项不会被当成「点在外面」。所以在邮件账号弹窗里选「邮箱服务」不再关掉整个弹窗；自己写 document `mousedown` 关闭的容器（如 `DesignSystemPanel`）要按选择器忽略 `[data-radix-popper-content-wrapper]`。

## 关键变更

- 2026-12-02 用户决定：存量违规不集中全量迁移，只靠棘轮基线拦新增；改到哪个模块就顺手迁哪个并收紧基线，每次附前后对比图；不主动排期批量迁移。落地 75c5f68（548 条基线 + 测试棘轮），工具 18fa6d6。
- 2026-12-08 用户决定：设计系统既是内置 ui-design skill 的核心，也是 Cosyee 的主题包；顶栏外观合并进设计系统，Cosyee 这套设计作为默认预设打进安装包供其他机器复用。
- 可排序折叠卡片 `SortableList`（`web/src/ui/kit/SortableList.tsx`，规范组件 `sortable-list`，类 `ui-sortable`）：每项一条长块「拖动把手 · 摘要 · 删除」，点摘要展开编辑内容；把手用 Pointer 事件拖动（`touch-action: none`，移动超 4px 才开始拖，鼠标和触屏都直接拖），聚焦把手后按 ↑↓ 移动；顺序由调用方通过 `onReorder(ids)` 落盘，展开状态在组件内部，`defaultOpenIds` 让初始项和新出现的项自动展开。粗指针下把手和删除按钮至少 `--ctl-md`。用在子代理路线卡片（见 delegate/routes.md），陈列页有示例。
