---
paths:
  - web/src/ui/flow/toolIcon.ts
  - web/src/ui/icons/Icon.tsx
  - web/src/ui/icons/BrandIcon.tsx
  - web/src/ui/icons/ServerActionIcon.tsx
  - web/src/ui/flow/StatusIcons.tsx
  - web/src/ui/kit/SessionAvatar.tsx
  - web/src/ui/kit/SessionAvatar.css
  - web/src/ui/kit/portraits/
  - web/src/ui/flow/toolIcon.test.ts
  - web/src/dev/tool-icons.tsx
  - web/src/ui/preview/ToolPage.tsx
  - icons/icons.js
  - web/src/ui/flow/status.css
---

## 概要

- 选图标：`toolIconName(name, isError)` 纯函数，会话流 `Steps.tsx:188` 调用、`ToolPage.tsx:183` 复用。优先级：`isError` → `tool-fail`；`isCosyeeTool`（`mcp__cosyee__` 前缀）→ `tool-agent`；其余 `mcp__` → `tool-mcp`；再查 `BY_NAME`，命中返回对应 `IconName`，否则兜底 `tool-generic`。查表用 `hasOwnProperty`，避免 `toString` 等原型名误命中。
- `Icon` 查找顺序（`Icon.tsx:790-815`）：设计稿 `hasDesign(name)` 命中 `@icons/icons.js`（仓库根 `icons/icons.js`）→ `DesignIcon`（设计稿 SVG，按 `(name, size, running)` 用 `useMemo` 缓存；`chevron` 的 `open` 单独切 `is-open` 保留旋转过渡；样式 `@icons/icons.css`）→ `SIMPLE_24[name]`（24×24 画布、描边 2，目前仅 `folder-lock`）→ `SIMPLE[name]`（16×16 画布、描边 1.4）→ 占位 `icon-placeholder`（圆角方框 + 名字前两字符）。
- 新增图标：改 `Icon.tsx` 的 `IconName` 联合类型并加图形（设计稿放 `icons/icons.js`，或放进 `Icon.tsx` 的 `SIMPLE_24` / `SIMPLE`）；在 `toolIcon.ts` 的 `BY_NAME` 加工具名映射；补 `toolIcon.test.ts` 用例与 `dev/tool-icons.tsx` 预览分组。只复用已有图标则仅动 `toolIcon.ts`。
- 品牌图标 `BrandIcon`（`icons/BrandIcon.tsx`）：`BrandKind = claude | api | kiro | agy | codex | codebuddy | dsh | pi`，props `{ kind, size = 14 }`；彩色品牌放 `icons/brand/*.svg`（`agy` 对应 `antigravity.svg`）用 `<img>` 并带 `data-brand`，`api`（Anthropic）与 `codex` 内联单色 SVG 跟随 `currentColor`，均 `aria-hidden`；用于账号、模型路由、子代理、额度等。
- 服务器动作图标 `ServerActionIcon`（`icons/ServerActionIcon.tsx`）：Phosphor Icons Regular（MIT），`name = remote | android | send | more`，256 网格 `fill="currentColor"`，默认 16px，用于 `servers/ServerMenu.tsx`。
- 动效状态图标 `StatusIcons`（`flow/StatusIcons.tsx`）：`OrbitIcon`（星轨 / 理解中）、`AgentIcon`（子代理机器人）、`SkillIcon`、`McpIcon`、`WaitingIcon`、`DoneIcon`、`ErrorIcon`、`StoppedIcon`、`TalkIcon`、`DecisionIcon`，默认 16 或 20px；渐变 / 滤镜 id 经 `useId` 去除非字母数字后拼接，支持同页多实例；颜色取 `@icons/icons.css` 的 `--tk-*`，样式与动效在 `flow/status.css`（含 `data-motion="reduce"` 降级）；`TurnView` 用 Orbit / Waiting / Done / Error / Stopped，`SessionDock` 用 Agent / Decision / Mcp / Skill / Talk。
- 会话类型头像 `SessionAvatar`（`kit/SessionAvatar.tsx`，`kit/index.ts` 导出）：named export，props `engine?: SessionSummary['engine']`、`dot: SessionDot | null`、`compact?: boolean`、`seed?: string`；根是 `<span class="ui-avatar ui-session-avatar ...">`（`role="img"`、`aria-label="引擎，状态"`、`data-engine="claude|agy|pi|codex"`、`data-state="idle|attention|waiting|running|error|retry|unread"`），多个直接子 SVG 用 grid 同格叠放，第一层永远是 `<svg class="portrait" width={size} height={size}>`，所有层都显式带相同 `width`/`height`；四套原稿在 `kit/portraits/*.svg`，表情与状态角标内联，常规 28px / `compact`（`is-compact`）22px；CSS 动画作用在各 SVG 根上，由 grid 叠放避免对内部 SVG 元素做动画导致逐帧重排；样式与动效在 `kit/SessionAvatar.css`。由 `SessionRow` / `PinnedRail` 复用，状态语义与回退见 [status-dots](../sessions/status-dots.md)。

## 踩坑

- 24 网格图形放 `SIMPLE_24`，16 网格放 `SIMPLE`：放错会按另一套 `viewBox` 与描边宽度渲染，出现缩放或裁切。
- `StatusIcons` 的渐变 / 滤镜 id 写死会在同页多实例时冲突，必须经 `useId` 生成；改色只走 `--tk-*` 变量，不改组件内字面量。
- 会话头像动画只挂各 SVG 根层，根 `<span>` 用 grid 把多层 SVG 叠在同一格，每层显式给 `width`/`height`；不要对内部 SVG 子元素做逐帧动画，否则多行逐帧布局会重排。

## 关键变更

- `7b11bca` 把工具图标从各处各自兜底收拢为单一映射：19 个内置工具新增线条图标，`ToolPage.tsx` 删掉自带的 `toolIconName`，改为复用会话流这套，两端图标从此一致。
