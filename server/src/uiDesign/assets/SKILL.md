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

能委派时按下表分。被委派来做界面的一方只走第 0–4 步，不另开挑刺；手上没有委派工具时再自己走完。

| 场景 | 交给 |
|------|------|
| 改界面长什么样、怎么动：新做或改版、调样式与布局、修溢出/对齐/主题、做动效、换图标 | `ui-build`（必带目标描述，同一面板或同一组文件同时只派一个） |
| 美化/改版出方向稿（A/B 两套，放预览页） | `ui-build`（任务里写明只做稿，不改正式文件） |
| 基线截图、`check`、交付前回归 `diff` | `verify`（只回传路径和检查文字结果） |
| 改完、交付前的视觉挑刺 | `ui-review`，新开会话（见第 4 步） |
| 找界面在哪个文件、样式从哪来、组件怎么实现 | `research` |
| 界面背后的逻辑：状态、数据、事件、校验，外观不变 | `implement` |
| 几行样式小改（一个颜色、一个间距值） | 自己改，照样按第 4 步截图对比 |

同时涉及逻辑和外观时拆开派：逻辑给 `implement`，外观给 `ui-build`，外观依赖逻辑时等逻辑做完再派。不知道代码在哪先派 `research` 定位。`ui-build` 交回后，先打开总览图或对比图看一遍。

## 必走闭环

0. **写目标描述**：先读 `references/taste.md` 和 `references/static-ui.md`；项目若存在 `docs/ui-gallery/index.md` 一并读。每个区块写 2–4 句：改完后的样子和手感、要删掉什么、参考谁（派 `ui-build` 必带）。改版先列删减项（去掉哪些框、分隔、重复文案），再列新增项。美化或改版**必须**先出 2 个方向稿（A 稳、B 敢，写法见 `references/static-ui.md`「方向稿」），在内置浏览器里给用户挑，可混搭；选定后实现只从稿子移植。几行小改可跳过。
1. **看现状**：改动前用 `shot` 出总览图并加 `--check`（多状态 × 深浅主题 × 关键宽度），有动效再用 `rec` 录帧。基线截图与 `check` 交给 `verify` 跑。
2. **定规格**：读项目技术栈、设计令牌和已有组件。设计变量**优先复用；改版可以新增，但要在报告里列出**。把时长、缓动、位移、层级量化写出，补齐 `references/engineering.md` 的工程约束；涉及哪类效果读对应 reference。
3. **实现**。
4. **对比验收与挑刺**：
   - 用同参数重拍总览图与 `--check`，`compare` 生成前后对比图；成片改动用 `diff` 跑基线防误伤。
   - **看图额度**：每轮最多看 3 张图（总览图、对比图、动效图），整个任务约 6 张，其余看 `check` 文字结果。
   - 动效看 `rec` 关键帧、`--ghost` 与 `summary`（对照 `--spec`），必要时用 `probe` 采样；交互场景要有确实触发的证据。
   - 按 `references/design-quality.md` 自查。
   - **独立挑刺**（能委派且非几行小改时；被委派方跳过）：新开 `ui-review`，只给目标描述、总览图路径、`references/design-quality.md` 路径。只转发会坏的问题（截断、重叠、不可读、状态缺失）和认同的差距；最多 2 轮，第 2 轮只复查转发过的条目及有无引入新坏问题，不再挑新审美问题。第 2 轮后仍未通过的，带图交给用户决定。
5. **循环**：不通过回到第 3 步，最多 3 轮（含挑刺后修改）。交付时附对比图或总览图路径；3 轮仍不过，带图说明卡在哪、问用户。
6. **沉淀与回写**：把用户认可的总览图登记到项目的 `docs/ui-gallery/`（在 `index.md` 写清好在哪）；反复踩的坑写回对应 reference。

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
