# 进度（主代理维护）

## 2026-12-17

- 工作树 `F:/Cosyee-engine`、分支 `engine-v2` 已建，`npm ci` 完成，`@cosyee/*` 链接指向工作树自身。
- 本机条件：Windows 11、WSL 2.7.10、内核 6.18.33.2、无 `.wslconfig`、内存 128 GB、F 盘剩 258 GB、C 盘剩 32 GB（虚拟磁盘放 F 盘）。
- 其他机器：`dane-mac`（macOS）、`office-win`（Windows）。
- 推送、合并 main、发版前要问用户。

### 第 0 步

| 项 | 状态 | 结果 |
|---|---|---|
| ① 盘点（R1–R6、V0 基线、R4 登录态） | 完成 | `research/00`–`08`、`05` |
| ② 契约 | 完成 | `shared/src/engine/contract.ts`、`topology.ts`、`api.ts`，`server/src/engine/contract.ts`（`98750f81`、`7ae4f74d`） |
| ② 能力表 | 完成（必备 9 项七种引擎均为支持，可选项按证据标支持/不支持/待实测） | `capabilities.md` |
| ② 状态折叠、模拟引擎、接口测试 | 完成：95 例通过，独立验收通过（6 种变异全部捕获、全量测试无新增失败），提交 30828b4c | `shared/src/engine/state.ts`、`server/src/engine/testing/mock-engine.ts`、`server/src/engine/conformance/` |
| ③ S1 网络隔离 | 通过 | `research/09-vm-spike-s1.md` |
| ③ S2 真实 Claude 账号（Windows） | 通过 | `research/10-vm-spike-s2.md` |
| ③ kiro.rs 出口查证 | 完成，定为每 Namespace 一个实例 | `research/11-kiro-rs.md` |
| ③ macOS | 未通过（无已登录账号，钥匙串三种做法未实测）→ 按方案 macOS 的 Claude 先只支持直连 | `research/12-macos.md` |
| ③ S3 项目目录提速 | 完成：宿主受限代跑 rg/status/diff，搜索 1.45 倍、枚举 1.65 倍 | `research/13-vm-spike-s3.md` |
| ④ 修订架构稿 | 完成初版 | `docs/engine-architecture-plan.md` |

- 验证脚本与证据在 `spike/engine-vm/`（被 `.gitignore` 忽略，不入库，结论都已写进 `research/`；第 3 步验收按真实实现重新测）。
- 委派注意：账号额度用尽时委派工具会自动换到禁用账号续接（已上报）。遇到额度中断不要用续接，停掉后用允许的账号重派。

### 进入第 1 步前还差
1. （完成）能力表。待实测项由 B、C、D 组在第 1 步实测后再声明。
2. 模拟引擎通过接口测试与独立验收（完成）。
3. 向用户报告项目目录访问慢约 20 倍及 S3 推荐、macOS 的 Claude 先只支持直连（已报告，等用户意见）。
4. 进入第 1 步 A–K 并行开发（任务书 `groups.md`，契约 2026-12-17 冻结为版本 1，之后只增不改）。
