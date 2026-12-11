# 界面规范（生成文件，改 design/ui-spec.json 后执行 spec gen）

当前设计：暖石墨（stone）；可选设计：mist, paper, stone

写界面只用下列角色变量、阶梯和组件；需要的东西这里没有时，先补规范再用，不在业务代码里自造。

## 颜色角色

| 变量 | 用途 | 深色 | 浅色 |
|---|---|---|---|
| `--bg` | 会话画布 / 页面底色 | #1b1916 | #fcfcfb |
| `--bg-sidebar` | 两侧栏（下沉） | #141210 | #f5f4f2 |
| `--bg-elev` | 浮起的卡片 | #24221f | #ffffff |
| `--bg-input` | 输入框底色 | #262320 | #ffffff |
| `--bg-menu` | 菜单、气泡、对话框 | #2a2723 | #ffffff |
| `--bg-hover` | 悬停底色 | #302d2a | #efeeeb |
| `--bg-active` | 按下 / 当前项底色 | #2d2925 | #e9e7e3 |
| `--border` | 常规分隔线、描边 | #2e2b28 | #e7e5e1 |
| `--border-strong` | 强调描边、输入框边框 | #43403c | #d6d3ce |
| `--text` | 正文 | #ece9e5 | #1d1c1a |
| `--text-2` | 次要文字 | #bcb8b4 | #4a4845 |
| `--text-3` | 说明、占位 | #99958f | #6b6864 |
| `--accent` | 强调、主要按钮 | #e8e2d8 | #2b2723 |
| `--on-accent` | 强调色上的文字 | #1b1916 | #f6f2ec |
| `--dot-running` | 运行中 / 成功 | #3ddc97 | #0f9d63 |
| `--dot-attention` | 需要关注 | #ff8a3d | #e2620f |
| `--ok` | 成功、已就绪（小圆点、勾选、成功提示） | #3ddc97 | #1fa971 |
| `--danger` | 危险、错误 | #ff5d5d | #dc2f3f |
| `--warn` | 警告 | #f5a524 | #c77d0a |
| `--new-chat` | 新建会话强调色 | #ff8c42 | #d9601a |

## 阶梯

- 字号：`--fs-3xs`=10.5px、`--fs-2xs`=11px、`--fs-xs`=12px、`--fs-sm`=13px、`--fs-md`=14px、`--fs-lg`=16px、`--fs-xl`=20px
- 圆角：`--r-xs`=4px、`--r-sm`=6px、`--r-md`=10px、`--r-lg`=14px、`--r-xl`=20px、`--r-pill`=999px
- 间距：`--sp-1`=4px、`--sp-2`=8px、`--sp-3`=12px、`--sp-4`=16px、`--sp-5`=24px、`--sp-6`=32px
- 控件高度：`--ctl-xs`=22px、`--ctl-sm`=24px、`--ctl-md`=28px、`--ctl-lg`=32px、`--ctl-xl`=36px
- 断点：compact ≥ 0px、medium ≥ 600px、expanded ≥ 1024px
- 预设尺寸（shot/check 默认宽度）：390 / 340 / 768 / 1280

## 必备组件

| 组件 | 类 | 用途 | 变体 | 尺寸 | 状态 | 约束 |
|---|---|---|---|---|---|---|
| button | `.ui-btn` | 触发一个动作；一个视图最多一个 primary | neutral ghost primary danger | sm md | hover press focus disabled loading | 最小宽 64，不换行，最多 1 行，超出省略 |
| icon-button | `.ui-icon-btn` | 只有图标的按钮，必须带 aria-label 与悬停提示 | ghost neutral | sm md | hover press focus disabled |  |
| toggle-group | `.ui-toggle-group` | 一组可多选或单选的切换按钮（格式、筛选） |  | sm md | hover press focus disabled on |  |
| link | `.ui-link` | 行内跳转；不要用来触发破坏性动作 | inline subtle |  | hover focus visited |  |
| text-field | `.ui-input` | 单行输入 |  | sm md | hover focus disabled invalid readonly | 最小宽 120，不换行，最多 1 行 |
| textarea | `.ui-textarea` | 多行输入，可自动增高 |  |  | hover focus disabled invalid | 最小宽 160 |
| select | `.ui-select` | 从固定选项里选一个（选项 ≤ 7 优先用分段控件） |  | sm md | hover focus disabled invalid open | 最小宽 120，不换行，最多 1 行，超出省略 |
| checkbox | `.ui-checkbox` | 独立的勾选项，或列表多选 |  |  | hover focus disabled checked indeterminate |  |
| radio | `.ui-radio` | 一组互斥选项（选项多于 5 个改用 select） |  |  | hover focus disabled checked |  |
| switch | `.ui-switch` | 即时生效的开关；需要提交才生效的用 checkbox |  | sm md | hover focus disabled checked |  |
| slider | `.ui-slider` | 连续数值 |  |  | hover focus disabled active | 最小宽 120 |
| segmented-control | `.ui-seg` | 2–5 个互斥视图或模式的切换，选中项是滑动胶囊 |  | sm md | hover focus disabled selected | 不换行，最多 1 行 |
| form-field | `.ui-field` | 标签 + 控件 + 说明 / 错误文字的组合 |  |  | invalid disabled |  |
| badge | `.ui-badge` | 只读的状态或计数标记，不可点 | neutral accent ok warn danger |  |  | 不换行，最多 1 行 |
| chip | `.ui-chip` | 可点、可选或可移除的小标签 | neutral accent | sm md | hover press focus disabled selected | 不换行，最多 1 行，超出省略 |
| card | `.ui-card` | 把一组相关内容装在一个浮起的面里 | plain raised glass |  | hover focus selected |  |
| list | `.ui-list` | 同构条目的纵向列表，条目可选中 |  |  | hover focus selected disabled | 不换行，最多 1 行，超出省略 |
| divider | `.ui-divider` | 分隔线 | horizontal vertical |  |  |  |
| tooltip | `.ui-tooltip` | 悬停 / 聚焦时的简短说明，不放交互元素 |  |  |  | 最多 3 行 |
| toast | `.ui-toast` | 短暂的结果反馈，可带一个撤销动作 | neutral ok warn danger |  |  | 最多 2 行 |
| progress | `.ui-progress` | 确定或不确定进度条 | determinate indeterminate |  |  |  |
| skeleton | `.ui-skeleton` | 加载中占位，形状与真实内容一致 | text block circle |  |  |  |
| popover | `.ui-popover` | 锚定在触发器上的浮层，可放交互内容 |  |  | open |  |
| dropdown-menu | `.ui-menu` | 触发器展开的动作菜单 |  |  | open item-hover item-focus item-disabled item-checked | 不换行，最多 1 行，超出省略 |
| dialog | `.ui-dialog` | 打断当前流程的模态对话框（sm 320 / md 400 / lg 520 / xl 820；支持关闭前底栏询问与滚动分隔线） |  | sm md lg xl | open |  |
| tabs | `.ui-tabs` | 同一区域内的平级内容切换 | line pill |  | hover focus selected disabled | 不换行，最多 1 行 |
| collapsible | `.ui-collapsible` | 可折叠的区块（单个折叠段） |  |  | open hover focus |  |
| text | `.ui-text` | 标题与正文文字 | body title heading caption |  |  |  |

## 按需组件

| 组件 | 类 | 用途 | 变体 | 尺寸 | 状态 | 约束 |
|---|---|---|---|---|---|---|
| sortable-list | `.ui-sortable` | 可拖动排序的折叠卡片列表：每项一条（拖动把手 + 摘要 + 删除），展开编辑；顺序即优先级 |  |  | hover focus open dragging | 不换行，最多 1 行，超出省略 |
| combobox | `.ui-combobox` | 可输入过滤的下拉选择 |  |  | hover focus open disabled | 最小宽 160 |
| file-upload | `.ui-upload` | 拖放或点击选择文件 |  |  | hover focus dragover disabled |  |
| date-picker | `.ui-date` | 日期 / 日期范围选择 |  |  | hover focus open disabled |  |
| avatar | `.ui-avatar` | 头像或首字母 |  | sm md lg |  |  |
| table | `.ui-table` | 多列数据表格；窄屏改成卡片列表 |  |  | row-hover row-selected |  |
| kbd | `.ui-kbd` | 快捷键提示 |  |  |  |  |
| alert | `.ui-alert` | 页面内持续显示的提示条 | info ok warn danger |  |  |  |
| spinner | `.ui-spinner` | 小范围的加载指示 |  | sm md |  |  |
| empty-state | `.ui-empty` | 没有内容时的说明 + 主动作 |  |  |  |  |
| context-menu | `.ui-context-menu` | 右键 / 长按菜单 |  |  |  |  |
| drawer | `.ui-drawer` | 从边缘滑出的面板 | left right bottom |  |  |  |
| hover-card | `.ui-hover-card` | 悬停时的详情卡片 |  |  |  |  |
| breadcrumb | `.ui-breadcrumb` | 层级路径 |  |  |  |  |
| pagination | `.ui-pagination` | 分页 |  |  |  |  |
| command-palette | `.ui-command` | 全局搜索 / 命令面板 |  |  |  |  |

## 布局组件

| 组件 | 类 | 用途 | 变体 | 尺寸 | 状态 | 约束 |
|---|---|---|---|---|---|---|
| stack | `.ui-stack` | 纵向排列子项 |  |  |  | 容器 |
| row | `.ui-row` | 横向排列子项，默认允许换行，紧凑档自动改纵向 |  |  |  | 容器 |
| grid | `.ui-grid` | 按最小宽度自动排列列数的网格 |  |  |  | 容器 |
| split | `.ui-split` | 两栏（侧栏 + 主区），紧凑档侧栏收成抽屉 |  |  |  | 容器 |
| surface | `.ui-surface` | 承载内容的底面（普通 / 浮起 / 磨砂） | plain raised glass |  |  | 容器 |
| scroll-area | `.ui-scroll` | 带滚动的区域，滚动条按需显示 |  |  |  | 容器 |
| spacer | `.ui-spacer` | 把后续子项推到另一端 |  |  |  |  |

## 版式

- **setting-row**：左侧标签 + 说明，右侧控件（switch / select / segmented-control）；窄宽时控件换到下一行（用 row、switch、select、segmented-control）
- **fold-section**：可折叠的设置分组：标题行 + 折叠内容，组内用 setting-row（用 collapsible、stack）
- **form**：纵向 form-field 列表，底部一行操作按钮（最多一个 primary，靠右）（用 stack、form-field、button）
- **toolbar**：一行 icon-button / toggle-group，放不下的收进「更多」dropdown-menu（用 row、icon-button、toggle-group、dropdown-menu）
- **sidebar-main**：页面骨架：侧栏 + 主区；紧凑档侧栏收成抽屉（用 split、scroll-area）
- **list-detail**：页面骨架：列表 + 详情；紧凑档只显示一栏，选中后进入详情（用 split、list）

## 规则

程序检查（`spec lint` 硬门槛）：

- `no-raw-color` 不写死颜色（hex / rgb / hsl / oklch），只用角色变量
- `fs-on-scale` 字号只用字号阶梯里的档位
- `radius-on-scale` 圆角只用圆角阶梯里的档位
- `ctl-on-scale` 控件高度只用控件高度阶梯里的档位
- `no-custom-component` 不自造按钮 / 芯片 / 徽标 / 卡片类，用组件库里的组件
- `no-inline-style-literal` JSX 行内样式不写颜色和尺寸字面量
- `no-tw-arbitrary` 不用 Tailwind 任意值（如 text-[13px]）
- `no-fixed-width` 布局不写死宽度（≥ 200px 的固定 width），用容器自适应

【模型】检查（程序检查通过后对照总览图逐条核对）：

- `right-variant` 按语义选组件变体：危险动作用 danger，次要动作用 ghost / neutral
- `one-primary` 一个视图最多一个主要按钮
- `consistent-rhythm` 层级和留白与规范里同类版式一致
- `say-once` 同一提示只说一次，不在标题、说明、占位里重复
- `tone-not-color` 状态用语气角色（ok / warn / danger）表达，不新增颜色
- `promote-to-kit` 新出现、可复用的元素先补进规范和组件库，再回到页面使用
