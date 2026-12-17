# 进度（主代理维护）

## 2026-12-17
- 工作树 `F:/Cosyee-engine`、分支 `engine-v2` 已建，`npm ci` 完成，`@cosyee/*` 链接指向工作树自身。
- 本机条件：Windows 11、WSL 2.7.10、内核 6.18.33.2、无 `.wslconfig`、内存 128 GB、F 盘剩 258 GB、C 盘剩 32 GB（虚拟磁盘放 F 盘）。
- 其他机器：`dane-mac`（macOS）、`office-win`（Windows）。
- 用户未反馈意图确认，按方案执行；推送、合并 main、发版前要问用户。

### 第 0 步任务（全部后台运行中；结果文件在 `C:/Users/dane/.cosyee/delegates/results/res_*.txt`，读完复制到 `research/`）

| 编号 | 角色 | 任务 | conversation_id | 结果存为 |
|---|---|---|---|---|
| R1 | research | Claude 主代理能力 | dlg_b1a1918492181a4367de744d | research/01-claude.md |
| R2a | research | Codex 与 Agy | dlg_e37770d6ff36a5ac5fd0a5fb | research/02-codex-agy.md |
| R2b | research | Pi、CodeBuddy、dsh、Kiro CLI | dlg_53b29fa788b0cd26425acfe9 | research/03-pi-codebuddy-dsh-kiro.md |
| R3 | research | 事件协议与历史 | dlg_3d1399ed7acb9db58c7b1a55 | research/04-events-history.md |
| R4 | research | 登录态、刷新、锁 | dlg_f6be2a8d6ee2f2014fe86d29 | research/05-credentials.md |
| R5 | research | 上层入口与账号选择 | dlg_314b5f01d58877b2e4f02e2b | research/06-consumers.md |
| R6 | research | 测试、打包、Linux 可移植性 | dlg_ea95de2d093caae67d1a3a3b | research/07-test-build-linux.md |
| V0 | verify | 改造前测试基线 | dlg_8469cd59c3f9c4dc53cd18e6 | research/08-baseline.md |
| S1 | implement（416971b581） | 虚拟机网络隔离验证（无真实账号） | dlg_101e34ee87c0a7193f5b00d2 | spike/engine-vm/README.md |

S1 已回来，结果存为 research/09-vm-spike-s1.md，还没读。

已回来并提炼到 [contract-notes.md](contract-notes.md)：R1、R2a、R2b、R3、R5、R6、V0（全部读完）。仍在跑：R4。

契约进度：`shared/src/engine/contract.ts` 已定稿（类型检查通过）；`server/src/engine/contract.ts` 和 `docs/engine-v2/capabilities.md` 待写。

### 接下来（主代理）
1. 结果齐了：定稿能力表（`docs/engine-v2/capabilities.md`）和契约（`shared/src/engine/contract.ts`、`server/src/engine/contract.ts`，由主代理写）。
2. 派 implement 做模拟引擎和接口测试 `server/src/engine/conformance/suite.ts`（导出 `runEngineConformance(name, makeEngine)`），模拟引擎必须全过。
3. S1 通过后，在原会话（dlg_101e…）继续 S2：用一个非当前默认的 Claude 账号在 Namespace 里完成一轮真实对话、拔节点断网、刷新登录态后宿主机仍可用、历史目录互通。账号选择依据 R4；不用 `dda92cdcab`（主代理自己正在用）。节点用根网络里的 SOCKS5 进程，出口与宿主机相同（US/LAX，内置代理 mode=off），避免异地风险。
4. R4 回来后派 `dane-mac` 只读验证 macOS 钥匙串里的 Claude 登录态映射办法和虚拟化框架可用性，不得弹授权窗。
5. （已完成初版）修订 `docs/engine-architecture-plan.md`：出口按 Namespace 绑定、页面可新建 Namespace、不再分原生和代理两种注册类型。S1、S2 结论若改变网关做法，再改第五节。
6. 两条都通过才进入第 1 步并行开发 A–K；不通过就停下来和用户商量。
