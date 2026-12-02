---
name: {{SKILL_NAME}}
description: 设计、实现、打磨网页或桌面应用界面与交互动效时使用：新做或改版页面/组件、调样式与布局、修溢出和对齐、做选中/展开/悬停/拖拽/加载等动效、用户说「丑」「不精致」「动画不对」「布局乱」时。带截图、录帧、前后对比、逐帧采样的验收闭环。不用于纯后端逻辑、只改文案不动样式、或与界面无关的前端重构。
---

# 界面设计与动效

凡改界面，交付时都要附**前后对比图或总览图**。脚本命令（绝对路径，原样调用）：

```bash
{{UI}} shot <url> <outPrefix> [--widths 1280,760] [--height 900] [--themes dark,light] [--theme-js <js>] [--states "n=act;;..."] [--pre <act>] [--sel <css>] [--clip <expr>] [--pad <px>] [--sheet[=bool]] [--check|--overflow] [--full] [--wait 1500] [--reduce]
{{UI}} check <url> [--widths 1280,760] [--height 900] [--themes dark,light] [--theme-js <js>] [--states "n=act;;..."] [--pre <act>] [--wait 1500] [--reduce]
{{UI}} rec <url> <outPrefix> [--act <act> | --scenario n=act ...] [--sel <css>] [--pad 16] [--frames 9] [--ms 1000] [--ghost] [--spec "duration=a-b,overshoot<=n,scale<=n,settle<=n"]
{{UI}} compare <before.png> <after.png> <out.png> [--labels before,after] [--stack h|v]
{{UI}} diff <baseDir> <curDir> <outPrefix> [--threshold 0.005]
{{UI}} probe <url> --act <act> --sel <css> [--props transform,opacity,rect] [--ms 800] [--every 16]
```

- `shot` 输出含 `sheet` 总览图路径（默认开启，长边 `<= 1568`）和 `checks{counts,total,issues}`；`check` 不出图，仅输出截断/溢出、对比度、1–3px 错位文字 JSON；`rec` 输出关键帧拼图、可选残影图及 `summary{durationMs,maxScale,overshootPct,settleMs,droppedFrames,pass,fails}`；`diff` 在浏览器 canvas 逐像素比对，用作防误伤基线。
- `--pre` / `--act` / `--states` / `--scenario` 支持 Node 端真实输入动作 `hover:<sel>`、`click:<sel>`、`press:<key>`、`wait:<ms>`（`;` 串联，经 CDP 发送真实鼠标/键盘，可触发 CSS `:hover`）；JS 动作里的 `__ui.hover`/`__ui.click` 仅派发合成事件，不能触发 `:hover`；`!` 开头为原始 CDP JSON 数组。`--sel` 与 `--clip` 均支持裸选择器。`--theme-js` 里的 `THEME` 会替换为带引号的主题字符串字面量，写成 `dataset.theme=THEME`。`UI_BROWSER` 指定浏览器路径，不带参数运行看完整帮助。
- 项目若有统一预览页（按区块、状态、主题、宽度渲染），优先用预览页配合 `--sel` 裁剪取图。手法与坑见 `references/verify.md`。

## 分工

视觉界面设计与实现由**主会话自己完成**，避免多轮转述丢意图。机械性工作和局部配套按需委派：

| 场景 | 交给 |
|------|------|
| 找界面在哪个文件、样式从哪来、组件怎么实现 | `research` |
| 基线截图、`check`、交付前回归 `diff` | `verify`（只回传路径和检查文字结果） |
| 照选定稿件移植量很大，或界面背后不涉及外观的逻辑（状态、数据、事件、校验） | `implement`（移植时附上稿件文件） |
| 大改版交付前的独立视觉挑刺（可选，最多 1 轮） | `ui-review`，新开会话（见第 4 步） |

## 必走闭环

0. **读规范与写现状摘要**：先读 `references/taste.md` 和 `references/static-ui.md`；项目若存在 `docs/ui-gallery/index.md` 一并读。必要时先派 `verify` 跑一次基线 `shot --check`（有动效再加 `rec`）。对每个涉及的区块写 3–5 行现状摘要，说明现有信息项、交互方式和当前问题；改版先列删减项（去掉哪些框、分隔、重复文案），再列新增项。
1. **线稿**：用 `cosyee:sketch` 出 2–3 个布局变体给用户挑，可多轮迭代直到布局定下来。几行小改可跳过此步。
2. **方向稿**：只针对选定的布局，在独立预览页里出 1–2 种质感（写法见 `references/static-ui.md`「方向稿」），让用户在内置浏览器里点着试并拍板（可混搭）。几行小改可跳过此步。
3. **照稿实现**：读项目技术栈、设计令牌和已有组件；设计变量**优先复用，改版可新增并在交付时列出**。量化时长、缓动、位移、层级，补齐 `references/engineering.md` 的工程约束；涉及特定效果读对应 reference。按选定方向稿忠实移植到正式文件，把精力放在还原度、全部状态、窄宽、触屏和可访问性上；移植量很大时可派 `implement` 并附上稿件文件。
4. **验收**：
   - 用同参数拍 `shot --sheet` 并加 `--check`（可派 `verify` 跑），`compare` 生成前后对比图；成片改动用 `diff` 跑基线防误伤。
   - **看图额度**：每轮最多看 3 张图（总览图、对比图、动效图），整个任务约 6 张，其余看 `check` 文字结果。
   - 动效看 `rec` 关键帧、`--ghost` 与 `summary`（对照 `--spec`），必要时用 `probe` 采样；交互场景要有确实触发的证据。
   - 按 `references/design-quality.md` 自查。不通过回到第 3 步，最多 3 轮；3 轮仍不过，带图说明卡在哪、问用户。
   - **独立挑刺（可选）**：只在大改版交付前按需开 1 轮 `ui-review`（新开会话），只给目标描述、总览图路径、`references/design-quality.md` 路径；只修会坏的问题（截断、重叠、不可读、状态缺失）和自己同意的差距。
5. **沉淀与回写**：把用户认可的总览图登记到项目的 `docs/ui-gallery/`（在 `index.md` 写清好在哪）；反复踩的坑写回对应 reference。

## 效果索引

| 需求 | 读 |
|------|----|
| 静态排版、信息密集面板 | `references/static-ui.md` |
| 用户审美偏好 | `references/taste.md` |
| 液态玻璃选中（滑动胶囊）、粘性融合、玻璃停靠栏（波浪放大） | `references/motion-selection.md` |
| 聚光、边缘流光、呼吸光晕 | `references/motion-surface.md` |
| 点击展开放大（FLIP）、弹窗、锚定气泡、折叠、悬停详情卡 | `references/expand-overlay.md` |
| 数据唤醒、信息流加载（骨架屏）、进度条 | `references/data-loading.md` |
| 模块自由拖动、3D 透视轮播 | `references/drag-carousel.md` |
| 窄栏、对齐、溢出截断、sticky、玻璃嵌套 | `references/layout-align.md` |
| 文本高亮、引文标记（点文字跳转） | `references/text-highlight.md` |
| 性能、键盘焦点、触屏、清理 | `references/engineering.md` |
| 截图、录帧、采样的手法与坑 | `references/verify.md` |
| 精致度自查 | `references/design-quality.md` |
