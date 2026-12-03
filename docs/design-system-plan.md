# 设计系统实施方案

> 状态：已批准（2026-12-02），按 P1→P5 推进。界面稿：`web/src/dev/design-system-draft.tsx`（默认「推荐混搭」，`?dev=design-system-draft`）。

## 已定决策

- **规范与设计分离**：规范（spec）定义角色、阶梯、组件契约、版式和规则，长期稳定；设计（design）是给规范填的一套取值，可以有多套。换设计只是换取值，业务代码不动。
- **通用能力**：skill 里放规范格式、起步规范、检查与生成工具、参考 CSS 组件；各项目里放自己的规范和设计。凡是通过 Cosyee 生成的 UI 都必须遵守：项目里没有规范就先建立（新项目套用起步规范，已有项目从现有代码提取）。
- **单一来源**：项目里的 `design/ui-spec.json` 和 `design/designs/*.json` 是唯一来源；`ui-spec.md`（给模型读）、`tokens.css`、程序检查规则、陈列页都由程序生成。
- **组件外观用纯 CSS 写**（只引用主题变量，与框架无关），交互行为由各技术栈封装；Cosyee 用 React 包一层。
- **检查分两层**：程序检查是硬门槛，作为测试的一部分；模型检查在程序检查通过之后进行，只核对标了【模型】的规则，看一张总览图。
- **存量代码用棘轮**：现有违规记成基线，违规数只能减少；新代码必须零违规。
- **组件**：基础组件清单采用业界共识；行为用 Radix Primitives，外观用自己的 CSS；拼装器只允许往布局容器里放；多尺寸同屏是画板的默认行为（详见下文）。
- **工具箱界面**：浮层总览 + 编辑页。编辑页用停靠骨架（顶栏 / 左侧规范导航 / 陈列页 / 底部检查状态栏）；浮层、检查器、应用确认用磨砂质感，设计切换用滑动胶囊，单元格悬停有聚光。

## 文件布局

```
skill（server/src/uiDesign/assets/）
  references/design-system.md     规范格式说明、两种模式、检查规则说明
  spec/schema.json                ui-spec / design 的 JSON Schema
  spec/starter/                   起步规范 + 默认设计（深浅两套取值）
  spec/kit.css                    参考组件（.ui-btn / .ui-chip / .ui-input / .ui-card / .ui-menu …，只用变量）
  scripts/spec.mjs                cosyee-ui spec <子命令>

项目
  design/ui-spec.json             规范（唯一来源）
  design/designs/<id>.json        各套设计
  design/active.json              当前应用的设计 id
  design/baseline.json            棘轮基线（按文件、按规则计数）
  design/ui-spec.md               生成：给模型读的组件目录、规则清单
  design/gallery.html             生成：静态陈列页（组件 × 状态 × 深浅）
  <tokensOut>                     生成：tokens.css（路径写在规范里，Cosyee 是 web/src/styles/tokens.css）
```

## 规范格式（要点）

```jsonc
{
  "version": 1,
  "roles": { "color": ["surface-0","surface-1","surface-input","surface-hover","line","text-1","text-2","text-3","accent","on-accent","ok","warn","danger"] },
  "scales": { "fs": ["xs","sm","md","lg"], "radius": ["sm","md","lg","pill"], "space": ["1","2","3","4","5","6"], "ctl": ["sm","md"] },
  "contrast": [{ "fg": "text-1", "bg": "surface-0", "min": 4.5 }, …],
  "components": {
    "button": { "variants": ["neutral","ghost","primary","danger"], "sizes": ["sm","md"], "states": ["hover","press","disabled","loading","focus"],
                "slots": { "radius": "radius", "height": "ctl" }, "class": "ui-btn" },
    …
  },
  "patterns": { "setting-row": "…", "fold-section": "…" },
  "rules": [
    { "id": "no-raw-color", "check": "program" },
    { "id": "fs-on-scale", "check": "program" },
    { "id": "one-primary-per-view", "check": "model", "text": "一个视图最多一个主要按钮" },
    …
  ],
  "tokensOut": "web/src/styles/tokens.css",
  "scan": ["web/src/**/*.{css,tsx}"], "kitDir": "web/src/ui/kit"
}
```

设计文件按 `palette.dark / palette.light / scales / recipes`（各组件槽位取哪一档）填值；漏填任何角色、档位或槽位，`validate` 判为无效。

## cosyee-ui spec 子命令

| 命令 | 作用 |
|---|---|
| `init [--from starter]` | 新项目：写入起步规范和默认设计 |
| `extract` | 已有项目：程序扫描现有的颜色、字号、圆角，聚类成候选阶梯，输出草稿和映射表；模型给它们命名角色，用户确认后落盘 |
| `validate` | 校验规范和各套设计的完整性、对比度 |
| `gen` | 生成 tokens.css、ui-spec.md、gallery.html |
| `lint [--baseline]` | 扫描代码中的违规，和基线比较；新增违规就判失败（退出码非零） |
| `baseline` | 重写基线（只在违规数减少时允许写入） |

程序检查规则（第一批）：
- 写死的颜色（hex / rgb / hsl），变量定义文件和 kit 目录除外
- 字号、圆角、控件高度不在阶梯内
- 自造按钮、芯片、卡片类（类名匹配 btn / chip / pill / badge / card，且不在 kit 里）
- JSX 行内样式里的颜色和尺寸字面量
- Tailwind 任意值（如 `text-[13px]`）
- 对比度规则
- 设计完整性

模型检查规则（不超过 10 条）：
- 选对组件变体
- 一个视图最多一个主要按钮
- 层级和留白与同类版式一致
- 提示只说一次
- 状态用语气表达，不新增颜色
- 新元素该不该进组件库

## skill 流程改写

- **第 0 步**：`spec validate`。没有规范就先 `init` 或 `extract`；有规范就先读 `design/ui-spec.md`。
- **组装模式（默认）**：只用规范里的组件和版式拼界面，不出线稿和方向稿（布局本身是新的除外）；交付前过 `spec lint` 和 `shot --check`，再由模型对照总览图核对【模型】规则。
- **设计系统模式**：改规范、加组件、新设计时进入。在陈列页里出方向稿，`validate`、`gen` 之后对陈列页做 `diff` 回归。
- 需要的元素规范里没有时：先补规范（设计系统模式），再回到组装模式，不在业务代码里就地自造。

## Cosyee 落地

- 服务端：`/api/design`，提供 list / get / put（写设计文件）/ apply（写 active.json 并执行 gen）/ check（spec validate + lint 的结果）；作用于当前会话所在项目，可以切换项目。
- 前端：
  - 工具箱新增 `design` 工具。浮层是违规数、模块分布、设计卡片（试穿、新建、编辑）；编辑页按混搭稿移植。
  - 运行时换装：把当前设计生成的变量注入 `:root`，不刷新、可以撤回。
  - 「新建 → 描述 / 截图生成」由前端发起一个模型任务，产出设计文件草稿。
- 组件库：`web/src/ui/kit/`（把 `ui/panel` 并进来），每个组件用 React 包一层 kit.css 的类。

## 分期与验收

| 期 | 内容 | 验收 |
|---|---|---|
| P1 | skill 通用部分：schema、起步规范、kit.css、`spec` 六个子命令、改写 SKILL.md、design-system.md；补测试 | 空项目 `init → gen → lint` 走通；拿 Cosyee 跑 `extract`，能出可用的阶梯草稿；skill 测试通过 |
| P2 | Cosyee 自身：确认提取出的规范（字号阶梯 11/12/13 + 10.5 角标）、生成 tokens.css、建 `ui/kit`、记录基线；先迁移语音设置区 | `spec lint` 新增违规为 0；语音区 diff 只有预期的阶梯归并变化；附前后对比图 |
| P3 | 工具箱「设计系统」工具（服务端 API + 浮层 + 编辑页 + 运行时换装 + 撤回） | 能编辑、试穿、对比、应用、撤回；深浅、窄宽都没有截断或溢出 |
| P4 | 其余模块按棘轮逐步迁移 | 基线降到 0 后，lint 改为严格模式 |
| P5 | 拼装器（画板）+ 多尺寸同屏 | 拖拽、插入、改属性后，所有尺寸框实时同步；某个尺寸出问题就地标出；布局 JSON 能生成代码并通过 lint |

## 组件来源

- **基础组件清单采用业界共识**：参照 component.gallery（汇总上百个公开设计系统）和 Open UI（W3C 社区组），名称、内部结构、变体和状态的划分照主流来，不自创。
  - 必备档（约 25 个）：Button、IconButton、ToggleGroup、Link、TextField、Textarea、Select、Checkbox、Radio、Switch、Slider、SegmentedControl、FormField、Badge、Chip、Card、List、Divider、Tooltip、Toast、Progress、Skeleton、Popover、DropdownMenu、Dialog、Tabs、Collapsible
  - 按需档（约 15 个）：Combobox、FileUpload、DatePicker、Avatar、Table、Kbd、Alert、Spinner、EmptyState、ContextMenu、Drawer、HoverCard、Breadcrumb、Pagination、CommandPalette
  - 布局组件（拼装器依赖）：Stack、Row、Grid、Split、Surface、ScrollArea、Spacer，以及页面骨架（侧栏 + 主区、列表 + 详情）
- **组件分三部分**：行为用 Radix Primitives（键盘、焦点、无障碍、定位，不带样式）；外观是我们自己的 CSS，只引用变量；契约写在规范里。其他技术栈换成对应的无样式组件库（如 Ark UI）。
- **生产流水线**：契约 → 模型生成 CSS + 包装 + 陈列页条目 → 程序检查（全部状态、对比度、溢出、lint、截图基线）→ 模型对照总览图核对 → 入库。契约齐全的组件并行生产。
- **已有项目**：用 `extract` 把同类自造样式类聚成一堆，挑出最好的一个作为组件初稿。
- **Cosyee 第一批**：Button、Chip、TextField、Switch、SegmentedControl、DropdownMenu、Popover、Card。
- Radix 的组件范围、Puck 的接口和版本，动工前查官方文档核实。

## 拼装器（画板）

- 在设计系统编辑页里加「画板」标签，和「陈列页」并列。底层用 Puck（开源 React 可视化编辑器，产出 JSON），把规范里的组件注册进去。
- **只能往布局容器里放，不做自由坐标**：可以拖入、调整顺序、删除、改属性；间距和对齐只能从阶梯里选。产物是布局 JSON（组件树 + 属性）。
- **生成代码**：结构由程序从 JSON 生成 JSX；数据、事件、状态由模型补上。也可以反过来，由模型根据描述先生成 JSON，用户再拖动微调。
- **取代 skill 的线稿和方向稿步骤**：直接用真实组件、真实风格拼，定稿后生成代码。线稿只保留给解释方案时画示意图用。

## 多尺寸同屏

目标：在一处调整，所有端同时看到效果，不会出现调好一端、其他端已经错位却看不出来的情况。

- **断点写进规范**：采用业界通行的三档窗口尺寸——紧凑（< 600）、中等（600–1024）、宽（≥ 1024）。项目可以配置预设尺寸：Cosyee 是手机 390、窄抽屉 340、平板 768、桌面 1280。
- **画板默认并排显示所有预设尺寸**，每个尺寸一个 iframe，媒体查询按真实视口宽度生效，按比例缩放到一屏放得下。在任一尺寸里选中或拖动，其他尺寸同步高亮、同步变化。
- **响应式靠容器规则自动完成，不是每端各做一份布局**：比如 Row 在紧凑档自动改成纵向，Split 在紧凑档收成抽屉，Grid 按档位设置列数。组件用容器查询，按所在容器的宽度适配，放进窄侧栏也正确。
- **分档覆盖是例外**：改属性默认作用于所有尺寸；只有明确选「仅当前尺寸及以下」，才写成分档覆盖，并在属性面板上标出来。
- **每次改动后自动检查**：停止编辑后自动对每个尺寸跑截断、溢出、重叠、错位、触控目标过小的检查，有问题就在对应尺寸的框上标红点，点击定位到出问题的节点。
- **某个尺寸溢出时的修复流程**：
  1. 定位：点红点自动选中出问题的组件，写明原因（如「Row 里 4 个按钮总宽 460px，手机上只有 358px」）。溢出原因归为四类：一行放的东西太多、文字太长不换行、最小宽度之和超出、网格列数固定。
  2. 候选修法：按类型给出，优先列对所有尺寸都成立的通用规则（允许换行、放不下的收进「更多」菜单、文字截断加悬停看全文、网格按最小宽度自动排列列数、分栏在紧凑档收成抽屉），最后才是只改某一档（改变体、隐藏次要项）。鼠标悬停时所有尺寸同时预览，点一下应用；也可以点「帮我修」让模型挑。所有修法都是规范里已有的属性或模式，不允许写死宽度。
  3. 复查：应用后自动重跑所有尺寸的检查，红点全部消失才算修好；如果在别的尺寸引出新问题，会在对应尺寸立刻标红。
  4. 源头预防：组件契约里写最小宽度和内容规则（不换行、最多几行），拖入时就能预判放不下；容器默认自适应；写死宽度的会被检查规则警告。
- **skill 也跟着用**：`shot` / `check` 默认读取规范里的预设尺寸，开发过程中的每次验收都会自动覆盖所有端，不用再手写 `--widths`。

## 风险

- 字号、圆角归并到阶梯后会有 0.5–1px 的可见变化：每个模块迁移时都附对比图。
- `extract` 聚类不准：程序只给候选，命名和归并由模型提议、用户确认。
- 规范定得太死：留「补规范」作为正式扩展路径，不开例外开关。
