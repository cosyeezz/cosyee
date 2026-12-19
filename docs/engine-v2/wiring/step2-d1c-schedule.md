# 第 2 步 P1-d1C 同值重排与投递归属

`5a9f01f3` 独立验收不合格。原有换号保护通过，早期轮询仍可能消费后来重新写入的排期。本轮把 `759c6213` 副本中保留的补丁逐段合入含 `0f3bd1a7` 立即注销和 `a8f08d1d` 引擎可用性处理的开发树。核对到 `60f9e405`，其间提交未动本包路径。下文代码行相对 `server/src/engine/`。阶段结果为定向自测通过，待独占门禁和独立复验。

## 宿主复现

`host/mainRuntime.retrySchedule.test.ts:31–149` 先向文件 SQLite 写入会话和 waiting，关闭后重开。通过真实 MainRuntime、`engine.retryPoll` 和 `MainRuntime.stops` 进行轮询与写入。账号、驱动、权威注册目录及外围动作使用可控替身。分别在查 cwd 和复核账号时执行清除再设、改 retryAt 再还原、直接写入同值。

- 无权威目录的旧入口只看最终内容。查目录返回 null 或抛错会把新排期写为 gave_up，返回 /work 或账号查询成功会让旧轮向 a 投一次并清记录。修后旧轮零投递、保留 waiting，下一轮重新查验才投一次。目录无重排时的缺失和异常仍按原策略写 gave_up。
- 第 151–250、482–541 行覆盖另一会话写入、保留新值、a→b→a、写失败、事务回滚、首次判忙与挂接、前一会话同步重排本轮后项。普通、换号、交接及压缩均不得借同值重写继续原轮。
- 第 316–362、543–557、595–708、918–927、1020–1051 行覆盖写入时间回调、手动重试、广播、启动、实际 prompt 前后、开轮、结束、拒发、回滚与建议账号。写回相同 retrying 后直接监视 `Store.deleteStop`，连调用都不允许。旧回合不能删、覆盖或把后来的记录标未读。取消只保证实际调用驱动 prompt 之前，已调用的请求无法撤回。

## 接线与交接

- `consumers/stops.ts:38,64–131` 保持 list 输出与表结构。pin 按会话共用当前读者对象。成功 set 或 clear 在同步通知之前移除对象，旧读者释放不能影响新对象。写库失败或事务回滚不发布通知，构造恢复先于读者。最后一个读者退出就释放，不保留历史 id。setIfCurrent 在可能重入的时钟返回后、同步写库前复核。
- `consumers/retryPoller.ts:16–41,72–81,94–168` 一次扫描，同步固定整轮所有到期项的副本和凭证，之后才调用会话回调。逐项判忙、查目录、查空后复核、写 gave_up 和分派时检查。完成即释放，暂停、异常和 dispose 回收余项。后台压缩沿用原来单会话占用。未到期项不建凭证、不点查、不挂监听，内存随在用到期项增长。
- `host/mainRuntime.ts:155–185,204–240,290–307` 未装配动作时将排期检查与本机绑定分开传递，冷记录在账号复核通过后才建句柄。已装配时继续由 engineStatus、ResetActions、冷转热绑定、原 rescheduled 监听及 beforeRetrying 核对。查空后若排期失效，跳过第二次目录查询。同步返回 unknown 前已重排时也不进入中断回退。保留 unavailable、注册异常、只读等待宽限和关停立即注销。
- `consumers/main.ts:128–143,216–231,256–319` 最后一次写 retrying 前复核暂停、存活、镜像和本轮凭证。合法写入后交给原有通知次数、实例和完整记录判断，放弃旧 waiting 凭证。拒绝仍写 stopped，保留原 attempts、retryAt、at。失效仅回滚自己写的记录。两条路径都在实际写前重验。匹配开轮后用同步通知生成的镜像对象判归属，防止回合结束清掉同值新记录。普通非重试回合沿用原行为。
- `consumers/resetActions.ts:176–218,279–330,345–435` 同步接手同一行的凭证，从读时钟起覆盖判忙与绑定。首次让出执行前交给原 Watch，释放入口读者。复核宿主回调内的重排和关闭，写入只消费自己的一次通知。交接预撤、晚退、压缩失败、换号失败和未知引擎中断均在写前判断，标未读前再确认。旧外部 onReset 回调仍收两个参数，委托后的异步业务由回调提供方自行保护。

## 与已通过保护的交叉

`host/mainRuntime.retrySchedule.test.ts:710–825,1001–1018` 同时接入权威注册目录、真正的 ResetActions 和冷挂接。冷挂接期间三种同值重写在合并前就已通过，传入 retry 的同步边界也已有保护。保留原监听，单删 `mainRuntime.ts:172` 的 rescheduled 判断会在第 1012 行向 a 误投。新增覆盖同轮更早动作改写后项、目录查空后已失效仍查注册快照、同步转未知前已重排。前者旧版会调用动作或删停止记录，后两者会多查、误报或调用回退。目录仍有效时沿用原三态处理。第 747–761 行区分调用方明确执行的清除和旧轮越权删除，下一轮正常交付只增加一次删除。

第 847–916、929–999 行核对共享读者、重复释放、旧读者释放、暂停、关停及两个 Map 的实际存量。上一项被跳过而下一项仍在等目录时，仅保留下一个 id。再创建释放 100 个临时读者不增加存量。等待中关停同步注销轮询和清空凭证，只读查询在宽限到期后退出，晚返回不创建句柄或投递。

## N13 与旧观察者晚挂

`5a9f01f3` 原独验的 33 个变异有 32 个命中。N13 在原样本存活，独验后续用 `7c1306d80267` 复核，确认不能去掉实例判断。本轮 `host/mainRuntime.retrySchedule.test.ts:252–314` 有两种晚挂和一种在场对照。

1. 公开 mains.resume(s) 的旧账号查询挂起，旧句柄 remove，同 id 同账号 a 重建，写回 waiting、attempts 2。分别保留新句柄，或注销后重注册只留冷记录。新一轮轮询的账号查询也挂起，先放旧 resume 使旧观察者晚挂，再放新查询。
2. 两组首轮均零请求、零删除、无报错。仅删除 `host/mainRuntime.ts:229` 的 `main.session !== session`，保留空值和 current 检查，本轮变体 `55d02f027e2b` 在两组的第 295 行各多报一次 SESSION_CLOSED。旧观察者在轮询前就已在场的对照会被首次判忙拦截，无法单独证明该判断。
3. 不手动 release，原版和变体的第二、三轮均在首次判忙报 SESSION_CLOSED，零请求、排期保留。晚挂会阻塞续投，自动恢复交另包处理。这里验证的是宿主入口，未证明 UI 误发。进入 observe 前的保护交桥接包。

## 定向与变异证据

Windows 共享机，Node v24.22.3，Vitest 2.1.9。每次使用独立 cosyee- 数据目录、HOME、COSYEE_HOME、临时文件目录和端口 0，禁联网取价及上游查询。使用 npm 已安装的本地 Vitest，配置不装载仓库的清理脚本。定向命令模板如下，ROOT 指本轮已登记的证据根，SPEC 指下表精确文件，按组设置筛选。

```text
"C:/Program Files/nodejs/node.exe" F:/Cosyee-engine/node_modules/vitest/vitest.mjs run --root F:/Cosyee-engine/server --config ROOT/vitest.config.cjs --no-cache --maxWorkers=1 --minWorkers=1 --reporter=default --reporter=json --outputFile.json=ROOT/RUN.json [-t FILTER] SPEC
```

| 本轮 JSON | 实测 |
|---|---|
| merged-red | 产品改动前 82 项，54 个业务断言失败，28 通过。其中完整目录路径新增 4 个同轮、4 个查空、1 个同步未知失败 |
| frame-baseline、original-frames | 只读加载提交版五个源文件。交给 retry 的原监听对照通过，修正热帧探针后另证实旧回合错误调用一次 deleteStop。共 55 个不同业务红测。早期错误地假设热帧总 SQL 为零，以及探测旧版不存在的私有 Map 所致 TypeError 均排除 |
| merged-final | 新增 mainRuntime.retrySchedule 全部 93 项通过 |
| merged-compat | 8 文件 294 项通过。resetActions 70、retryPoller 33、stops 5、mainRuntime 38、mainRuntime.retryRace 66、mainRuntime.retrySendFailure 2、mainRuntime.availability 60、recovery.availability 20 |
| immediate-guards | recoveredQueue 29 项和 main 7 项通过。筛选接手交错、关停宽限、同步注销、自动挂接，以及停止记录、重试和取消。其余 114 项未选 |
| final-prompt-status | 撤掉变异后单选可用性测试的启动后 prompt 前暂不可用，1 项通过，已计入上面 60 项 |

合并版共 11 文件 423 项通过。隔离变异使用 Vite pre-load 内存插件，单次唯一精确替换，逐个核验唯一业务断言、反向还原和磁盘 SHA256，再匹配撤掉插件后通过的同名用例。67 次执行共 64 个不同变异，N13 两种时序各加强了一次错误码断言，四次同一变体只计一次。各文件去重数为 stops 10、retryPoller 12、main 14、resetActions 15、mainRuntime 13。无语法、环境或超时计入。

原始结果中 3 个自动文案匹配未命中，单独复核业务断言。m-ref-old 在第 864 行误使新读者失效。m-own-many 和 m-post-withdraw 在第 431 行发生一次越权交接，期望次数在日志显示为 +0。原 proof 保留，复核结论见 final-proof.json。另有 m-turn-deep 在第 1047 行多调一次 deleteStop，m-reject-write 和 m-undo-write 在第 679 行多写一次。汇总 SHA256 为 `95c0bed61aeab9010e3a1f3210c5af005ec9c641697b1e89ef74519a48e7c008`。

| 复跑后文件 | SHA256 |
|---|---|
| `consumers/stops.ts` | `c3c6ce0f888f1dbb850e8827a8ac1c4f3de5d45532a2772803cb1f61adb07687` |
| `consumers/retryPoller.ts` | `b88ee8406633e79d65656a86739afc1730570ad9bacc38f9e9f01eccb8d9d0ac` |
| `consumers/main.ts` | `264b008772e582e6721bebf9c28a8b4393351d0f4eb71dfdb7df931a21056954` |
| `consumers/resetActions.ts` | `badac9d78b7bf73aaefb5361be7f8ff8350fc5d254e403170b3fcc2fa89c7a5b` |
| `host/mainRuntime.ts` | `f9d9b9e0c574277f45e3ac9dbd26c28874ab1a2b04a47b43a1b46d625f6e2c37` |
| `host/mainRuntime.retrySchedule.test.ts` | `74be7d617850c5af60ac91f96fdda975d9f16563c8a88b928a71e2335a5f0a7d` |

## 开销与历史口径

目标是未到期仍只扫一次，重试与消息热路径不增加 SQL。下表按 Store.sql 次数计，文件 SQLite、假驱动、单 worker、无缓存。预置不计，时间为共享机单次观察，不能据此推断提速或稳定延迟。

| 本轮负载 | 合并前 | 合并后 |
|---|---|---|
| 256 条未到期，一轮 | 1 条，1.101 ms | 1 条，1.280 ms |
| 另加 1 条冷成功 | 41 条，4.036 ms | 41 条，4.463 ms |
| 同一热会话连续 3 次，未装配目录 | 每次 28 条 | 每次 28 条 |
| 同一热会话连续 3 次，权威目录 | 每次 31 条 | 每次 31 条 |
| 64 个消息帧 | 256 条，其中 stops 0 | 256 条，其中 stops 0 |

`host/mainRuntime.availability.test.ts:548–586` 本轮复跑文件库万条未到期，仅一次 `SELECT session_id,data FROM stops`，无目录查询和新增句柄。混入 5 条到期后仍共用一轮扫描，仅点查这 5 个 id，创建 5 个句柄并投递 5 次。

另据前次独验，`e26f3a00 → 5a9f01f3` 每版 4 个文件库样本，万条未到期报告值 22.29/23.27 → 21.91/26.66 ms，1 扫描、0 请求、0 写。5 条冷到期 SQL 176 → 201，100 次冷成功 3501 → 4001，每次多 5 读。此前开发中间版多 4 读，比较基线不同。本轮只测上述合并增量，没有重跑历史压测或原 13 文件。13 文件的干净提交计数见 `step2-d1c.md:127–129`。

本轮未跑 engine 全量、server tsc、独占重载、真实 CLI、生产 WS 或 UI。未覆盖绕过同一 StopStore 的外部等值 SQL 写入。未改生产入口、旧库、公共协议、进度表或其他包测试，未提交。删除清单为无。
