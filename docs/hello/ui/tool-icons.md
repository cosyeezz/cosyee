---
paths:
  - .agents/skills/draw-character-avatar/
  - .claude/skills/draw-character-avatar/
  - web/src/ui/flow/toolIcon.ts
  - web/src/ui/icons/Icon.tsx
  - web/src/ui/icons/BrandIcon.tsx
  - web/src/ui/icons/ServiceIcon.tsx
  - web/src/ui/icons/serviceNames.ts
  - web/src/ui/icons/brand/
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

- 隐私区的账号、动态码、内置浏览器和邮件共用 `ServiceIcon`。站点按 `serviceNames.ts` 中的主机和子域名匹配，动态码可按签发方识别，邮箱只取邮箱域名。保留自定义显示名。未知站点用通用图标，不从账号、网址路径或发件人昵称猜站点，不请求外部图标。图标只用于展示，登录绑定仍由服务端判断。
- 增加服务时同步更新服务名和别名、图标及匹配测试。优先复用 BrandIcon 或本地 SVG，单色图标跟随文字颜色，在深浅主题分别检查列表和详情。

- 绘制或复查角色头像时使用项目级 [draw-character-avatar](../../../.agents/skills/draw-character-avatar/SKILL.md)。[离线复查页](../../../.agents/skills/draw-character-avatar/review.html) 支持镜像、灰度、亮暗小图和八项自评。示例只用于选型，正式头像由 `SessionAvatar` 和 `SessionPortrait` 共用同一套素材。更新技能时同步 `.agents/skills` 和 `.claude/skills` 两份内容。

- 选图标：`toolIconName(name, isError)` 纯函数，会话流 `Steps.tsx:188` 调用、`ToolPage.tsx:183` 复用。优先级：`isError` → `tool-fail`；`isCosyeeTool`（`mcp__cosyee__` 前缀）→ `tool-agent`；其余 `mcp__` → `tool-mcp`；再查 `BY_NAME`，命中返回对应 `IconName`，否则兜底 `tool-generic`。查表用 `hasOwnProperty`，避免 `toString` 等原型名误命中。
- `Icon` 查找顺序（`Icon.tsx:790-815`）：设计稿 `hasDesign(name)` 命中 `@icons/icons.js`（仓库根 `icons/icons.js`）→ `DesignIcon`（设计稿 SVG，按 `(name, size, running)` 用 `useMemo` 缓存；`chevron` 的 `open` 单独切 `is-open` 保留旋转过渡；样式 `@icons/icons.css`）→ `SIMPLE_24[name]`（24×24 画布、描边 2，目前仅 `folder-lock`）→ `SIMPLE[name]`（16×16 画布、描边 1.4）→ 占位 `icon-placeholder`（圆角方框 + 名字前两字符）。
- 新增图标：改 `Icon.tsx` 的 `IconName` 联合类型并加图形（设计稿放 `icons/icons.js`，或放进 `Icon.tsx` 的 `SIMPLE_24` / `SIMPLE`）；在 `toolIcon.ts` 的 `BY_NAME` 加工具名映射；补 `toolIcon.test.ts` 用例与 `dev/tool-icons.tsx` 预览分组。只复用已有图标则仅动 `toolIcon.ts`。
- 品牌图标 `BrandIcon`（`icons/BrandIcon.tsx`）：`BrandKind = AccountKind`，会话费用与账本通过 `sourceBrand` 读取引擎图标别名（Kiro CLI → Kiro），props `{ kind, size = 14 }`；彩色品牌放 `icons/brand/*.svg`（`agy` 对应 `antigravity.svg`）用 `<img>` 并带 `data-brand`，`api`（Anthropic）与 `codex` 内联单色 SVG 跟随 `currentColor`，均 `aria-hidden`；用于账号、模型路由、子代理、额度等。
- 服务器动作图标 `ServerActionIcon`（`icons/ServerActionIcon.tsx`）：Phosphor Icons Regular（MIT），`name = remote | android | send | more`，256 网格 `fill="currentColor"`，默认 16px，用于 `servers/ServerMenu.tsx`。
- 动效状态图标 `StatusIcons`（`flow/StatusIcons.tsx`）：`OrbitIcon`（星轨 / 理解中）、`AgentIcon`（子代理机器人）、`SkillIcon`、`McpIcon`、`WaitingIcon`、`DoneIcon`、`ErrorIcon`、`StoppedIcon`、`TalkIcon`、`DecisionIcon`，默认 16 或 20px；渐变 / 滤镜 id 经 `useId` 去除非字母数字后拼接，支持同页多实例；颜色取 `@icons/icons.css` 的 `--tk-*`，样式与动效在 `flow/status.css`（含 `data-motion="reduce"` 降级）；`TurnView` 用 Orbit / Waiting / Done / Error / Stopped，`SessionDock` 用 Agent / Decision / Mcp / Skill / Talk。
- 会话类型头像 `SessionAvatar`（`kit/SessionAvatar.tsx`，`kit/index.ts` 导出）：named export，props `engine?: DelegateBackendId`、`dot: SessionDot | null`、`compact?: boolean`、`seed?: string`；根是 `<span class="ui-avatar ui-session-avatar ...">`（`role="img"`、`aria-label="引擎，状态"`、`data-engine="claude|agy|pi|codex|kirocli|codebuddy|dsh"`、`data-state="idle|attention|waiting|running|error|retry|unread"`），首个子元素是 `<img class="portrait" width={size} height={size}>`，非空闲态再叠 `.corner`（内含 `img.signal`，running 另有两个 `img.beat`）；七个引擎 × 七种状态立绘在 `kit/portraits/<引擎>/<状态>.svg`，共用角标在 `kit/portraits/mark/`，通过 `import.meta.glob(..., { eager: true, query: '?url', import: 'default' })` 按 URL 用 `<img>` 加载（SVG 含渐变/裁剪 id，不内联）；常规 28px / `compact`（`is-compact`）22px；动画只作用在 `<img>` 的 `transform` 上，避免对 SVG 内部元素做动画导致逐帧重排；样式与动效在 `kit/SessionAvatar.css`，未知引擎回退 Claude。由 `SessionRow` / `PinnedRail` 复用，状态语义见 [status-dots](../sessions/status-dots.md)。

- `SessionPortrait`（同文件和 kit 入口导出）供聊天标题与会话详情卡使用。传 `engine?: DelegateBackendId` 和 `size: number`，与 `SessionAvatar` 共用 `ENGINE_LABEL`、`avatarEngine` 和素材 URL。仅渲染 `img.ui-session-portrait`，按实际宽高加载 `<引擎>/idle.svg`。用 `alt=""`、`aria-hidden="true"`、`draggable={false}` 标作装饰，不传状态，不加角标、动效或焦点。
- 两处人物和侧栏头像都跟随应用主题。`core/theme.ts` 在根节点设置 `data-theme`，`styles/tokens.css` 据此设置 `color-scheme`。Codex 七态 SVG 内的 `prefers-color-scheme: dark` 通过 `<img>` 继承配色，只调整深色发色。切换主题复用原 URL，无需组件另设监听或复制资源。
- 等待角标 `kit/portraits/mark/waiting.svg` 共用于各引擎。底块、描边和沙漏内短线用鲜紫 `#8c57e6`，沙漏用白色 `#fff`。减弱动效时保留静态图案。

## 踩坑

- 24 网格图形放 `SIMPLE_24`，16 网格放 `SIMPLE`：放错会按另一套 `viewBox` 与描边宽度渲染，出现缩放或裁切。
- `StatusIcons` 的渐变 / 滤镜 id 写死会在同页多实例时冲突，必须经 `useId` 生成；改色只走 `--tk-*` 变量，不改组件内字面量。
- 会话头像用 `<img>` 加载立绘和角标，动画只动 `<img>` 的 `transform`，不要内联 SVG 或对内部 SVG 子元素做逐帧动画，否则多行逐帧布局会重排；立绘显式给 `width`/`height`，角标容器 `.corner` 保留 `grid-template: 100% / 100%` 的正方形外框，避免旋转时角标偏移。

## 关键变更

- `7b11bca` 把工具图标从各处各自兜底收拢为单一映射：19 个内置工具新增线条图标，`ToolPage.tsx` 删掉自带的 `toolIconName`，改为复用会话流这套，两端图标从此一致。
