# 第 2 步 · 旧会话历史来源与只读计划

本包供 e3 之后的切换组接入，范围见 `docs/engine-v2/plan.md:143,156`。当前生产读写仍由旧系统承载。解析器只读宿主注入的来源，未挂生产入口，未调用适配器的 `adopt`，也不建库、复制、改绑、发布或发送通知。

## 宿主应提供什么

入口是 `server/src/engine/host/legacySessionSource.ts:213` 的 `readLegacySessionSource(host, input, signal)`。以下源码行号以该目录为起点。

- `LegacySourceHost`（15–23 行）提供共享 projects 根、engine-projects 根、按旧账号查委派根的回调、后端定位格式、账号菜单快照和可选的路径转换。后端表按旧引擎键查找。文件型后端还要指定受信任的旧 sessions 根。
- `LegacySessionInput`（25–34 行）接收宿主从旧绑定核定的引擎、原账号与原生编号，以及任务唯一来源确定的 chat、delegate、automation 或 oneshot 用途。多个互斥记录必须由宿主保留冲突并阻止认领。这个接口只接收单值，无法辨认调用前已被默认值覆盖的证据。
- 优先使用明确的旧 cwd，否则取文件扫描值，必要时经宿主转换。两者须一致，且绝对路径编码应匹配候选项目目录（`server/src/paths.ts:123–140`）。模型、标题优先采用已提供的旧值，缺项由历史扫描补足。账号和用途均无此回填。
- 账号只按本机旧引擎和旧账号查询。已删除返回 `account-not-found`，非 ready（包括 unknown）返回 `account-unavailable`。本入口对 unknown 采用保守只读策略。历史继续可见，禁止借用当前主账号代发。

## 定位、诊断和认领

`legacySessionSource.ts:80–174,212–297` 先查共享 projects，再查 engine-projects。仅明确为 Claude 委派且原账号合法时，追加对应的旧委派根。根内优先旧 cwd 编码，回退沿目录返回顺序，仍检查第二份。展示顺序不能决定归属。旧系统无绑定时默认 Claude 的行为不作为导入证据。

| 返回情况 | 切换组处理 |
| --- | --- |
| `multiple-roots`、`multiple-projects`、`binding-conflict` | 显示按旧优先级可读的历史和诊断，不消歧、不导入。 |
| `missing-binding`、`unknown-engine`、`missing-kind`、`missing-account` | 保留历史，等待原始证据。不能按注册顺序轮询适配器。 |
| `invalid-cwd`、`cwd-conflict`、`missing-native`、`invalid-native` | 拒绝认领，不能凭目录名、当前目录或新生成编号补齐。 |
| `empty-history`、`damaged-history` | 只展示仍可读的部分和行级问题，不交付计划。 |
| `invalid-id`、`not-found`、`unsafe-path`、`source-changed`、`source-unavailable` | 报告本次读取结果，不转到默认后端，不擅建空会话。 |

返回值可以同时含多个诊断。有 `history` 才能展示，只有 `plan` 才能进入后续确认。`legacyAdoption(result, engine, id)`（75–78 行）必须同时匹配计划中的引擎和会话，否则返回 null。调用者不可把取消捕获为缺失。入口在枚举最后一个空根、文件检查、读块、关闭句柄和等待原生定位后检查取消，按原原因拒绝。宿主的同步回调也能取消。`legacySessionSource.ts:259–270` 在路径转换和账号菜单回调后分别检查信号，再处理返回值。即使映射返回 `null` 或账号返回 `undefined`、`disabled`，取消也会阻止后续账号查询或原生文件检查。

路径检查覆盖根的各级目录、候选目录、文件类型、符号链接、文件链接数和物理路径。读取前后比较目录身份、打开句柄和路径对应文件的设备号、文件号、出生时间、大小、修改及状态变更时间。版本 `6.size.mtimeMs` 用于旧分页缓存。计划的 `source.revision` 与原始字节 SHA256 用于切换时重新确认来源。跨根枚举没有事务快照，旧写入停止后仍需重新定位并核对。

## 旧分页和附件

`legacyHistory.ts:30–55,58–152` 按 LF 计数，以最多 256 KiB 分块，保留跨块字节并严格解码 UTF-8。JSON 允许的空白行占用物理行号，不形成消息。完整无换行末行参与解析。非法字节和会话编号不符分别记为 `invalid-utf8` 和 `session-mismatch`。`legacyHistory.ts:75–106` 先解码，再解析 JSON，最后校验记录结构。已解析的 `{"type":1}`、`null` 等结构非法值，无论是否换行都记 `invalid-line`。JSON 语法解析失败时，已换行记 `invalid-line`，无换行尾记录按 `incomplete-tail` 保守处理。尾部未完的多字节前缀也记 `incomplete-tail`。这个诊断不能证明文件发生过截断，分类不依赖 Node 异常文案。每类仅记录首次物理行和计数。

沿用旧 `HistoryFilter` 和 `sliceHistoryPage`。`page()` 返回完整旧视图并保留标题镜像。按条数分页时省略 `limit` 默认取 120 条（如 `page({ before: 123 })`），显式 `limit` 以调用值为准，范围为 1–2000。分页沿活动分支按真实提问轮切分，物理行号从 1 开始，`before` 排除指定行及其后记录。`locate` 限于该范围内活动分支的 uuid、消息 ID、工具调用 ID 或附件 source_uuid。已回退分支不能被定位重新带回。带定位或 before 的查询不能只凭相同版本返回 unchanged。

Claude 原生 JSONL 里的 `queued_command` 是执行中收到的附件。插话可以开轮，委派完成通知仍属于当前轮，二者都保留为可读附件。对照 `server/src/transcript.ts:311–334,502–536,835–859`。旧非 Claude 写入器 `server/src/engine/kit/transcript.ts:31–51` 不写此类附件。合成 Codex 混合样本只证明兼容读取能力，不能据此推断现网漏写。异构文件的附件、定位和标题镜像须由读取兼容层保全，不能伪造 user 或重复落帧。

## 切换组的执行顺序

1. 停止旧写入并排空，确认原绑定、任务用途与账号，重新检查所有候选及文件版本。不允许旧系统和 Store 并行写入。发现歧义或变化时保留旧读入口。
2. 按 `legacySessionSource.ts:186–210,273–287` 选择唯一后端。Claude 的 `action.type = native` 保持原根读取，不发布旧委派副本。thread/session 提供 remote 参数。文件型后端以 `acp` 交付参数，只接受合法根下的直接 JSONL 文件或合法委派 UUID。Pi 的文件定位带 `fileRevision`，日后复制前重新核验源和目标，禁止覆盖已有文件。
3. 对确认的非 Claude `store` 计划，按 `frameLines` 回取当前活动分支的原始 user、assistant 和 compact_boundary。展示投影不能写回。后续在同一事务内提交会话及来源标记，以会话和来源核对重入，提交成功后再通知。当前包不实现该事务。
4. 会话导入先于历史 stop 写入和 `consumers/recovery.ts` 恢复，避免先清掉尚无对应会话的停止记录。标题交由 TitleStore，保留可回退的旧镜像。保留回复、译文、未读、删除、pin 和分叉仍由既有宿主各自唯一的写源处理。

## 早期合成验证记录

仅运行 `legacyHistory.test.ts`。Node 24.22.3、Vitest 2.1.9，物理入口为 `node_modules/vitest/vitest.mjs`。使用 `run`、目标文件、独立临时配置、`--no-cache --maxWorkers=1 --minWorkers=1 --reporter=json`，变异另加 `-t` 指定用例。保留原 setupFiles 和隔离 forks。每案使用独立 HOME、COSYEE_HOME、临时目录，端口为 0。未读用户历史或真实账号。

前段原样 14/14，扩测后先得到 16 通过和 4 项预期失败，修正后 20/20。下表记录独立新段 39 个单点变异的实际首个失败行，行号指向本节 SHA256 表所列旧版 `legacyHistory.test.ts`。同一行可承载不同输入的断言。

| 变异目标（依次） | 实际断言行 |
| --- | --- |
| Pi 定位后取消、读块信号、调用前取消 | 426、369、371 |
| 空白过窄、空白过宽、非法尾字节、截断前缀 | 145、160、160、209 |
| 会话编号、坏行分类、损坏拦截、跨块复制、完整末行、物理行号 | 202、202、200、191、191、147 |
| before、真实轮定位、原生附件、附件来源、Store 帧选择 | 138、134、170、185、124 |
| 多根、多项目、默认 Claude、未知引擎、根与绑定冲突 | 251、251、280、280、280 |
| 用途、缺 cwd、项目编码、缺账号、账号删除、状态未确认、缺原生编号 | 280、280、280、280、291、291、280 |
| 引擎匹配、会话匹配、原生读取、委派根、Pi 文件、Pi 委派编号 | 223、224、230、234、300、303 |
| 模拟链接诊断、替换句柄、截断后版本变化 | 322、334、352 |

此前三案单列，本段没有重跑。末根枚举取消在第 383 行错误返回 not-found，首次判读误把 Vitest 栈帧 runWithTimeout 当成超时。末次检查取消在第 400 行被转为 source-unavailable。移除关闭后的取消检查时，后续检查仍令第 414 行通过，第 416 行捕获 accountState 多调用一次。原先预计命中第 414 行，不能按该预估宣称合规。

本段内存插件每次仅替换一个唯一片段。每案之后复核三件原件 SHA256，撤掉插件后仅复跑一次，20/20 通过。共 40 个独立根，160 个进程退出回执。每轮框架回收测试根 29 项和 SSR 根 54 项，手工删除无。临时控制文件保留。

| 本段前后保持一致的原件 | SHA256 |
| --- | --- |
| `legacyHistory.ts` | `b7dd3e98bf14974f6529f684457df9e231ce16f8afda164d46aabd4353594838` |
| `legacySessionSource.ts` | `168ab038045ca343154bf5f1f51d37be78bc935ade386c2a2b2802a396ade82c` |
| `legacyHistory.test.ts` | `693cf64f3dedfc52dfcd94d30f5533b74b9fbcf4d04fdb160f9249372f243853` |

## 同步取消、末行和分页的补测

以下行号对应下表新版三件原件。沿用上轮修正前的定向结果，9 项中 3 项通过、6 项出现预期业务失败。`legacyHistory.test.ts:240` 把完整非法对象判成半行，498 行在取消后返回 `invalid-cwd`，513 行多查一次账号，524 行在账号缺失和停用时均未拒绝，542 行多查一次 Pi 文件。修正前的测试和旧 39 案均未重跑。此前固化控制清单时因遗漏自描述键触发 `TypeError`，当时没有建根或启动测试，本轮已在内存核对清单及字段集合。

每轮运行上面的物理入口，`-t` 选择实际用例标题。10 轮各只加载一个内存替换，先校验原件 SHA256 和唯一片段，得到 10 个不同的变异摘要。每轮恰有 1 条目标断言失败，另 27 项未选。下表列出首个实际失败，行号均指 `legacyHistory.test.ts`。

| 单点 | 被改动的判断或数据 | 实际断言 |
| --- | --- | --- |
| `syncMap` | 去掉路径转换后的取消检查 | 498 行错误返回 `invalid-cwd` |
| `syncFallback` | 映射值与扫描值相同时跳过检查 | 513 行账号查询预期 0 次，实得 1 次 |
| `syncMissing`、`syncDisabled` | 各自跳过账号缺失或停用时的检查 | 524 行两次都返回结果，未按原原因拒绝 |
| `syncState` | 删除账号回调后的检查 | 542 行 `lstat` 预期 46 次，实得 47 次 |
| `tailShape`、`tailSyntax` | 各自反转非法结构或未闭合 JSON 末行的诊断 | 240 行分别误得 `incomplete-tail`、`invalid-line` |
| `middle` | 向旧过滤器传入的记录中间少一个字符 | 214 行整条正文不相等 |
| `defaultPage` | 默认上限 120 改为 119 | 228 行只得 119 条 |
| `explicitPage` | 显式上限 2 被改为 1 | 233 行前页与旧分页结果不相等 |

撤掉插件后仅恢复一次，选中 13 项，13 项通过，15 项未选。恢复时使用的筛选参数为 `-t '跨 256 KiB|默认 120 条|完整但结构非法|跨块四字节|目录映射回调|账号菜单回调|坏行、非法 UTF-8|末块已读出|账号已删、停用|已有候选在关闭'`。

202–219 行把四字节字符的首字节放在偏移 262143，严格比对无换行的正文、原始字节摘要和旧视图。221–235 行用 122 条用户记录核对第 3–122 行及显式前页，拼回完整视图。237–257 行覆盖完整非法对象、`null`、缺右括号和跨块字符只剩前两字节，损坏来源均无计划。490–543 行通过公开入口核对原取消原因及后续调用次数。

本轮 11 个独立根，44 个登记进程均收到退出回执。10 次变异主进程退出码为 1，恢复主进程为 0。每轮两个 fork 的退出码均为 1，esbuild 为 0。业务结果依据 Vitest JSON 和实际断言判定。框架每轮自行回收测试根 34 项、SSR 根 54 项，保留控制和通信文件，手工删除无。每轮结束三件原件均与下表一致。

| 本轮原件 | SHA256 |
| --- | --- |
| `legacyHistory.ts` | `96946372be7893e79fd1c1c821992ce21c18d8c78698f335a7886de3df112e48` |
| `legacySessionSource.ts` | `4644b3dac91fd4d1382b4e4151bc7b5bc7e919d120de13c66fd28039587bf434` |
| `legacyHistory.test.ts` | `48e1cadba0aaf4298b33ccc4cbb6a67364a7b39cb665a8a791204d51d53a72e5` |

## 待独占验证

待独占窗口再做 engine 全量、server 类型检查及 120、10k、50k 行同机同负载基准。记录解析耗时、内存峰值、取消响应和并发普通首字附加延迟。当前没有这些性能数据，未验证实际导入、来源标记幂等或生产切换。
