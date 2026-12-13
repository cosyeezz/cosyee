# 扩展弹窗与配对页

- 入口：`chrome-extension/src/popup/{Popup,BookmarksSection}.tsx`（工具栏弹窗，380 宽、最高 600）、`chrome-extension/src/pair/Pair.tsx`（options_page，配对、页面读取权限、调试门槛）。都只通过 `src/lib/messages.ts` 的 `send()` 调后台，不直接请求服务端。
- 外观：`src/ui/kit.ts` 直接引用 `web/src/styles/tokens.css`、`web/src/ui/kit` 组件和 `Icon`，跟随系统深浅色（`applyTheme` 设 `data-theme`，并装 `installInputModality` 只在键盘导航时显示焦点）。esbuild 的 `@icons` 别名在 `build.mjs`。
- 弹窗结构：连接状态 + 范围选择（有其他可见 Chrome 用户才出现）→ 未运行/未配对/保险箱未启用提示 → 搜索 + AI 搜索 → 统计三格（开着=待归档列表、已归档、本周新增，点击切换列表）→ 24 小时内将归档提示 → 列表 → 书签整理折叠区（预览确认、大量降级警告、撤销、导出备份 JSON、重复网址）。展开折叠区会清角标并滚到可见处。
- 错误码转文案在 `src/ui/format.ts` 的 `errorText`。
- 截图预览：`node chrome-extension/build.mjs --preview` 产出 `chrome-extension/dist-preview/`（已 gitignore），用 `src/dev/mock.ts` 模拟后台；起静态服务后访问 `/?scene=ready|empty|preview|pause|offline|vault|unpaired|unpaired-email|debug` 看弹窗，加 `&page=pair` 看配对页。
