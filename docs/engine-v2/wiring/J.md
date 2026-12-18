# J 组（网络拓扑页）进度与接线说明

## 当前状态

新 React 网络拓扑页已按 `web/src/ui/evolve/network-topology.html` 的结构与样式重写，数据源改为 `TopologyModel`，并完成接线；未提交。本组目录 `web/src/ui/evolve/topology/`：

- `NetworkTopology.tsx`：主视图、布局测量、当前 Namespace/代理节点菜单、账号归属选择、拖拽改线与拖拽 ghost、电流动效、预览/确认/重放状态机、原生 `<dialog>` 与 toast。
- `art.tsx`：原型图标（`ProtoIcon` / `LinuxIcon`）、美国/日本/新加坡国旗、三套城市插画、宿主机插画、`AppLogo`（Codex/Agy 彩色 SVG、其他引擎走 `BrandIcon`、兜底 cube）。
- `layout.ts`：纯函数布局 `buildLayout(view, W, H, viewport, localTypes)`，移植原型的 bend/straight/gather 几何、类型框/Namespace 框/节点/宿主机/线路/端点计算；包括直连多成员堆叠、未核验国家时地球兜底、节点地点优先取节点实际出口再取所属 Namespace 出口。
- `dialogs.tsx`：开关菜单、批量选择账号、Namespace/节点/订阅编辑器、接线管理工作台、虚拟机面板、影响预览面板与文案/格式化辅助函数。
- `network-topology.css`：原型样式作用域化到 `.nt-root`，支持 `data-theme="light|dark"`，保留嵌入式 `--bar:52px` / workspace / inset 覆盖，新增会话数胶囊、Namespace 状态、锁原因、管理分页、预览分组、虚拟机进度等样式。
- `topology.ts`：`TopologyModel`、HTTP/推送接入、预览/确认/冲突重放；本次扩展批量预览与共享的确认条件判断（见下）。
- `topology.test.ts`（14 项）、`NetworkTopology.test.tsx`（17 项）。
- 旧实现 `Routes.tsx`、`Editors.tsx`、`topology.css`、`host.svg`、`web/src/ui/evolve/NetworkTopology.tsx`（旧 iframe 壳）已删除。
- `web/src/ui/evolve/network-topology.html` 暂留，仅作截图对照参考，代码不再引用；第 2 步清理旧演示文件时可删。

已接线：

- `web/src/ui/evolve/EvolvePanel.tsx`：`import { NetworkTopology } from './topology/NetworkTopology'`。
- `web/src/dev/network.tsx`：`import { NetworkTopology } from '../ui/evolve/topology/NetworkTopology'`。
- `EvolvePanel` / dev 调用处仍为 `<NetworkTopology active={topologyActive} />`，签名不变。

## 行为与接线约定

### 视图与保活

- 首次 `active` 前组件不挂载、不请求；首次激活后挂载并调用 `model.connect()` 一次。
- 之后切走仅给根节点加 `hidden`，不卸载、不断开 socket；推送 `engine.topology` 继续更新视图；关闭面板/卸载组件时才清理订阅、在途请求和未确认输入。`connect` 只随组件激活生命周期执行一次。
- 加载中显示「正在加载网络拓扑…」；视图加载失败显示错误与「重试」（调用 `model.reload()`），不显示演示数据；有视图时的错误显示在图区底部或在打开的对话框 `#err`（同时触发无撤销 toast）。
- 所有修改都经 `previewMany`/`confirm`/`replay`；token 只在模型私有字段，不进入快照/DOM/错误文案。

### 预览与确认条件

- `topology.ts` 新增 `describeChanges`、`previewMany(changes)` 与 `requiresReview(changes, impact)`；`preview(change | changes[])` 兼容单条/批量，`replay()` 按完整 `pending.changes` 重放。
- 出现以下任一情况进入影响确认框：`blocked`、有停止/重连会话、有浏览器影响、有 warnings、包含 `namespace.remove`/`node.remove`/`subscription.remove`、`moves` 中出现非本次 `bind` 直接指定的成员（含 `linked` 被随同移动的成员）。
- 其余修改（例如无会话影响的 `bind`、`namespace.node`、`namespace.rename`、`namespace.create`、`node.add`/`node.rename`、`subscription.add`/`refresh`、`legacy.import`）预览通过后自动确认应用，显示无撤销按钮的 toast。
- 版本冲突（409/CONFLICT）：保留最新视图；有 `impact` 时显示冲突提示与可重新预览/确认按钮，缺少影响时提供「重新预览」；blocked/invalid 只有取消（取消/关闭尊重模型 busy，不强行清掉在途请求）。
- 编辑器的本地校验与服务端 `describe` 双保险：锁定成员禁止绑定并显示原因；仍有 Namespace 引用的节点/订阅删除必须选择替换节点或明确断开（`replaceWith: null`）；批量选择账号按差异提交 `bind`（目标 Namespace 为取消勾选后的直连 `null`）。

### 页面能力

- 顶栏：去掉演示徽标、重置与启停控制；只保留右侧「接线管理」。
- 主图：账号按推导出的引擎类型分组（浏览器单独成组），支持本地「添加代理类型」空分组（仅前端状态，不写服务端）；账号卡显示运行中/空闲、会话数（浏览器显示页签数）与锁定原因；Namespace 标题显示状态文字/原因、添加类型、接线菜单；节点卡显示国旗/城市插画或地球兜底、实际城市（不编造），副标题为 `节点名 · 协议`；点击节点/端口/账号可改线；拖动未锁定账号到 Namespace、拖动端口到节点均走预览确认；锁定成员无拖拽入口、不可拖入。
- 虚拟机胶囊显示状态（运行中/已停止/安装中百分比/不可用原因等）；对话框提供 install/start/stop 动作（按状态与平台决定），不可用时仅可关闭。
- 接线管理工作台：账号归属按成员全量展示（含浏览器与直连，不显示邮箱）；代理节点可绑定节点或选择未接线；节点/订阅列表支持搜索、每页 20、分页、测速、改名、删除（有引用时要求替换）、更新订阅、旧内置导入（仅 importable>0 显示）。节点 `uri`/订阅 `url` 输入框 `type="password"`、`autocomplete="new-password"`，只写不读，提交前清空，失败只显示通用文案，不回显输入或服务端消息。
- 无撤销 toast，4.1 秒自动消失；原生 `<dialog>` 支持点击遮罩/Esc/关闭按钮，关闭恢复焦点；菜单按锚点定位并处理滚动/resize。
- 原型 `network-topology.html` 中的演示重置、启停按钮、演示徽标、邮箱与邮件展示均未搬入；会话数胶囊、状态徽章、节点副标题和 VM 状态文案为本次相对原型的预期差异。

## 检查结果

- 根类型检查 `npm run typecheck`：shared/server/web/desktop 全部通过。
- 本组测试 `cd web && npx vitest run src/ui/evolve/topology`：2 个文件 31 项通过（`topology.test.ts` 14 项 + `NetworkTopology.test.tsx` 17 项）。
- 相关测试 `cd web && npx vitest run src/ui/evolve`：9 个文件 97 项通过。
- 全量 `cd web && npm run test -w web`：239 个文件通过、1 个失败；2229 项通过、1 项失败。唯一失败为 `src/styles/designSpec.test.ts` 的 baseline 检查：
  - 本组新增样式/插画被规范 lint 计入：`art.tsx no-raw-color 0 → 96`；`network-topology.css no-raw-color 0 → 83`、`radius-on-scale 0 → 17`、`ctl-on-scale 0 → 4`、`no-fixed-width 0 → 2`、`fs-on-scale 0 → 10`（原型配色/圆角/尺寸直译，非组件库样式）。
  - 另有既有失败 `web/src/ui/mail/MailPanel.css no-custom-component 0 → 20`，与本组无关。
  - 设计规范 baseline 登记了 art.tsx 与 network-topology.css，原因是外观按原型保留原样；未放宽规则，也未登记既有失败的 MailPanel 条目。
- 真实浏览器截图验证（未绕过组件）：
  - 入口：系统临时目录 `%TEMP%\nt-react-preview`（临时 Vite 配置，端口 5471，无代理、无 7878 访问；mock `GET /api/engine/topology` 返回与原型同构的 4 个可见账号视图，mock socket，不连真实服务）。
  - 浏览器：指定 `chrome-headless-shell`（`--headless --no-proxy-server`，临时 `--user-data-dir=%TEMP%\nt-chrome-profile`），通过 CDP 逐尺寸导航并采集控制台错误与布局指标；验证后已停止临时 Vite/Chrome 进程。
  - 尺寸/主题：1280×900、1024×768、720×900、420×860 各浅/深两套，React 与原型 `network-topology.html` 共 16 张截图（各 8 张），保存在系统临时目录 `%TEMP%\cosyee-j-react-shots`：
    - `react-1280x900-light.png` / `react-1280x900-dark.png`、`react-1024x768-light.png` / `react-1024x768-dark.png`、`react-720x900-light.png` / `react-720x900-dark.png`、`react-420x860-light.png` / `react-420x860-dark.png`；
    - 对应 `proto-*.png` 8 张，另 `report.json`。
  - 结果：所有尺寸 `documentElement.scrollWidth === clientWidth`，无横向溢出；`#graph` 尺寸与原型在四档一致（1248×680、992×612、688×680、404×694）；控制台无错误/异常日志；深色主题随 `data-theme` 生效。
  - 截图中发现并修复：`layout.ts` 分组 `z.y` 未赋值导致 Namespace 框叠在左上角；已补 `z.y = y` 并加组件测试断言各分组 top>0 且互不相同。
  - 逐区域对比：顶栏（无演示徽标/重置，仅接线管理）、原生/代理框、Namespace 框、类型框、节点与国家插画/城市、宿主机、连线与端点、图例/提示/开关、深色变量均与原型布局和视觉一致；差异仅限预期项（账号无邮箱显示、成员无启停按钮改会话数胶囊、Namespace 状态徽章、节点副标题名称·协议、VM 胶囊状态文案、原型演示徽标/重置）。

## 目录外 import 清单（`web/src/ui/evolve/topology/`）

生产代码：

- `@cosyee/shared`（`TOPOLOGY_ROUTES`、`topologyMemberKey`、类型）— 保留。
- `../../../core/api`（`socket`）— 保留，复用 `on` 与 `onReconnect`。
- `../../../core/browser`（`uuid`）— 保留，生成新 Namespace/节点/订阅 id。
- `../../icons/BrandIcon` — 保留，其他引擎品牌图标。
- 本组资源：`./art`、`./layout`、`./dialogs`、`./network-topology.css`。

测试：`vitest`、`react`、`react-dom/client`（仅测试）。未引用旧演示文件，未引用其他组目录。

## 契约问题 / 已知限制

1. `shared/src/protocol.ts` 的 `ServerMsg` 现已包含 `{ t: 'engine.topology'; view: TopologyView }`；`topology.ts` 已直接使用 `ServerMsg` 监听，不再维护局部 `Push` 类型。
2. 虚拟机动作已包含 `install`/`start`/`stop` 三个入口（按状态/平台显示），仍走独立路由、不经过拓扑预览令牌；`stop` 可能中断会话，产品若要求纳入影响预览需扩展契约。
3. `TopologyImpact.moves.from/to` 按契约是 Namespace id 或 `null`（页面用 `namespaceName(view, id)` 显示），服务端需保持 id 语义。
4. 设计规范 baseline 已登记 art.tsx 与 network-topology.css（原因：外观按原型保留原样）；全量测试仍剩既有 `MailPanel.css no-custom-component` 失败；尚未提交。
5. `network-topology.html` 暂留待第 2 步清理；若后续要求节点卡片子标题兼容无协议或更多状态，需要同步调整 `layout.ts`/测试。
