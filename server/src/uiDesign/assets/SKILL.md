---
name: {{SKILL_NAME}}
description: 设计、实现、打磨网页或桌面应用界面与交互动效时使用：新做或改版页面/组件、调样式布局、修溢出对齐、做选中/展开/悬停/拖拽/加载动效、用户说「丑」「不精致」「动画不对」「布局乱」。带截图/录帧/对比验收闭环。不用于纯后端逻辑、只改文案不动样式、与界面无关的重构、纯数据图表，也不用于画示意图和草图。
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
{{UI}} spec init|extract|validate|gen|lint|baseline|codegen [--baseline] [--write] [--design <id>] [--out <file.tsx>] [--name <组件名>] [--check]
```

- `shot` 输出 `sheet` 总览图（默认开，长边 `<= 1568`）与 `checks{counts,total,issues}`；`check` 不出图，仅输出截断/溢出、对比度、1–3px 错位 JSON；`rec` 输出关键帧拼图、残影图与 `summary`；`diff` 逐像素比对防误伤。
- `--pre`/`--act`/`--states`/`--scenario` 支持真实输入 `hover:<sel>`、`click:<sel>`、`press:<key>`、`wait:<ms>`（`;` 串联，经 CDP 触发 `:hover`）；JS `__ui.hover`/`__ui.click` 为合成事件不触发 `:hover`；`!` 开头为原始 CDP JSON 数组。`--sel`/`--clip` 支持裸选择器；`--theme-js` 中 `THEME` 替换为带引号字面量。`UI_BROWSER` 指定浏览器路径，无参运行看完整帮助。
- 有统一预览页时优先配合 `--sel` 裁剪取图，手法与坑见 `references/verify.md`。
- `spec` 管项目设计规范（`design/ui-spec.json` + `design/designs/*.json`，唯一来源）：`validate` 查完整性与对比度，`gen` 生成 tokens.css / `design/ui-spec.md` / `design/gallery.html`，`lint --baseline` 是硬门槛（新增违规退出码 1），`codegen` 校验画板布局 JSON（`design/boards/<id>.json`）并生成 TSX 结构代码与 lint 结果。有规范时 `shot`/`check` 不传 `--widths` 默认用规范里的预设尺寸。

## 示意图、草图、布局初稿

用 `cosyee:sketch`，不走下方闭环。项目已有设计规范时，新界面布局直接用「画板」拼真实组件。

## 分工

视觉界面设计与实现由**主会话自己完成**，避免多轮转述丢意图。查代码、截图检查和界面背后的逻辑按下表派出去，几行小改除外：

| 场景 | 交给 |
|------|------|
| 找界面在哪个文件、样式从哪来、组件怎么实现 | `research` |
| 基线截图、`check`、交付前回归 `diff` | `verify`（只回传路径和检查文字结果） |
| 照选定稿件移植量很大，或界面背后不涉及外观的逻辑（状态、数据、事件、校验） | `implement`（移植时附上稿件文件） |
| 大改版交付前的独立视觉挑刺（可选，最多 1 轮） | `ui-review`，新开会话（见第 4 步） |

## 设计规范（先于一切）

`spec init` 默认使用 `--preset cosyee` 主题包（stone、mist、paper，每套均含白天与黑夜配色），`spec init --preset starter` 使用通用起步模板。该预设来源于本工具仓库根目录的 `design/`，修改后在仓库根目录运行 `node server/scripts/sync-design-preset.mjs` 同步。

凡改界面先在项目根跑 `{{UI}} spec validate`：没有规范时，新项目 `spec init`，已有项目 `spec extract` 出草稿、和用户确认后 `--write`；有规范就先读 `design/ui-spec.md`。格式、模式与修复流程见 `references/design-system.md`。

- **组装模式（默认）**：只用规范里的组件、阶梯和版式拼界面，**跳过方向稿**。新界面布局直接用「画板」拼真实组件（布局 JSON 存 `design/boards/<id>.json`，模型可先按描述写出 JSON 再让用户在画板里拖拽微调；画板支持多尺寸同屏、自动检查与溢出修复），定稿后 `{{UI}} spec codegen <board.json> --out <file.tsx> --name <组件名>` 生成结构代码，模型再补数据、事件与状态；交付前过 `spec lint --baseline` 和 `shot --check`，再对照总览图核对【模型】规则。
- **设计系统模式**：改规范、加组件、做新设计时进入；在 `design/gallery.html` 上出方向稿，`validate` → `gen` 后对陈列页跑 `diff` 回归。
- 规范里没有需要的元素：先切设计系统模式补规范，再回组装模式使用，**不在业务代码里就地自造**。
- **冲突取舍**：用户已定偏好 > 项目设计规范 > 可用性硬规则（热区、防误操作、按钮写后果）> 通用经验。规则在具体布局里冲突时，按「不误操作 > 能点中 > 视觉整齐」就地取舍，不问用户；会明显改变布局或流程的取舍（弹窗 / 抽屉 / 新页面、确认 / 撤销），做进方向稿让用户选。

## 必走闭环

0. **读规范与写现状摘要**：先读 `references/taste.md`、`references/static-ui.md` 及项目 `docs/ui-gallery/index.md`（若有）；派 `verify` 跑基线 `shot --check`（有动效加 `rec`）。对每个涉及区块写 3–5 行现状摘要（信息项、交互、问题）；改版先列删减项再列新增项。
1. **布局（画板）**：有设计规范时，直接写出 `design/boards/<id>.json` 用「画板」拼真实组件、多尺寸同屏微调与修溢出，定稿后跑 `{{UI}} spec codegen` 生成结构代码（格式与命令见 `references/design-system.md`）；需要解释方案或梳理流程时用 `cosyee:sketch` 画草图；几行小改可跳过。
2. **方向稿**：针对选定布局在独立预览页出 1–2 种质感（见 `references/static-ui.md`「方向稿」），让用户在内置浏览器点着试并拍板（可混搭）；几行小改可跳过。
3. **照稿实现**：读技术栈、设计令牌与已有组件，变量**优先复用，改版可新增并列出**；量化时长、缓动、位移、层级，补齐 `references/engineering.md` 约束，按需读对应 reference。忠实移植选定方向稿，聚焦还原度、全部状态、窄宽、触屏与可访问性，原生下拉、日期框换成项目组件；移植量大时只把接数据、类型、状态逻辑派 `implement`，样式与细节自己收尾。
4. **验收**：
   - 用同参数拍 `shot --sheet` 并加 `--check`（派 `verify` 跑，几行小改可自己跑），`compare` 生成前后对比图；成片改动用 `diff` 跑基线防误伤。
   - **看图额度**：每轮最多看 3 张图（总览图、对比图、动效图），整个任务约 6 张，其余看 `check` 文字结果。
   - 动效看 `rec` 关键帧、`--ghost` 与 `summary`（对照 `--spec`），必要时用 `probe` 采样；交互场景要有确实触发的证据。
   - 按 `references/design-quality.md` 自查。不通过回到第 3 步，最多 3 轮；3 轮仍不过，带图说明卡在哪、问用户。
   - **独立挑刺（可选）**：只在大改版交付前按需开 1 轮 `ui-review`（新开会话），只给目标描述、总览图路径、`references/design-quality.md` 路径；只修会坏的问题（截断、重叠、不可读、状态缺失）和自己同意的差距。
5. **沉淀与回写**：把用户认可的总览图登记到项目的 `docs/ui-gallery/`（在 `index.md` 写清好在哪）；反复踩的坑写回对应 reference。

## 效果索引

| 需求 | 读 |
|------|----|
| 设计规范格式、组装/设计系统模式、两层检查、补规范、溢出修复 | `references/design-system.md` |
| 静态排版、信息密集面板 | `references/static-ui.md` |
| 用户审美偏好 | `references/taste.md` |
| 按场景选动效与交互组件（16 种动效、底色进度、卡片托盘、跟手放大、下拉摘要、重叠排列、横向手风琴） | `references/effect-catalog.md` |
| 配色方案与气质 | `references/palettes.md` |
| 液态玻璃选中（滑动胶囊）、粘性融合、玻璃停靠栏（波浪放大）、弹性回弹（Spring） | `references/motion-selection.md` |
| 聚光（Spotlight）、边缘流光（Border Beam）、呼吸光晕 | `references/motion-surface.md` |
| 提示与弹层选型（Tooltip / Toast / Alert / 确认气泡 / Modal / 抽屉 / Snackbar / Alert Dialog / Bottom Sheet / Action Sheet / Tour / Lightbox / Inline Alert）、点击展开放大（FLIP）、锚定气泡、子菜单安全三角、折叠、悬停详情卡 | `references/expand-overlay.md` |
| 数据唤醒（Count Up）、信息流加载（骨架屏、Shimmer、错峰入场 Stagger）、进度条 | `references/data-loading.md` |
| 模块自由拖动、3D 透视轮播 | `references/drag-carousel.md` |
| 窄栏、对齐、溢出截断、sticky、玻璃嵌套 | `references/layout-align.md` |
| 文本高亮、引文标记（点文字跳转） | `references/text-highlight.md` |
| 性能、键盘焦点、触屏、清理 | `references/engineering.md` |
| 截图、录帧、采样的手法与坑 | `references/verify.md` |
| 精致度自查 | `references/design-quality.md` |
