# 工具中断恢复测试分两次推进假时钟

## 主验 R9 的父版证据

据主验转述的调研记录 `jiResR427`、`jiResR427b`，`3207c7c7` 原件一次全量通过 2473 项，跳过 7 项，无失败。主验在 `placement.ts:133` 前临时延迟 40 ms，连续三次单跑 `recovery.test.ts` 均为 27 过 1 败。两条 `interrupted/stopped` 记录和 `markUnread` 均已记下，但第 426–427 行的假时钟越过了真实启动 I/O，断言时 `requests=[]`。这不足以判定生产漏恢复，不阻挡 ACP。

## 本地静态候选

直接父为 `f4609e35b29165617629e8f10f9e7c82564dd2dd`。`consumers/recovery.ts:7,109–115` 按 0 和 1000 ms 调度两次恢复。`consumers/recovery.test.ts:42–45` 在定时器触发时把真实任务登记到 `jobs`。按第 13–17 行，原第 426 行 `await advance();` 会跑完所有定时器才等任务结算。

仅本例改在第 426 行 `await advance(0);`，等首批任务结算后，第 427 行再 `await advance(1_000);` 并等第二批结算。原第 427 行断言移到第 428 行，仍先核对工具中断后的核实提示，再核对通用提示。其余 fixture 和生产代码不变，保留 15 分钟启动超时。

开发尚未自测。复测仅在隔离副本静态注入同一延迟，按主验条件连续单跑三次，不据此推断性能。

**开发复测实录（2026-12-20 UTC）**。上段是原计划。本机未复跑 40 ms 注入，未另施加负载，父版三次失败的同条件复查交主验。开发树、独立稿和门禁的测试文件 SHA-256 均为 `24944E592E1F061B99A3EE9B0A1755D0F4A9FBA745FF9017502AA8CB322B8224`。`G` 为隔离门禁根 `cosyee-gate-912725e685a84f548a65df5050d7d9c6`，`B=G/base`。以下命令均用 `C:/Program Files/nodejs/node.exe` 执行。00:01:33.1234929–00:02:26.3587578 严格串行运行 `G/tools/run-targeted-private.mjs <标签> src/engine/consumers/recovery.test.ts`（`rec427-s01` 至 `rec427-s20`），无重试。恢复提示用例 20 轮全过，每轮 1 文件 28 项全过，累计 560 过、0 败、0 跳。逐份核对 20 份 JSON，题名均与首轮一致，原顺序断言通过。00:05:53.576–00:06:20.623 运行 `G/tools/gate.mjs B tsc cosyee-rc-tsc01`，server 继承 `noEmit`，27.047 秒，0 错，退出 0。00:08:50.738–00:09:55.315 仅运行一次 `G/tools/gate.mjs B engine cosyee-rc-engine01`，64.577 秒，115 文件 2500 项中 2493 过、7 项既有跳过、0 败、0 TODO，原例通过。00:09:55.8318697–00:09:56.2894569 运行 `G/tools/check-engine-run.mjs cosyee-rc-engine01 f4609e35b29165617629e8f10f9e7c82564dd2dd`，逐文件和七项跳过清单核验均退出 0，12 件原件前后摘要一致。00:10:21 通知交还，提交仍待独验。未测真实 CLI、实机掉电、跨机或 VM。
