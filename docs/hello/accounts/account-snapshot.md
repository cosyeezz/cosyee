---
paths:
  - shared/src/accountSnapshot.ts
  - shared/src/subagentAccountPatch.ts
  - server/src/accounts/database.ts
  - server/src/accounts/account-migration.ts
  - server/src/accounts/route.ts
  - server/src/accounts/place-backfill.ts
  - server/src/accounts/account-state.ts
  - server/src/accounts/account-snapshot.ts
  - server/src/accounts/account-service.ts
  - server/src/accounts/account-collector.ts
  - server/src/accounts/account-observation.ts
  - server/src/accounts/sources/
  - server/src/accounts/account-purge.ts
  - server/src/accounts/subagent-accounts.ts
  - server/src/accountSnapshotRoute.ts
  - server/src/kiro/service-admin.ts
  - web/src/core/accountStore.ts
  - web/src/core/accountView.ts
  - web/src/core/accounts.ts
  - web/src/app/useSubagents.ts
---

## 概要
- [客体账号](guest-credentials.md)没有宿主目录。SQL 的 guest_generation 与采集代次分别维护；快照不下发挂载引用。已绑定 VM 的旧 Claude / API / CodeBuddy 行在重登前按 invalid 投影。

- Kiro 重登在同一条 `api` 变更中提交配置和 `identityHash`，两者同时变化也只增加一代；两者都未变时显式 `invalidate`。同批 `observe` 写入原代次加一，旧代结果不再有效。仅 Kiro 配置接受这个可选字段，`null` 清空，省略保留原值。
- 账号以 `(family,id)` 定位。`claude / agy / codex / codebuddy / dsh / pi` 六族可重名，`default` 也要带族。订阅、普通 API、Kiro、CodeBuddy 主代理都在 Claude 族。`accounts.sqlite` 管登记、顺序、目录、指针、停用、隐藏、并发、看板、分组、映射、代次与观测。`StateStore` 按提交更新内存兼容字段，不再把这些字段写回 `state.json`。后者保留 `migrationId`、`accounts.sessions` 和其它业务状态。[离线回退](../../account-sqlite-rollback.md)要先停写、排空并干净关闭，再用同次封存的最新精简状态和已核验的库副本调用 `db.prepareRollback(current)`。首次备份即使与当前导出同为 v1、迁移 ID 相同，也不能代替当前库，否则可能带回已彻底清理的账号。
- `AccountService` 启动从库建索引，`GET /api/accounts/snapshot` 只从内存生成展示快照，不查库、不读账号文件、不探测登录或额度。[订阅目录的配置冲突](api-accounts.md)由后台采集到该账号时异步核实，不在快照读取时扫描。提交后按变更键和受影响的关联项更新，包括重复胜者、组映射跟随者、生效默认和移除记录。运行态信号合并后只提交有变化的投影，不伪造登录或额度采样。七个委派后端的安装信息和版本用装配、组件变更及预热成功回调维护，投影不逐个调 `status()`。这不等于启动、[后台采集](quota.md)或实际执行不读文件、不起进程。
- 账号列表和快照不含登录进度。进行中的登录看 `GET /api/manage/logins`，变化由 `accounts.login` 推送。CodeBuddy 本机导入状态在初始化、账号变更及显式查询时由 `localImportStatus()` 采样，快照读取最近结果；Kiro 导入可用性由管理入口调用 `importAvailability()`。
- 展示只取白名单字段，不下发目录、凭据、完整地址、授权链接或原始异常。账号行的 `login` 区分未知、未登录、失效、已登录，检查时间不等于成功登录时间。`active` 和委派默认看服务端生效标记，不从偏好或首行推算。展示不授权，实际启动、续接、发送还须复核目标及身份。重登、换身份、隐藏、停用或移除前发出的旧代结果不能写回。单纯停用再启用会换代，但不等于换人，不借此清掉有效历史或路由限额。

- 首次迁移仅向状态文件发布清洗后的 `accounts.sessions`，不把原始非法绑定合回；原始备份保留供离线核查。删除提交或跳版重建后，`accountHandoffPrefs` 按来源、目标引擎对应的账号族清理交接偏好，跨族同 ID 不误删；内存立即更新，状态文件沿用排队保存，历史会话绑定不随偏好删除。

### 增量和补读

- 快照、单项刷新和 `/api/manage/` 管理接口只允许界面会话访问。WS `accounts.delta` 与 HTTP 变更回执共用提交帧。以操作开始时的版本为基线，一帧给 `delta`，多帧给 `delta: null` 和 `deltas`，最多取最近 128 个连续帧，可能夹有其它账号的提交。历史不够、断链或只能确认提交版本时给 `revision` 和 `delta: null`，不因缺增量重做写操作。投影更新或广播失败就清历史、从库重建。重建失败期间快照读报 503，服务仍开着时 5 秒后再试。
- Web 先校验整链，再从本地版本接上。已收版本跳过，同一提交先到 WS 或先到 HTTP 都只应用一次。按集合校验增删键，软移除可同帧从 `rows` 删除、加入 `removed`。未变行复用。缺口、坏帧、旧接口无版本回执或 `proxy.state.accountRevision` 领先时合并补读。在途增量按新基线重放，仍落后最多再追读一次。服务端重建成功发的零基线空帧只提示补读，不能凭空推进数据。
- `useAppAccountSnapshot` 在 bootstrap 成功后按主目录与授权周期订阅。断线重连补读，切目录、失权或重新授权先屏蔽旧视图，再清订阅、缓存和在途回执。旧请求的成功、错误或迟到的失权响应不能覆盖新身份。打开[管理面板](account-menu.md)、热切会话不逐族查登录、刷额度或预拉模型。

账号目录核验根据 `kindOfRecord`、`ACCOUNT_KIND_ENGINE`、`ownsVmDirectory` 判断隔离归属，不代替位置选择。API 随 Claude，Kiro 共用 Claude 表但目录归 `kirocli`，检查旧节点绑定时两种引用都要看。`familyHasVmDirectory` 只用于防止同族隔离凭据被误当成本机凭据。拓扑由 `AccountSnapshotIndex.topologyAccounts()` 单独投影，目录只在进程内弱关联，不进入账号快照或拓扑响应。

### 展示和委派
- `sources/index.ts` 按存储族选择来源。各来源负责观测解析、公开行白名单、委派候选和清除依赖；索引仍负责去重、排序和增量更新。账号库给 Claude、Agy、Codex 预留 `default`。快照和管理列表共用 `present`：预留槽位不是账号，只有支持本机身份的 Claude、Codex 在确认登录后才展示；手动登记的账号不会因登录失效被过滤。隐式本机配置仅适用于 Claude 引擎。
- `identity` 对六种 API 登录按账号编号分桶，同密钥不会隐藏或计为重复。CodeBuddy 主代理映射仍看来源编号。`perPlace` 只控制历史授权记录的展示去重，不是新登录的查重范围。Codex、Pi、CodeBuddy、DeepSeek 按位置展示历史重复授权；有虚拟机账号且本机未安装时，本机行不参与默认选择。虚拟机未观测登录状态不等于登出，仍可候选，停用行除外。

目录受阻或隔离时，Claude 列表按登记元数据保留 API、Kiro 和 CodeBuddy 来源标记，不读私有配置，也不把这些行当订阅去重。

非默认账号的目录归属与运行位置分开保存。登录和 API 新建先异步核验真实目录，再随账号提交。同步登记、恢复和旧库补验期间保留登录观测、会话绑定与额度历史，不提供运行或推荐资格。数据库按账号独立通知核验完成，启动不等待所有目录；八路并行，五秒超时释放名额，含迟到解析共最多十六路。失败状态只在内存，迟到结果仍属原任务才接纳；仅后台核验写事务临时设 `busy_timeout=0`，通知同步监听器前恢复 5000 毫秒。写锁重试从 250 毫秒倍增至 30 秒，不占核实名额。手动刷新和换号可触发失败目录补验，同账号间隔至少 30 秒。真实归属与明确选择冲突时不改选择，不用本机方式访问该目录。Kiro 快照在目录受阻时不调用运行态回调；生产回调仅对 `readable` 返回的 VM 账号检查 Kiro 隔离根，保留重解析点防护。`placeOf` 只返回可用位置；登记选择由 `selectedPlace` 查询。核验中、失败或冲突时，各族列表保留当前选择和历史，运行引用、签到原始列表、网关与换号不能放行。升级补验时发送消息返回可重试提示，委派不绕过仍在核验的指定或默认账号；中断恢复与定时执行等待对应账号的核验任务，不等待其他账号。

每类账号行都必须返回 `place`（`host`、`vm` 或未选的 `null`），不能省略。本机和虚拟机账号共用列表；未选位置的行保留展示，不进入默认池和委派候选。新建时指定位置，重登按库中位置选登录器，不能通过重登改位置。Claude、Agy、Kiro 服务的 `isolated(dir)` 只检查各自的隔离目录，不代替账号 `place`；重登时两者不一致必须拒绝。

- `POST /api/manage/groups` 只改同族展示分组，不影响 [API 类型映射](model-map.md)或路由。委派按 `claude / api / kiro / kirocli / agy / codex / codebuddy / dsh / pi` 九组独立选默认。
- `POST /api/manage/delegate-default` 以 `group` 和 `accountId` 明确指定委派组和默认账号，不按账号反推组。
- 公开候选从可见行投影，排除停用、已退出和失效。Claude、Pi 和本机默认必须确认登录，其它族部分未知状态兼容旧 `null`。Kiro CLI 另看安装和本代原址核验。已核为非旧版且登录可选时，代理未就绪或凭据未知仍可能保留候选，不算确认可用。凭据明确缺失或停用则排除。
- 公共候选及路线用独立的 `accountOptionsRevision`，不套用账号库 `revision`。`subagents.changed.accountPatch` 按组和账号增删、定位，必要时带路线。配置回执不能倒盖较新的候选。旧通知无补丁仍读完整委派状态，补丁断链或不合法时补读，重连丢旧基线再取全量，不拿旧连接序号拦新结果。公开投影只用已有模型信息，不代替真实委派选路和执行校验。启动未完成或停机时不回退到读取凭据的运行候选。停机期间本实例不再提供委派账号候选，并解除快照订阅，避免回调访问已关闭的账号库。默认委派路由和 Claude 账号解析按实例注销，旧实例退出不清除接班实例的注册。
- 子代理设置和协作的本机 agent 名单共用当前生效的 Claude 账号目录。服务就绪后由进程内的 `activeClaudeDir()` 解析，本机默认或没有有效账号目录时回到本机基目录。公开候选、快照和增量帧都不带目录。发布候选补丁不扫描个人 agent 定义，显式查看或保存配置、读取正文等操作才按需读目标文件。

## 踩坑

- [普通移除](quota-panel.md)不是注销。保留目录、凭据、历史和会话绑定，非本机账号留墓碑，本机默认只按身份隐藏。`operation` 占用会阻止移除，后台 `collection` 不算运行任务。发出取消、换代或收到进程回复不等于释放目录，彻底清理要等两类占用都实际结束。[显式强制删除](facade-login.md)走独立流程。
- CodeBuddy 来源的普通移除只被未移除的主账号关联阻止（`byCodeBuddyReference`），只剩历史关联时可以移除最后一个来源。恢复主账号不会自动恢复来源。自动去重、换身份、强制删除和彻底清理仍须保护历史关联。
- 「已移除」中另行确认才发 `POST /api/manage/accounts/:kind/:id/purge`，请求体只收 `confirm: 'purge'`。不可逆。只处理自有的非默认墓碑，逐步复核代次、占用、目录身份、受保护路径和外部归属。进程内互斥不能挡外部写方，须另行确保目录树和外部资源独占。共享、归属不明或无法排除引用就拒绝。CodeBuddy 主代理的墓碑也挡源清理，自有代理或导入副本只清本地，不注销源。外部确认、目录删除后才按墓碑代次提交，目录释放，同族 ID 永久保留。
- Kiro 要核对私有配置与代理组、凭据、Key 的归属，根配置超过 4 MiB 在产生副作用前拒绝。配置留到最后删。删根目录失败等有限情形，仅在仍独占原墓碑和原空目录时尝试按内存原字节独占重建配置，不覆盖新文件。失败可能已删部分内容，先核对再手动确认重试。不能证明归属或无残留就停，不保证重试成功、跨文件崩溃原子性或恢复远端资源。

## 关键变更

- CodeBuddy 额度回传由 `CodeBuddyHostOptions.accountsOpen` 核验服务与数据库生命周期；关停或换库后不再写历史及当前额度。

- 账号变更按项发布，登录进度、额度、模型和委派候选各按自己的时机更新。排查旧值先对照账号键、代次、采样时间和对应版本线，不用一次全列表刷新掩盖缺口。
- 目录归属（`directory_place`）：新增账号和旧库缺值行异步解析真实路径，包括 junction；与用户选定的 `place` 分存。实测冲突时不改选择，运行路由按位置不可用处理；登记和路由通知同一事务提交，不清除历史观测。实测一致时不重推等价行。
- 账号位置：`accounts.place` 和稳定的 `vm_id` 同事务写入，旧 v1 库带 `expectedMigrationId` 重开按需补列；回退快照按需携带 `places`、`vmIds`，不写进旧 `state`。`setPlace`、`seedPlaces` 及登记、恢复、更新显式选 VM 时须传 `vmId`，切回本机清空；同为 VM 换机也通知。`accountPlacesSource` 按 `AccountRef` 提供 `placeOf`（不存在或已移除返回 `undefined`，未选、VM 缺编号或目录不可用返回 `null`）和 `vmIdOf`。`route.ts` 不给缺行的 default 推定本机；单机解析器可由外层补实例编号。`backfillAccountPlaces` 只给已选 VM 且旧出口绑定明确无冲突的账号补原实例 `legacyVmId`，无绑定、读失败、未选或已选实例均不改，不从目录或旧全局模式推断位置。
