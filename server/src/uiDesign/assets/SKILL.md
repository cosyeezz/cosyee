---
name: {{SKILL_NAME}}
description: 设计、实现、打磨网页或桌面应用界面与交互动效时使用：新做或改版页面/组件、调样式与布局、修溢出和对齐、做选中/展开/悬停/拖拽/加载等动效、用户说「丑」「不精致」「动画不对」「布局乱」时。带截图、录帧、前后对比、逐帧采样的验收闭环。不用于纯后端逻辑、只改文案不动样式、或与界面无关的前端重构。
---

# 界面设计与动效

凡改界面，交付时都要附**前后对比图**。脚本命令（绝对路径，原样调用）：

```bash
{{UI}} shot <url> <outPrefix> [--widths 1280,760] [--themes dark,light] [--theme-js <js>] [--pre <js>] [--clip <js>] [--overflow] [--full]
{{UI}} rec <url> <outPrefix> --act <js> [--ms 1000] [--clip <js>] [--cols 4] [--scale 0.5]
{{UI}} compare <before.png> <after.png> <out.png> [--labels before,after]
{{UI}} probe <url> --act <js> --sel <css> [--props transform,opacity,rect] [--ms 800] [--every 16]
```

通用选项：`--width`/`--height` 视口、`--wait <ms>` 加载后等待、`--theme`+`--theme-js`（脚本里的 `THEME` 替换为主题名）、`--reduce` 模拟减少动态效果（默认 `no-preference`）；`UI_BROWSER` 指定浏览器路径。不带参数运行看完整帮助。`--act` / `--pre` 里可用 `__ui.hover(sel)`、`__ui.click(sel)`、`__ui.sleep(ms)`、`__ui.$(sel)`；以 `!` 开头时是原始 CDP 输入命令 JSON 数组。手法与坑见 `references/verify.md`。

## 必走闭环

1. **看现状**：改动前用 `shot` 截基线（深浅主题 × 关键宽度，加 `--overflow`），有动效的再用 `rec` 录帧。逐张看图，写下实际看到的问题。
2. **定规格**：读项目技术栈、设计令牌（颜色、间距、圆角、阴影、时长变量）和已有组件，优先复用。把时长、缓动、位移、层级量化写出，并补齐 `references/engineering.md` 的工程约束；涉及哪类效果就读对应 reference（见下方索引）。
3. **实现**。
4. **对比验收**：
   - 用与基线相同的命令和参数重拍，`compare` 生成前后并排图；
   - 动效看起点、中间、终点和中途打断各帧，并用 `probe` 采样实际属性值；
   - 交互场景要拿到「确实触发了」的证据（采样到属性变化、截图里状态确实变了）；
   - 按 `references/design-quality.md` 自查；逐张看图，写出每张看到了什么。检测通过不等于好看。
5. **循环**：不通过回到第 3 步，最多 3 轮。交付时附对比图路径；3 轮仍不过，带图说明卡在哪、问用户。
6. **回写经验**：反复出现的坑写进对应 reference。

## 效果索引

| 需求 | 读 |
|------|----|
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
