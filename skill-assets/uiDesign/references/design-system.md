# 设计规范与设计系统

规范定「有什么」（角色、阶梯、组件契约、版式、规则），设计定「长什么样」（给规范填的一套取值，可以有多套）。换设计只换取值，业务代码不动。项目里的 JSON 是唯一来源，其余都由 `spec gen` 生成。

## 文件

| 路径 | 内容 |
|---|---|
| `design/ui-spec.json` | 规范（唯一来源） |
| `design/designs/<id>.json` | 各套设计 |
| `design/active.json` | `{ "id": "<当前设计>" }` |
| `design/boards/<id>.json` | 画板布局 JSON（真实组件拼装），定稿后经 `spec codegen` 生成 TSX 结构代码 |
| `design/baseline.json` | 棘轮基线 `{ rule: { file: n } }` |
| `design/ui-spec.md` | 生成：给模型读的角色、阶梯、组件目录、规则清单 |
| `design/gallery.html` | 生成：组件 × 变体 × 状态 × 深浅陈列页（`#c-<dark|light>-<组件>` 可 `--sel` 裁剪） |
| `<tokensOut>` | 生成：CSS 变量。文件里有 `/* @spec-gen:start */ … /* @spec-gen:end */` 时只替换两行标记之间，其余手写内容保留 |

`spec init` 默认使用 `--preset cosyee` 主题包（stone、mist、paper，每套均含白天与黑夜配色），`spec init --preset starter` 使用通用起步模板。该预设来源于本工具仓库根目录的 `design/`，修改后在仓库根目录运行 `node server/scripts/sync-design-preset.mjs` 同步。

格式的完整定义在 skill 目录 `spec/schema.json`，起步规范在 `spec/starter/`，参考组件外观在 `spec/kit.css`（`.ui-*` 类，只引用变量，带全部状态类）。

## 规范要点（ui-spec.json）

- `roles.color`：`{ 角色: 用途 }`，生成 `--<角色>`。
- `scales`：`{ fs: { var: "fs", steps: [...] }, radius: { var: "r" }, space: { var: "sp" }, ctl: { var: "ctl" } }`，生成 `--<var>-<档位>`。
- `components.<id>`：`tier`（core / optional / layout）、`class`、`variants`、`sizes`、`states`、`slots`（槽位 → 阶梯）、`minWidth`、`content`（wrap / maxLines / truncate）、`container`、`props`。修饰类 `<class>--<变体|尺寸>`，状态类 `is-<state>`，子部件 `<class>__<part>`。槽位变量：有尺寸 `--<class>-<size>-<slot>`，无尺寸 `--<class>-<slot>`。
- `patterns`：版式（setting-row、form、toolbar、sidebar-main、list-detail…）。
- `breakpoints`：compact < 600 ≤ medium < 1024 ≤ expanded；`viewports`：预设尺寸，`shot`/`check` 默认宽度。
- `contrast`：`[{ fg, bg, min, level? }]`，`level: "warn"` 只告警不判失败。
- `rules`：`check: "program"` 由 `lint` 执行；`check: "model"` 不超过 10 条，模型对照总览图核对。
- `tokensOut`、`scan`（glob）、`ignore`、`kitDir`（组件库目录，lint 豁免）、`themes`（深浅主题选择器）。

## 设计要点（designs/<id>.json）

`palette.dark / palette.light`（每个角色一个颜色）、`scales`（每个档位一个值）、`recipes`（每个组件每个尺寸的槽位取哪一档）、`passthrough.any|dark|light`（原样输出的非角色变量：字体、动效、阴影、磨砂材质等）。漏填任一角色、档位或槽位，`validate` 判失败，`gen` 拒绝生成。

## 两种模式

**组装模式（默认）**：读 `design/ui-spec.md`，只用其中的组件、阶梯、版式；新界面布局直接用「画板」（`design/boards/<id>.json`）拼真实组件，定稿后 `spec codegen` 生成结构代码，模型再补数据、事件与状态；不出灰阶线稿和方向稿。交付前：

1. `spec lint --baseline`（硬门槛，新增违规退出码 1；单文件自查用 `--files`）。
2. `shot --check`（宽度默认取规范预设尺寸）。
3. 程序检查全过后，看一张总览图，逐条核对【模型】规则。

**设计系统模式**：改规范、加组件、做新设计时进入。改 JSON → `validate` → `gen` → 截 `design/gallery.html`（深浅 × 预设尺寸）→ 和改前的陈列页跑 `diff`，只允许预期变化。

## 补规范（规范里没有需要的元素）

1. 先在规范里找能组合出来的组件或版式；能组合就不加。
2. 不能组合：在 `components` 加契约（参照业界通行的组件名、结构、变体、状态划分，不自创名字），给各设计补 `recipes`；外观写进组件库（只引用变量，覆盖全部状态），陈列页能看到。
3. `validate` → `gen` → 陈列页回归后，回到组装模式使用。不在业务代码里就地自造，也没有例外开关。

## 已有项目接入

1. `spec extract`：聚类字号 / 圆角 / 控件高度成候选阶梯（附映射表），列出颜色候选和已有颜色变量，按类名归并自造组件（`components.<kind>.candidate` 是用得最多的一个，作为组件初稿）。
2. 模型给颜色候选命名角色、提议阶梯归并，和用户确认后 `--write` 落盘，补齐 palette / recipes / passthrough。
3. 在现有变量文件里放生成标记，`gen` 接管；生成前后截图跑 `diff`，必须零像素变化。
4. `spec baseline` 记下现有违规；之后违规只能减少（`baseline` 在任一项增加时拒绝写入），按模块迁移，每个模块附前后对比图，基线清零后去掉 `--baseline` 改严格模式。

## 程序检查规则

| 规则 | 命中 |
|---|---|
| `no-raw-color` | CSS 里的 hex / rgb / hsl / oklch，以及 JSX `fill`/`stroke` 等属性里的颜色（变量文件、组件库目录除外） |
| `fs-on-scale` / `radius-on-scale` / `ctl-on-scale` | 字号、圆角、控件高度字面量不在当前设计的阶梯值里（控件按类名末段 btn / input / chip / select / field / seg / toggle / tab / switch 判断） |
| `no-custom-component` | 组件库外定义的 btn / button / chip / pill / badge / card / tag 类 |
| `no-inline-style-literal` | JSX `style={{}}` 里的颜色或尺寸字面量（动态值用 CSS 变量传入） |
| `no-tw-arbitrary` | Tailwind 任意值，如 `text-[13px]` |
| `no-fixed-width` | ≥ 200px 的固定 width / min-width / flex-basis |
| `design-complete` / `contrast` | 规范或设计不完整、对比度不达标（来自 validate） |

每条结果带 `fix`（最接近的角色或档位）。

## 多尺寸与溢出修复

响应式靠容器规则自动完成，不为每个尺寸单独做布局：row 默认可换行、紧凑档转纵向；grid 按最小宽度自动排列列数；split 紧凑档收成抽屉；单行文字超出省略。某个尺寸溢出时：

1. **定位**：找出出问题的组件并写明原因，归入四类之一——一行放的东西太多、文字太长不换行、最小宽度之和超出、网格列数固定。
2. **候选修法**（按优先级）：允许换行 → 放不下的收进「更多」菜单 → 文字截断加悬停看全文 → 网格按最小宽度自动排列 → 分栏紧凑档收成抽屉；最后才是只改某一档（换变体、隐藏次要项）。只用规范里已有的属性或版式，不写死宽度。
3. **复查**：对所有预设尺寸重跑 `check`，全部无问题才算修好；别的尺寸引出新问题要一并修。
4. **源头预防**：组件契约写 `minWidth` 和 `content`，拼装前就能预判放不下。

## 画板与代码生成（codegen）

有设计规范时，新界面的布局直接用「画板」拼真实组件，不用灰阶线稿（线稿只留给解释方案画示意图）：

1. 模型先按需求描述写出布局 JSON 到 `design/boards/<id>.json`（也可先在画板里新建），用户可在画板里拖拽微调、多尺寸同屏预览，并借助自动检查完成溢出修复。
2. 定稿后执行 `spec codegen` 生成结构 TSX 代码，模型再在此基础上补数据绑定、事件处理与状态逻辑。

### 布局 JSON 格式

画板文件结构为 `{ id, name, data, updatedAt }`（`spec codegen` 也接受裸 `data`）。`data` 采用 Puck Data 结构：`{ content: Item[], root: { props } }`。

- `Item = { type, props }`：`type` 是规范组件 key 的大驼峰（如 `text-field` → `TextField`、`scroll-area` → `ScrollArea`）；`props.id` 在画板内唯一。
- **根层约束**：`content` 顶层只能放 `tier = layout` 的布局容器（`Stack` / `Row` / `Grid` / `Split` / `Surface` / `ScrollArea`）。
- **插槽嵌套**：容器的子节点内嵌在 `props` 的 `slot` 字段里（`items` 生成 JSX 子元素，`Split` 的 `aside` 生成 `aside={<>...</>}`）。

最小示例（`design/boards/quick-form.json`）：

```json
{
  "id": "quick-form",
  "name": "快速表单",
  "data": {
    "root": { "props": {} },
    "content": [
      {
        "type": "Stack",
        "props": {
          "id": "root-stack",
          "gap": "4",
          "items": [
            {
              "type": "Row",
              "props": {
                "id": "header-row",
                "gap": "2",
                "justify": "between",
                "items": [
                  { "type": "Text", "props": { "id": "title", "label": "项目设置", "variant": "title" } },
                  { "type": "Button", "props": { "id": "save-btn", "label": "保存", "variant": "primary" } }
                ]
              }
            },
            {
              "type": "Card",
              "props": {
                "id": "body-card",
                "variant": "raised",
                "items": [
                  { "type": "TextField", "props": { "id": "name-input", "placeholder": "输入名称" } }
                ]
              }
            }
          ]
        }
      }
    ]
  }
}
```

### codegen 命令

```bash
spec codegen design/boards/<id>.json [--out <file.tsx>] [--name <组件名>] [--check]
```

- 按 `design/ui-spec.json` 校验布局 JSON（未知组件/属性、枚举/阶梯/类型、非容器带插槽、根层非布局、id 重复）。
- `--check` 仅校验不生成代码（`code` 为空串），有校验错误时退出码 1。
- 正常生成时输出带 `kitDir` 相对路径 import 与 `export default function <Name>()` 的 TSX（`label` 转子文本并转义 `{ } < >`，`items` 转子元素，其余插槽转 `aside={<>...</>}`，省略 `false` 与空值），并对生成代码跑一遍 `lint`，返回 `{ code, components, errors, lint }` JSON。
