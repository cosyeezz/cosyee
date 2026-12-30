---
paths:
  - server/src/accounts/index.ts
  - server/src/claude/manager.ts
  - server/src/claude/accountAlign.ts
  - server/src/workspaces.ts
  - server/src/http.ts
  - server/src/server.ts
  - server/src/engine/validate.ts
  - server/src/stops.ts
  - shared/src/protocol.ts
  - server/src/session/coordinator/hostRun.ts
  - server/src/engine/host/legacySession.ts
  - server/src/translate/engine.ts
  - server/src/codebuddy/gateway.ts
  - web/src/app/useSessionAccount.tsx
  - web/src/ui/header/SwitchAccountDialog.tsx
  - web/src/ui/header/accountAvail.ts
  - web/src/ui/header/AccountAvailRow.tsx
  - web/src/ui/kit/Select.tsx
  - web/src/ui/flow/StopNotice.tsx
  - web/src/ui/header/SessionHeader.tsx
  - web/src/ui/sidebar/Sidebar.tsx
  - web/src/ui/sidebar/SessionRow.tsx
  - web/src/ui/sidebar/SessionRowMenu.tsx
  - web/src/ui/prompt/PromptPanel.tsx
  - web/src/ui/composer/DraftAccountPicker.tsx
  - web/src/ui/composer/DraftEnginePicker.tsx
  - web/src/app/useEngineData.ts
  - web/src/app/useDraftModelMemory.ts
  - web/src/app/MainApp.tsx
---

## 概要

- [Agy / Pi / Codex 主会话账号](engine.md)统一由 `SessionStore.bind/unbind` 写入和解除绑定，模型偏好按引擎和账号读取。[草稿选择](../engine/frontend.md)由 `rememberedDraftEngine` 恢复上次的引擎，没有有效记忆时回落 Claude。
- 投递准备和写入前都复核运行器持有的账号代次，同编号换代也不复用。热进程已调用驱动但还在等开轮时，换号按启动中等待排空；已停止交付但结果未知的回执仍阻止换号。换号排空中断了回合时，先单独投递续接说明，再按原序逐条投递暂存消息；不能只看引擎库是否还留着 inflight。
- 消息由 `SessionMailbox.accept` 受理，投递准备时核对账号和代次。信箱按会话合并排空、换号和交接暂扣，不依赖旧进程存活。全局与单会话排空全部撤销后才解除重启暂扣。迁移转交接先加交接扣，再撤换号扣；不能安全回滚时保持暂停。关停取消投递准备和未兑现的恢复许可，旧进程退出不清接替者的运行标记。
- [额度压缩](quota.md)复用 `performAccountSwitch`，切出和切回都禁止自动续跑、投递暂存消息和 Agy 迁移失败转交接。Agy 加载后还要核对实际模型，避免 `set_model` 被拒绝后沿用旧模型。Claude 原来跟随默认账号时切回后 `unbind`，续跑和释放暂存消息也保持隐式绑定。若默认账号在此期间改变则报错，避免用错账号。

- Claude 会话绑定留在 `state.accounts.sessions[sid]`，同样由 `SessionStore.bind/unbind` 写入和解除绑定，`Accounts.boundAccount` 读取。`Accounts.resolve(sid)` **仅未绑定时**跟随生效 `active`。已绑定账号移除、隐藏、停用、失证或目录不符时保留原 id，解析失败报 409，须明确换号，不借默认账号发消息。仅在 Claude 本机历史分支（`Manager.fork`）中，来源会话无绑定、无 runner 且 `Accounts.resolveForFork` 找不到可用默认账号时，才可只复制历史，不绑账号、不启动进程。显式绑定失效仍报 409，拒绝复制。摘要用 `accountMissing` 提示原绑定不可用。草稿、重试、恢复和热进程下一次投递也要核实目标。
- 计划任务的 `payload.account` 是执行约束。Claude 投递前须核对会话原绑定、请求账号、运行器和代次，不符就拒绝。其它后端续接优先用记录的 `backendAccount`，委派默认只管新选择，不能把失效的续接改派。翻译待命进程失效后丢弃，预热后、发请求前再核代次。已发出的工作要等实际结束才释放[占用](account-snapshot.md)。
- `Accounts.setDefaultAccount(id)`（原 switchTo）更新库中 `active` 和活动配置目录，通知刷新，不停进程、不打断会话、不整页刷新。已是新会话默认账号时不重复写，停用 / 未登录 / 目录没了抛 400 / 410。
- Claude 新会话首条消息（`Manager.send` → `noteNewSessionStart`）：只有可信界面发送、确为新建且首次非重复受理成功，才把实际账号设为新会话默认账号。WS 须来自本机、有合法 Origin 且不含 `x-cosyee-agent-token` 头（空值也不可信），消息不能带 `peer`。记录默认账号时还会经 `onNewSessionStart`（server.ts）调 `StateStore.rememberModelChoice(config, account)`（写 `accountConfigs[account]` 与 `defaults` 的 model / effort）和 `setLastDraftAccount(account)`；与 `/api/defaults`、`/api/sessions/:id/draft-account` 共用同两个方法。记录失败只 warn，不影响发送。草稿选号仍走 `setDraftAccount`，先 `validateTarget`，校验不过回 error 不发消息。
- 旧数据迁移：`workspaces.ts sanitize`（幂等）把旧 `pins` 并入 `sessions`：`kind==='pin'` 覆盖 `sessions[sid]`，`kind==='once'` 只在没有绑定时写入，账号不存在的忽略；之后丢弃 `pins` 与 `mode`。
- 接口 `POST /api/sessions/:id/account {account, model?, effort?, run?, wait?, force?}`（http.ts）：
  - `account` 必填，`run` 须布尔，`model` / `effort` 须字符串。非 Claude 显式传 `model` 时，`http.ts` 先调 `claude/manager.ts` 的 `Manager.validateEngineModels` 按会话引擎和目标账号加载模型表，缺表或不含所选模型就返回 400。只给 `effort` 时沿用会话当前模型校验。传了模型或强度还须通过 `validateEngineConfig`：Pi 校验安全字符集与模型声明的可用档位，排除 unsupportedEfforts，不补四档；Agy 保留四档，Codex 保留 CODEX_EFFORTS 与 default。Claude 沿用 `validateConfig`。新切换请求返回 202 前由 `Manager.validateAccountSwitch` 同步校验。Claude 目标账号走 `validateTarget`（停用 / 未登录 400、目录没了 410），给了 `model` 还须通过 `modelAvailableOnAccount` → `modelAvailable`，否则 400「该账号不支持模型 X」。`run:true` 只在会话有 stop 记录（非 `retrying`）且没在执行时允许，否则 400。会话不存在 404。
  - 返回：已有进行中的切换且目标不同 409，目标相同回 202（`force` 顺带强制）；同账号或 `wait:true` 等完成回 200（失败回对应 code）；否则后台执行回 202 `{pending:true}`。
  - 语义：换完后会话绑定目标账号（`switchSessionAccount` 排空到安全点 → 等 runner 退出 → `bind` → 写 switchLog → `resumeSession`）；会话执行中照旧排空到安全点切换后续跑；空闲且没给 `run` 只改绑定、不执行；`run:true` 才在换完后对 stop 记录里的原消息 `executeRetry`。异常回滚绑定。`DELETE /api/sessions/:id/account` 取消、`POST …/account/force` 强制保留。
- 模型：给了 `model` → `applyModelToSession` 写 `configs` 并广播 `session.config`（Claude 用 `clampEffort` 夹取；Pi 用 `pickPiEffort` 按模型元数据保留可用值 / 尊重 defaultEffort 与声明顺序拟合，空表不猜，模型不支持可选档位时用 none；没给沿用会话强度，没变不广播）；没给 → `alignConfigToAccount`：Claude 走 `accountAlign.ts`（accountConfigs → defaults → 首模型），Pi 在目标模型表非空时保留可用模型否则取该账号 engineConfigs/首个可用模型，并按新模型拟合 effort；模型表为空时保持原配置。普通发送和重试在 `sendInternal` / `executeRetry` 中经 `alignedForSend` 对齐；重试走控制类系统头，不排入普通消息队列。额度压缩快照（stops.ts / workspaces.ts）与重启恢复保留 Pi 动态 effort，其他引擎仍按原档位规则校验。
- stop 记录：`retryCancel` 重建 `StopInfo` 时保留 `suggest / account / resetsAt`，换号弹框仍能默认选中建议账号。
- 已删接口 / 类型：`/api/accounts/switch`、`/api/accounts/mode`、`/api/accounts/auto-switch`、`/api/accounts/force-switch`、`/api/sessions/:id/account/unpin`；shared 的 `AccountMode`、`AccountList.mode / autoSwitch`、`SessionSummary.accountPin`、`accountSwitching.mode`；switchLog 与 by-account 的 switch 不再带 `mode` / `auto`。
- 侧栏规则：顶层、置顶和嵌套行按各自的 `engine ?? config?.engine ?? 'claude'` 查账号。该引擎未停用账号至少两个，或会话 `accountMissing` 且至少还有一个未停用账号时，显示账号副标题和「切换账号」。正常单账号会话隐藏两者，仍可交接，悬浮卡仍显示账号名。列表未就绪或加载失败时暂不显示行账号和相关菜单。
- 前端入口统一用 `SwitchAccountDialog`：标题栏账号常显按钮（`SessionHeader` AccountMark；会话 `accountMissing` 时即使单账号也显示）、会话行菜单「切换账号」（直接开框，无子面板；显示条件见侧栏规则）。打开 `accountMissing` 会话时 `useSessionAccount` 每次打开最多自动弹一次 `SwitchAccountDialog`（`from` 为原 id，显示「已移除的账号」）；用户关闭不选时，`Composer` `beforeSend` 在清空输入框前拦下发送并再次弹出该对话框，选完账号绑定后恢复正常。[额度提示条](handoff.md)的「切换账号执行」用 `StopInfo.suggest` 显示建议并预选账号。「压缩后继续执行」在卡内选其它账号的模型，临时换号期间隐藏普通换号提示条和强制切换按钮。会话模式下列表首项是当前账号（标「当前」），下方选模型 / 思考程度（默认 `memory[账号]` → `defaults` → 首项），按钮 [取消][仅切换][立即执行]：仅切换 = 不带 run；立即执行只在 `stopped`（有 stop 记录且没在执行）时出现，`run:true`；当前账号且模型未改时仅切换置灰。顶部「{fromCaption，默认当前会话} {账号} → {目标}」。账号行用 `AccountAvailRow`（`accountAvail.ts`）：任一额度窗口用尽即「已用尽 · {最晚重置时间}恢复」（如 5h 余 100% 但本周用尽），瓶颈窗口余 <20% 为「偏低」，否则「可用 · 余 N%」，下一行各窗口剩余迷你条；`recommendAccount` 给非当前、可用、瓶颈剩余最多的账号标「推荐」。额度取[共享快照](account-snapshot.md)，按本地时钟更新倒计时，已过重置点的窗口不参与推荐。初开和切账号都不探测登录、额度或模型。展开模型下拉才经 `onNeedModels` 按目标加载，可复用缓存和合法默认值，旧弹框、旧身份的回包不能覆盖新选择。非 Claude 模型表尚未加载时可只改绑账号，不带原账号的模型和强度。已确认模型表为空时不能提交。模型 / 思考程度用项目 `Select`（Radix，弹层挂 body，对话框是 kit `Dialog`，Esc 忽略 `defaultPrevented`）。计划审批卡与新会话底栏 `DraftAccountPicker` 用 `pickOnly`（只选账号）；底栏仍由 `useDraftModelMemory` 按账号恢复模型 / 强度（`accountConfigs`、`lastDraftAccount`）。账户菜单不再提供换号、模式与自动换号开关。

## 踩坑

- 选中 Claude 时，Agy 会话在侧栏或交接框误显示「已移除的账号」，反过来也可能丢失换号入口。原先所有行共用当前引擎的账号数量和混合名称表，同 ID 还会串名。现由 `useEngineAccountLists` 从同一快照分族投影，`rowAccountOf` 分引擎查表。换号和交接框按目标会话查原账号，加载中不凭空列表判定账号已移除。

- 换账号排空时遇到 `awaitingBackground` 不强制中断后台命令，仍受总超时约束（c442b85）。
- 前端回落到过期摘要 → `useSessionAccount` 用 `liveSeen` 记住本次订阅收到过切换事件，done / cancelled 后不再读 `accountSwitching` 摘要（c442b85）。
- plan-handoff 必须先 `validateTarget` 再改任何状态，失败时原会话不受影响（4236b73）。
- 切号只换账号不换模型 → 旧账号专属的映射别名 / 自定义型号发给另一类账号，界面显示 ≠ 实际调用 → 会话 `config.model` 必须随账号对齐（换号时先持久化新配置，不能等普通消息投递时再纠正）。
- 单会话切换完成后前端 `current.account` 滞后 → 异步分支切完不通知 → 改由 `switchSessionAccount` 完成时服务端统一标记该会话变化，路由不重复发，前端收到 `account-switch` done 就地改会话行。
- CodeBuddy 网关回显请求里的模型名，映射账号下界面永远显示别名 → 网关响应与记账改用 `resolveModel` 解析后的上游模型 id（`gateway.ts` 的 `modelName = native.model.id`）；上下文窗口按 CLI 自己的 `--model` 判断；会话悬浮卡片用 `mappedModelText` 显示映射后的真实模型。

## 关键变更

- 取消切换模式（switch / parallel）与会话级 pin / once：每个会话都能单独选号 / 换号，全局切号会打断未用尽额度的会话，并让所有会话换号后重写缓存；全局只保留「新会话默认账号」，设置它不碰任何进程。
- 换号弹框带 model 并校验：账号换了模型往往不再可用，让用户在同一步里选好并由服务端按同一判定（`modelAvailable`）拦截，避免换完再发现模型不支持。
- `run` 显式化：以前空闲会话换号会顺带重试 stop 记录，现在只有 `run:true` 才执行，避免用户只想换绑定时误触发请求。
