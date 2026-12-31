---
paths:
  - shared/src/quota.ts
  - web/src/ui/sidebar/QuotaBoard.tsx
  - web/src/ui/sidebar/quotaBoardData.ts
  - web/src/ui/sidebar/walletAmounts.ts
  - web/src/ui/manage/AccountTools.tsx
  - web/src/ui/manage/account-tools.css
  - web/src/ui/manage/AccountsPage.tsx
  - web/src/ui/manage/kindUi.ts
  - web/src/ui/manage/accountFacts.tsx
  - web/src/ui/manage/LoginDialog.tsx
  - web/src/ui/manage/ManageDialog.tsx
  - web/src/ui/sidebar/AccountManagerRow.tsx
  - web/src/ui/sidebar/AccountRows.css
  - web/src/ui/designSystem/DesignPopover.tsx
  - server/src/accounts/manageRoutes.ts
  - server/src/accounts/manageMutations.ts
---

## 概要

- `KIND_UI.board` 控制看板资格，不授予查询能力；`hasQuotaData` 仍检查认证方式、地址和虚拟机位置。账号快照有 `credits` 时单独老化和展示积分与观测通道，按 `familyOfKind` 回到原账号族取样本。

- 账户弹层（`AccountMenu`）= 只读额度看板 `QuotaBoard`：标题栏「额度 · N 分钟前更新 · 刷新」→ 按服务商分组（组标题右侧写一次口径：「剩余」，DeepSeek「余额」）→ 每账号第一行名字 + 套餐 + 异常标签，下面每个窗口一条「短名 · 细条 · 紧凑倒计时 · **剩余**百分比」（Claude / Codex 取 5h + 7d 两条，Claude 模型专属周额度不进看板；Antigravity 只看 Gemini 组的 5h + 7d；Kiro 本月、CodeBuddy 积分各一条）；读取中 / 失败 / DeepSeek 金额仍是「细条 + 右侧大号数字」。侧栏弹层只有约 300px，名字独占第一行，底部只有「管理账号 ›」。刷新只取当前看板有目标的行。`refreshBoard` 最多三个前端请求并行，同键复用，失败标在该行并继续其它行，关菜单不再派下一项。服务端[采集并发](quota.md)另算。弹层里不能换号、没有模式切换和外观。
- 统一快照中的百分比未知时，卡片和看板保留窗口名、重置时间，显示「未知」而不画进度条；看板、换号和紧凑条共用 `quotaDecision`：有效窗口有未知就不推算可用或偏低，不按余量排序、推荐或告警。已用尽或上游拒绝仍判为不可用，拒绝优先，即使被拒绝的窗口自身百分比未知。看板、管理摘要和换号只用未到期窗口判断；按剩余百分比四舍五入后为 0 判用尽，换号的瓶颈同值取首个窗口；只有全部阻断窗口都有重置时间才显示最晚的恢复时间。真实已用 0% 仍是剩余 100%。余额类按金额显示。
- 数据整理在 `quotaBoardData.ts`（纯函数）：剩余 = 100 − 已用（`remainingOf`），每个窗口一条 `BoardLine`（委托 `@cosyee/shared` 的 `pickSessionAndWeekWindows` / `selectAgyBoardWindows` / `selectCodexBoardWindows` 挑窗口），`row.left` 取选中且未过期的各条最小剩余用于排序，任一有效窗口未知或没有有效展示窗口时留空；倒计时 `fmtCountdown`（`4h09m` / `2d03h`，在 `usage/format.ts`）。阈值统一来自 `@cosyee/shared`（`quotaSeverity` / `quotaRemainTone`）：已用 ≥75%（剩余 ≤25%）warn、已用 ≥90%（剩余 ≤10%）danger。红色不等同于用尽；明确阻断才显示「已用尽」或「上游拒绝」。DeepSeek 由 `walletAmounts` 按有效钱包逐币种展示，不加总、不按首项推断不足；标红取服务端 critical。管理页和快照预览通过 `accountDisplayMeta` 共用投影，金额不画百分比。组内按剩余升序。`snapshotDisplay` 按族和 id 取[快照](account-snapshot.md)来源。「N 分钟前更新」取实际显示数值中最早的 `fetchedAt`，不用检查时间。登录未知、未登录、失效分开提示。额度失败、过期、重置待确认时旧数标「上次有效值」。
- 显示名单：只显示 `showInQuota !== false` 且未停用的账号；无额度数据的账号（API Key、Pi、Codex / DeepSeek 的 API Key 账号，`hasQuotaData`）不进看板。SQLite 区分没初始化和显式空名单。前者默认全选，首次 `POST /api/manage/accounts/:kind/:id/shown {shown}` 按当时账号初始化再改，之后新增默认不显示。`quotaPanelAccounts` 是兼容投影，不再写回状态文件。
- 登录视图、摘要与事件以 `stopping` 标记取消或超时后的进程清理期。仍占用账号，只显示停止进度，可关窗、不可接回或重登。协议结束后会立即撤下提示，状态可能仍是 `waiting`，不能据此判断停止。预览用 `scene=login-stopping`。
- 管理界面的 `kindUi.ts` 只补充服务端能力之外的规则。`KIND_UI` 按 `AccountKind` 登记默认改名、过期测试、续期、探测条件、委派、安装区块、远程登录建议和重登提供方；`DELEGATE_UI` 统一移除确认、菜单与徽标的委派组名称。登录方式、位置和动作先看 `capabilities`，本机导入随当前位置的登录方式判断。登记表随 `ManagePanel` 懒加载。设备码提示只渲染登录方式的 `description`，避免与适配器重复。生产和预览共用 `accountDisplayName`，登录身份优先作标题，备注不同时单列。
- 管理账号（`AccountsPage` + `AccountManagerRow`，样式 `AccountRows.css`）：左侧服务商导航 + 右侧紧凑列表；窄于 720px（容器查询 `cz-am`）改用横向标签及全部类型入口。支持搜索身份/备注、异常与同族展示分组筛选；分组按族及 ID 解析名称。定位清筛选并聚焦账号行，不依赖线路按钮。账号类型只有选中项参与 Tab，四向键循环选择，Home / End 跳首尾；移除中或行菜单展开时不切换。行尾眼睛按钮 = 在额度面板显示（无额度数据时 disabled 并提示），`⋯` 菜单（Radix DropdownMenu）收纳全部操作：设为委派默认、设为 Kiro CLI 默认、测试连通性 / 重置探测（Antigravity）、编辑、重新登录、模型映射、改名、类型、切换（仅非 Claude 族，且仅非当前、未停用、已登录的行显示；Claude 行没有）、用作主代理、同时运行上限、用量、续期（Claude 订阅专属，调 `onRelogin` 重新授权以延长登录有效期，正常 / 临期 / 失效 / 停用态均显示）、停用 / 启用、移除。小号错误文字用 `--danger-text`，图标和色条沿用 `--danger`。登录中或状态不明不能普通移除。`ManageDialog` 兼容旧服务端时只过滤未登录的 `id === 'default'` 槽位，不按 `isDefault` 或登录状态过滤手动账号。真实本机身份隐藏时不动凭据。
- `AccountTools` 以打开时字段为基线。备注、API 标签、并发上限（留空传 null）、展示分组、看板可见性与探测开关统一保存；按变化项依次写，部分失败保留草稿，只重试剩余项，非原子事务。脏关闭需确认。维护和[模型映射](model-map.md)单独生效，不丢弃设置草稿。
- 点「移除」或「重新检查占用」才查 `GET /api/manage/accounts/:kind/:id/removal`。`RemoveConfirm` 分列运行任务、Claude 绑定会话、生效默认与回落项、委派默认。运行数取运行统计与 `operation` 租约数的较大值，不相加，后台采集不算任务。空闲回包只能修正点击时同一行的旧运行数，不能覆盖新行或登录保护。行变了、结果不合法或仍在运行须取消后重查。服务端提交时还查进程、诊断和登录占用，运行数为零不保证可移除。普通移除不删文件，彻底清理见[清理边界](account-snapshot.md)。`ManageDialog` 等服务端成功再按 `kind + id` 撤行，推进快照序号以丢弃在途的旧结果，不弹成功提示。失败保留行和原因，重试时清除旧提示。
- 异常（没登录 / 登录失效）第二行只给一个主按钮；已停用整行变淡 + 虚线「已停用」；默认收起，点行或键盘展开身份、到期、映射与额度详情，展开状态按类型与账号隔离。各窗口行（`AccountQuota.tsx` 的 `QuotaLines`，悬浮详情卡共用）按**剩余**口径：进度条为剩余，数字前小字「剩余」，Kiro 这类给了用量值的写「已用 x / y」。`⋯` 菜单每项都带图标（停用 pause / 启用 play 等），文字对齐。组标题「N 个 · M 个在额度面板」不计停用账号；没有账号的服务商保留新增入口，列表留白，不显示占位卡或空态文案；导航数量和异常点只看实际账号。组级：添加、清理重复、组模型映射（API / Kiro 组）、显式查看 kiro.rs / Kiro CLI 引擎状态（Kiro 组）。同族展示分组不改 API 类型标签或委派组。
- 外观（跟随系统 / 白天 / 黑夜）与主题包在设计系统面板的浮层里（`web/src/ui/designSystem/DesignPopover.tsx` 的 `AppearanceSection`），不在账户弹层；复用 `core/theme.ts` 的 `setThemePref`。旧 `ThemeButton` / `ThemeSwitch` 已删。
- 按钮、标签一律用组件库 `Button` / `IconButton` / `Badge`，样式只补状态修饰（spec lint 会拦自造 `*-btn` / `*-badge` / `*-tag` 类）；颜色变量用 `color-mix(var(--text) …)` 混出，不写死 rgb。
