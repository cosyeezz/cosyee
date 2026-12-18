# J 组（网络拓扑页）进度与接线说明

## 当前进度 / 剩余事项

第三轮接手后补齐了样式、复查了预览边界、补了测试并跑完检查；未替换旧入口（`EvolvePanel.tsx` 属热点文件，由主代理接线时改），未提交。本组文件全部在 `web/src/ui/evolve/topology/`：

- `topology.ts`：模型、HTTP 与推送接入、预览/确认/冲突重放。
- `topology.css`：本页样式、断点与弹窗层级（新落地）。
- `Routes.tsx`、`Editors.tsx`、`NetworkTopology.tsx`、`host.svg`。
- `topology.test.ts`、`NetworkTopology.test.tsx`：本组单元与组件测试。

检查结果：

- 类型检查：`npx tsc -p web/tsconfig.json --noEmit` 通过（无输出，本组目录 0 错误；运行时组外也无报错）。
- 本组测试：`cd web && npx vitest run src/ui/evolve/topology` —— 2 个文件、26 个测试全部通过（连续 3 轮）。
  - `topology.test.ts`（12）：连接/推送/重连/销毁、预览确认与令牌不入快照、blocked/locked/删除替换校验、密钥失败不回显、预览/应用 409 与推送重放、同版本状态推送、vm/test 迟到响应不覆盖推送、评审打开时拒绝独立操作。
  - `NetworkTopology.test.tsx`（14）：添加节点/订阅的密钥不进入 DOM、预览→确认带令牌应用、冲突提示重新预览及影响按停止/重连分组、虚拟机安装单独确认与进度推送、节点列表搜索分页、Routes 锁定成员禁拖并显示原因、未锁定成员拖入 Namespace、移动编辑器锁定提示；`ResizeObserver` 真实浏览器路径（假实现记录被观察目标并断言是 Element、挂载不抛错、内容与线路正常渲染、卸载断开）；挂起帧在卸载前取消且卸载后不再调用 setState；同一组件换布局不同视图后重新测量并更新线路数量与端点；`vm.kind === 'none'` 不显示安装/启动入口、显示不可用及原因，且 `installing`/`starting` 不显示进度条。
- 设计规范：对 J 组文件单独跑 `node server/src/uiDesign/assets/scripts/ui.mjs spec lint --root F:/Cosyee-engine --files ...` 为 0 违规。整仓 `designSpec.test.ts` 的 baseline 检查当前仍因 `web/src/ui/mail/MailPanel.css` 的 `no-custom-component` 从 0 增至 20 而失败，与本组无关，未改。
- 真实浏览器验证：在系统临时目录复制 `web`/`shared` 与实际依赖目录搭独立副本，用 Vite 独立空闲端口（`strictPort`，配置中不代理到用户服务）并由本地 mock 的 `GET /api/engine/topology` 返回完整 `TopologyView`，渲染真实的 `NetworkTopology`（未绕过组件代码）。用指定的 `chrome-headless-shell`（`--no-proxy-server`、独立临时 `--user-data-dir`）验证 1280×900 与 390×844 的深/浅色 4 组：页面渲染出完整拓扑内容和连线，控制台无错误/异常/错误级日志，`scrollWidth === clientWidth` 无横向溢出；截图保存在系统临时目录 `%TEMP%\cosyee-j-shots\topology-desktop-1280-light.png`、`topology-desktop-1280-dark.png`、`topology-narrow-390-light.png`、`topology-narrow-390-dark.png`。
- 回退验证：临时还原改动前备份的 `Routes.tsx`、`NetworkTopology.tsx` 后，新测试 3 项失败（`ResizeObserver.observe(null)` 抛错、两处 `kind: 'none'` 仍按旧 `state` 显示），无头 Chrome 复现 `TypeError: Failed to execute 'observe' on 'ResizeObserver': parameter 1 is not of type 'Element'` 和整页空白（`%TEMP%\cosyee-j-rollback\old-white-desktop-1280-light.png`）；恢复修复文件后 sha256 与还原前一致。
- 配色：直连沿用 `--dot-running`、代理沿用 `--accent`，暂保持不变；主代理将另行请用户确认。
- 剩余：主代理接线时替换旧入口；I 组服务端接口合入后联调真实 HTTP/WebSocket（真实浏览器布局已用 mock 视图验证）；若要求停止虚拟机入口，需先补契约与确认流程。

## 接手时的页面

- 顶部去掉演示重置和实例启停。工具栏左侧显示虚拟机状态与进度，右侧放刷新和节点管理。
- 主图沿用直连、代理两组和宿主机插图。名称、活动数、端口、出口节点按列对齐，保留电流、拖动和点击改线。窄栏需为锁定原因和长名称留出换行空间（`topology.css` 在 860px 以下隐藏 `.nt-host` 并改为纵向，Routes 的 `trace` 通过 `host.offsetWidth` 随之切到纵向连线）。
- 节点与订阅用分页列表，新增凭据只写。预览弹窗按停止与重连分组，需要盖过网络面板（`.nt-overlay.ui-dialog__scrim` 的 z-index 已设为 200，高于 EvolvePanel 的 105），确认前不能修改拓扑。

## 接线步骤

1. 替换入口：`web/src/ui/evolve/EvolvePanel.tsx` 的 `import { NetworkTopology } from './NetworkTopology';` 改为 `import { NetworkTopology } from './topology/NetworkTopology';`；调用处 `<NetworkTopology active={topologyActive} />` 不变（导出签名仍为 `{ active: boolean }`，非激活时卸载组件并清理订阅、在途请求和未确认输入）。
2. 旧代码清理：替换后 `web/src/ui/evolve/NetworkTopology.tsx`（旧 iframe 演示包装）和 `web/src/ui/evolve/network-topology.html` 可删；本次未改这两个文件，也未改 `EvolvePanel.tsx`。
3. 服务端（I 组）按契约提供 `TOPOLOGY_ROUTES` 五个路由和 WebSocket 广播 `{ t: 'engine.topology', view }`。页面用同源相对路径 fetch，`cache: 'no-store'`，带 `AbortSignal`；请求头只有 `content-type: application/json`，沿用现有同源鉴权，若网关需要额外头在 `topology.ts` 的 `request()` 统一补。
4. WebSocket：页面复用 `web/src/core/api.ts` 导出单例 `socket` 的 `on` 与 `onReconnect`；断线重连后重新拉取视图。`shared/src/engine/topology.ts` 已从 `shared/src/index.ts` 导出。
5. 独立接口：节点测试 `POST test` 与虚拟机 `POST vm` 不走预览令牌；页面在虚拟机安装/启动前单独弹确认框。虚拟机停止入口未提供。
6. 服务端未就绪时页面显示加载失败与重试，不显示旧演示数据。

## 目录外 import 清单（`web/src/ui/evolve/topology/`）

生产代码：

- `@cosyee/shared`（`TOPOLOGY_ROUTES`、`topologyMemberKey`、`ServerMsg` 及拓扑/契约类型）— 保留，第 2 步不删。
- `../../../core/api`（`socket`）— 保留，复用应用 WebSocket 与重连通知。
- `../../../core/browser`（`uuid`）— 保留，页面生成新 Namespace/节点/订阅 id。
- `../../icons/BrandIcon`、`../../icons/Icon`、`../../kit` — 保留，通用图标与组件库。
- `./host.svg`、`./topology.css` — 本组资源。

测试：`vitest`、`react`、`react-dom/client`（仅测试）。未引用旧演示文件，未引用其他组目录。

## 契约问题清单

1. `shared/src/protocol.ts` 的 `ServerMsg` 没有 `{ t: 'engine.topology'; view: TopologyView }`；`topology.ts` 暂定义局部 `Push` 类型并监听 `ServerMsg | Push`。需主代理把该帧并入 `ServerMsg`，之后可删 `Push`。
2. 虚拟机路由 `POST /api/engine/vm` 独立于拓扑预览/确认：`TopologyChange` 没有 vm 操作，`TopologyImpact` 也没有虚拟机影响与令牌，页面无法预览安装/启动会停止哪些会话；`action: 'stop'` 可能中断会话，页面没有提供停止入口。请确认保持独立确认还是纳入影响预览/令牌，以及是否补停止入口。
3. `TopologyConflict` 的约定是 409 返回最新视图与可选影响；页面兼容 `response.status === 409` 或 `error.code === 'CONFLICT'`，带 `impact` 时直接用新令牌重新确认，不带时提示按最新视图重新预览。请服务端保证两种情况下 `view.version` 与 `impact` 对应同一版本。
4. 页面依赖 `TopologyView.version` 只在配置变化时递增：同版本推送只刷新状态/延迟/进度，不打断已预览确认；版本变化才让旧确认失效。若以后锁定原因、成员归属等影响可应用性的数据走同版本推送，页面会在 `receive` 中重新描述并因 `invalid` 清令牌，但不会自动刷新已显示的影响预览；这类变化应升版本。
5. `TopologyView.vm.kind: 'none'` 与 `state` 的组合未在契约里限定：页面已按 `kind === 'none'` 显示「不可用」并隐藏安装/启动入口，优先显示 `vm.reason`，缺省兜底「当前平台不支持 Linux 虚拟机。」；请服务端仍尽量返回 `unsupported` 并给出明确原因。
6. `TopologyRequest.changes` 支持批处理，但页面当前每次只发一个 change（`preview(change)` / 确认时沿用同一批）；若第 2 步需要一次提交多步操作，需要扩展模型入口。
7. `TopologyMemberInfo.icon` 的取值需与 `web/src/ui/icons/BrandIcon.tsx` 的 `BrandKind` 对齐；页面只识别 `claude/api/kiro/agy/codex/codebuddy/dsh/pi`，其余回退通用图标。

## 预览边界与安全点

- 确认前只发 preview，不发 apply；apply 必须带预览返回的 token，模型把 token 只放在私有字段，不放进 React 快照、持久化状态或错误文案；取消、关闭、重连清理、版本变化都会清空令牌。
- 节点 `uri` / 订阅 `url` 只写不读：输入框 `type="password"`、`autoComplete="new-password"`；多行 Clash YAML 粘贴只存组件 ref 内存，输入框显示掩码；提交后清空内存与输入框；新增失败时统一显示「未能添加，请检查输入和网络后重试。」，不回显服务端消息中的输入内容。
- 删除节点/订阅时，若有 Namespace 引用，编辑器要求选择替换节点或「未接线 · 阻断网络」，本地 `describe` 也会拦截缺失替换、替换成自身或同订阅节点；`replaceWith: null` 明确断开并提示阻断。
- 成员影响分停止与重连两组展示会话（标题、引擎、账号名、运行中标记）与浏览器（名称、页签数）；`blocked` 时确认按钮禁用并显示原因。
- `locked` 成员按钮 `disabled`、`draggable={false}`、显示锁定原因和 aria-label；`dropChange` 再查 `!info.locked`；移动编辑器禁用绑定按钮并显示原因；模型对锁定成员直接返回 invalid，不发 preview。
- 性能：节点/订阅列表本地搜索、每页 20 条，筛选结果用 `useMemo`；拓扑线路在 ref 挂载后的 `useEffect` 中首次测量，`ResizeObserver` 监听 `.nt-graph` 根节点及 `.nt-space`/`.nt-node`/`.nt-host`/`.nt-direct`/`.nt-members`/`.nt-proxy` 元素，变化时用 `requestAnimationFrame` 合并测量，卸载或布局变化时断开观察并取消帧，不开启逐帧测量；推送只更新视图。

## 本次复核并修正的边界

- `Routes.tsx` 的 `Wiring` 原来在子组件 `useLayoutEffect` 里直接读父级 `graph` ref 并 `observe`，首次挂载时 ref 尚未挂上导致真实浏览器抛 `TypeError` 白屏；改为 `useEffect` 中先取 `graph.current` 并判空，再用 `requestAnimationFrame` 测量并只观察实际 Element，卸载/布局变化时断开观察并取消帧。
- `Routes.tsx` 的连线总线坐标原来重复加了 `bounds.left`，导致图形容器非全屏时连线偏右；改为相对容器坐标。
- `NetworkTopology.tsx` 的虚拟机工具栏补上 `vm.kind === 'none'` 判断：不显示安装/启动入口，显示「不可用」及原因（缺省兜底说明）。
- `topology.ts` 删除操作的本地校验补充了替换目标合法性（不能是被删节点/同订阅节点）、仍有 Namespace 引用但没给 `replaceWith` 时拦下；无效预览会清空旧的待确认请求和令牌。
- `Editors.tsx` 的 Catalog 筛选加 `useMemo`，避免无关推送重渲染时对长节点列表重复过滤。
