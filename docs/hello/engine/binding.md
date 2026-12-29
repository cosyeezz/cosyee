---
paths:
  - server/src/session/bindingSegments.ts
  - server/src/session/coordinator/engineSwitchJournal.ts
  - server/src/session/switchDelivery.ts
  - server/src/session/switchTarget.ts
  - server/src/accounts/database.ts
  - web/src/ui/header/switchEngineChoices.ts
  - web/src/ui/header/SwitchEngineDialog.tsx
  - server/src/session/coordinator/handoffStore.ts
  - server/src/session/store.ts
  - server/src/session/store.test.ts
  - server/src/server.ts
  - server/src/engine/validate.ts
  - server/src/claude/manager.ts
  - server/src/workspaces.ts
  - server/src/accounts/index.ts
  - server/src/sessionConfig.test.ts
  - server/src/http.ts
---

## 概要

以下路径相对 server/src。

- `ContextUpdates` 在引擎库装配时恢复日志，分叉、回退先校验段锚点。重建事务内 `EngineSwitchJournal.commit` 给计划，`BindingSegments.apply`、绑定换代、排队消息携带与恢复令牌共库提交；更新不触发也不等待纪要整理，缺说明直接用段锚点；网页直接重建只校验目标可用性，整理账号失效或旧模型不可用不阻塞。不能凭同引擎推定原生身份连续，生产换号、换模型及 `handoff` 目标交给 `Manager.rebuildSegment`；`assemble.trial` 在目标账号启动隔离驱动，关闭后才释放旧主引擎，不发送测试轮。运行库为正式绑定依据，`syncSegment` 经 SessionStore 同步配置，启动重放 committed/configuring。分叉校验活动段与锚点，意图保存 `sourceSeq`，正常复制和重启补办都只读该段原生编号或分段投影，校验行内身份，不回退首段。按截止点只读拼入此前封存的段，旧记录无 until 时按分叉时间限制历史，不扩展费用归属。后续段无 native 时 `assemble` 禁止认领首段文件，Claude/Pi 以 `newNativeId` 新建，正式编号和段目录同事务保存。首个可控文本按真实信箱回执预留路径式纪要与委派重查，未送释放、未知重发换键、确认消费；Claude 可先投递再补号。`numericSegmentHistory` 将段序号和文件行号编码为安全整数游标，`segmentUsage` 按主请求回合与物理文件归段去重。活动非零段的首轮若被 `Store.branch` 删掉，读出为空、下次开轮可重记，关闭段不追溯。重建受理后保留来源身份、版本和排空代次；排空即使撤销也使旧请求失效。释放前和提交事务内复检当前目录、账号记录、来源绑定及试开证明，不认请求回显、旧凭据或更早封存段编号。Pi 试开首、末两次 `get_state.sessionFile` 必须均与隔离文件一致，不能靠启动参数补号；模型和显式强度取末次回读（`off` 对应 `none`），本机和 VM 同传，未指定不设置或要求回读强度。模型、显式强度或 ultracode 未证实均拒绝。路由账号和账号记录代次不是实际主体与授权版本；目前七家都缺独立身份和授权版本对照，`assemble.trial` 标为 `unknown`，即使 Pi 配置回读成功也不能释放旧实例或提交。Claude 临时启动还缺原生号；`bindNative` 禁止补入本会话试开编号。`carryQueue` 只重建已有 `meta.config` 的引擎字段，缺省继续跟随会话，保留权限、顺序与暂扣，不替信箱改回执。`checkSwitchTarget` 用 `AccountDatabase.resolveMovedToResult` 的类型化结果、缓存目录和已知位置复检，仅独占操作阻塞。`SwitchEngineDialog` 保留失效的显式选择，重选前禁止确认。预检结果的 `target` 必须是请求发出时的完整选择（含整理账号），不匹配时仍等待。失败须带递增的 `attempt`，取消只发一次，进度变化后解锁。

- `session/coordinator/handoffStore.ts`（`HandoffStore`，历史已确认异号链寻址与恢复）在传入的 SQLite 连接建 `handoffs` 表，按来源和确认编号判重。保存说明时固定目标会话号、消息号和委派通知引用。`recover(dropWriter, delivery, latestTurnId)` 丢弃整理轮并标中断；`prepared` 有明确失败原因则 `waitUser`，再次发起时 `reusable` 核对来源回合，可沿用原编号改选目标。无失败原因时仅 `lastTurnId` 与来源最新回合一致才续投，否则标中断。`delivering` 先查信箱、不明则 `waitMailbox`，`delivered` 清正文只补确认，委派落盘后才 `done`。旧意图用 `legacyHandoffRecovery` 判定收尾。永久删除时保留已确认异号边、清正文，防止错误退回旧地址。不替代 `handoffOrigins`。

- `session/store.ts`（`SessionStore`）是会话绑定、配置与来源关系的唯一写入口，不改变物理文件与字段格式：非 Claude 引擎绑定原子写 `~/.cosyee/session-engines.json`（随 `cosyeeHome` 变化），Claude 账号绑定（`accounts.sessions`）、`sessionConfigs`（含 `unknownSessionConfigs` 清理）、`forks`、`planOrigins`、`handoffOrigins`、`sendOrigins`、`sessionPeers`、`sessionCreatedBy` 经 `StateStore` 写 `state.json`；`remove(id)` 一次清掉上述全部条目。原 `engine/sessionEngines.ts`、`server.ts` 中的对应闭包、`AccountManager.bind/unbind` 与 `workspaces.ts` 中对应写方法已移除；引擎 ID 判定统一使用 `@cosyee/shared` 的 `isMainEngineId`。
- `AccountManager` 不再直接写 `accounts.sessions`，只经注入的只读回调查询 Claude 绑定账号与占用集合，并提供 `isAccountAvailable` 给 `SessionStore.bind` 校验。
- `SessionStore.binding(id)` 缺项时返回 `claude` 并附带 Claude 绑定账号；遇到当前版本不支持的引擎字符串，`hasEngineBinding` 仍为真，`binding` 和落盘保留原 `engine`、`accountId`、`nativeId`。`requireKnownBinding` 在执行前用 `isMainEngineId` 收窄类型，未知绑定在解析账号前报错。相同内容重复写入不触发落盘。
- `session-engines.json` 异常分级处理：
  - **暂不可读**（`ENOENT` 以外的占用/权限/IO 错误）：短暂重试有上限；仍读不出则进入只读降级，Cosyee 照常启动，内存用引擎库记录供查询且**绝不写原文件**；后续任何写入或续跑前先重读，恢复可读时以文件内容为准（文件优先于引擎库），仍读不出则报 `UNREADABLE_BINDING_ERROR`，绝不当 Claude 续跑。
  - **损坏**（非法 JSON、顶层非对象或单条非对象/缺字符串 `engine`；保留键 `__rebuilt__` 不算坏条目）：必须先留出 `session-engines.json.corrupt-<时间戳>` 副本并核对字节一致后才覆盖原文件；副本留不成则停留在只读内存模式，绝不覆盖原文件，后续写入前再试留副本。单条损坏时保留其他好条目、只从 `engine-v2.sqlite` 补坏条目；整体损坏时重建全部非 Claude 主会话（取 `account.type`、`account.accountId`、`native.id`，排除临时与非 chat 会话）。引擎库读不出时写入 `__rebuilt__.dbIncomplete: true`，后续 `resolveExistingBinding` 补查到非 Claude 绑定时立即写回绑定表并持久化，下次启动引擎库可读时一次补齐缺的绑定并去掉该标记。重建后写不进原文件时照常启动，内容留在内存并置待落盘标记，下次任何写入（即使内容相同）均先落盘。正常写入采用先算新表写盘、成功后再换内存的方式，写盘失败不污染内存，同内容重试会再次写盘。
  - **降级期列表与执行**：重建或暂不可读状态下，未确认引擎的会话 `binding()` 返回 `unknown`、`knownEngineId()` 返回 `undefined`（列表按未知显示，不标成 Claude）；`ManagerOptions.sessionStore` 必填，所有会启动或续跑进程的执行入口均先经 `resolveExistingBinding` 确认（有非 Claude 绑定、引擎库记录或 Claude 转录才放行，否则报错）；新会话草稿不受影响。永久删除（`Trash.purge`）在删第一个文件前调用 `SessionStore.assertEnginesWritable()` 预检，不可读或副本未留成时整组中止不删任何文件；启动恢复（`Manager.recoverOperations`）逐条捕获意图异常，保留失败意图并标未读，继续恢复其余意图；定时任务（`entries.scheduled`）投递前若无法确认引擎，返回 `unavailable` 带明文原因（按失败计，不报「无法确认是否送达」）。
  - **已知局限**：损坏重建后检查 Claude 转录时只查当前存在的 Claude 账号目录；若某历史 Claude 会话只存在已移除账号的独立目录中，重建期可能无法确认而报错，与 Cosyee 正常运行时对已移除账号会话的行为一致。
- `workspaces.ts` 加载 `sessionConfigs` 时，显式字符串引擎未通过 `isMainEngineId` 就先分流。即使模型名是 sonnet，也只把模型非空、effort 合法的配置放入 `unknownSessionConfigs`（effort 只接受 `ALL_EFFORT_VALUES` 中的已知值，不套用 Pi 的动态语法），保留 `engine`、`model`、`effort` 和有效的 `ultracode`、`permissionMode`。Pi 的 effort 按安全字符集 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` 保留动态值（含 none/minimal/自定义），其他已知引擎仍按原档位规则（Codex 含 `CODEX_EFFORTS` 与 `default`）；`engineConfigs`、`sessionConfigs`、`handoffPrefs` 与额度压缩快照都不丢已有 Pi 配置。保存其他会话时合回磁盘 `sessionConfigs`，显式清除该会话时由 `SessionStore.deleteConfig/remove` 一并删除。
- `SessionStore.configOf` 返回浅拷贝防御副本，并在已知绑定引擎与配置引擎不一致（如草稿换引擎中途崩溃）时返回 `null`（不删库中旧记录），由 `Manager.defaultFallbackConfig` 按引擎生成兜底配置，避免非 Claude 会话拿到 `sonnet`；绑定未知（损坏/不可读）时原样返回。`SessionStore.setConfig` 先用 `knownEngineId` 检查绑定，未知时保留原配置；去重比较引擎时将缺省值视为 `claude`；每次写入重插末尾保持 LRU 顺序，超过 `MAX_SESSION_CONFIGS` 时按最久未用淘汰，带 `permissionMode` 的条目豁免淘汰。会话额度查询先检查持久化绑定，未知时直接返回 null，即使请求显式指定引擎或账号也不查询凭据或调用 CLI。
- 草稿创建与首条 send 都经过 `Manager.validateSessionConfig`（`claude/manager.ts`）。省略 engine 沿用绑定。只允许尚无绑定（或首条消息全部失败退回草稿、从未成功开过轮）且无正式 runner、档案绑定和历史的草稿改引擎；换引擎不沿用旧引擎账号，切回 Claude 时清除旧引擎绑定。非 Claude 草稿校验后写账号，已有 nativeId 或档案绑定时不能借草稿改账号。
- `validateEngineConfig` 对 Claude 调 `validateConfig`；Agy 要求非空模型，账号模型表非空时命中，effort 限 low/medium/high/xhigh；Codex 接受 `CODEX_EFFORTS` 与 `'default'`，模型表非空时命中；Pi 始终校验 effort 的安全语法。模型表缺失或为空时不做成员判断；表非空时必须命中模型，先排除 `unsupportedEfforts`，再看 `efforts`：未声明不再限档，`[]` 只接受 `none`，非空则必须命中声明值。permissionMode 可省略或选 auto、plan（`engine/validate.ts`、`claude/manager.ts` `validateSessionConfig`/`validateEngineModels`）。基础校验不等于请求准入：非 Claude 默认设置、交接、显式指定模型的换号另经 `validateEngineModels`，须命中目标账号实际模型表，空表不能通过。`pickPiEffort` 保留可用值、尊重 `defaultEffort` 与声明顺序，模型不支持可选档位时落回 none。
- 正常服务把 [DualApplication](local-dual.md) 传给 Manager。Claude 仍经 `createRunner` 做账号准备，Claude 和 Codex 在 `buildRunner` 中创建新版会话外观，复用原 hooks 和账号租约。`onNativeId` 经 `SessionStore.bind` 更新绑定，Agy 保存原生 sessionId，Codex 保存 thread.id，Pi 保存会话文件路径，初始指向数据目录的 `pi-sessions/<id>.jsonl`。
- [额度压缩](../accounts/quota.md)按快照恢复原来的 accountId，包括原本省略的情况。反向迁移成功时保留最新 nativeId。Agy 复制会话数据库，Codex 复制 rollout，Pi 沿用会话文件。

## 踩坑

- 同号重建未选强度，Pi 目录只有具体档位时也应能试开。`Manager.rebuildSegment` 保留缺省，`ContextUpdates` 初检和复检均走 `checkRebuildTarget`：缺省或 `default` 只校验模型，仍比对完整目录快照。日志的 `default` 不代表观察值，`assemble.trial` 不传具体档位，不继承来源或补 `medium`。显式 `none` 和其他具体档位仍校验支持性与本次回读。普通 `checkSwitchTarget` 不变；身份、授权或模型未知仍不得提交。

- 草稿退回、改绑和删除都查任意回合，包括已结束回合；不能用仅查未结束回合的 firstTurn 判断是否有历史。查库失败保留原绑定，旧实例尚未退出时拒绝改绑，退出后才在事务中复查回合及待发消息再清理。退回标记仅在内存中，重启后不据此放开已有绑定。
- 本机双引擎的草稿可能在首次发送前更换引擎。刷新上下文时只读静态目录和对应引擎的工具清单，不能为了探测先认领 Claude 编号。未确认、压缩暂扣或旧实例替换期间，换号预检和实际执行都要检查当前状态。永久删除走 [本机宿主](local-dual.md) 的整组校验，不能仅凭没有 JSONL 就清掉原生绑定。

- 重启后 Pi 配置丢失 → provider/model 含斜线，套用 Claude 模型正则会跳过整条记录 → 239c89a4 加载 sessionConfigs 时按 engine 校验并保留引擎字段（workspaces.ts 的 `sanitize`）。

## 关键变更

- Pi 同号重建的 `default` 只在提交请求、活动段与运行行仍匹配时表示未指定。宿主查目录不拿它匹配选项；正式开段及重启续接在驱动启动边界传 `null`，不重置、不自动选首档。信箱保留完整配置，应用首件时仍按运行行的 `default` 对比，不把回读当请求。单测覆盖提交后冷开与队首投递，不证明账号授权已接通。

- 0b1e5d7e 用缺省绑定兼容历史 Claude 会话，旧数据无需逐条迁移（现收口至 `SessionStore.binding`）。
