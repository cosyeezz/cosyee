---
paths:
  - server/src/hub/runtimeHost.ts
  - server/src/desktop-entry.ts
  - server/src/desktop-entry.test.ts
  - server/src/hub/hostProducers.ts
  - server/src/hub/hostProducers.test.ts
  - server/src/hub/projectEvidence.ts
  - server/src/hub/projectEvidence.test.ts
---

## 概要

显式 `createHubRuntimeHost`，不改启动默认值。管理器提供真实 runner 登记、精确资源、授权代次、Git 绝对路径及撤权信号；`assembleRuntimeHub` 通过 attach 传入同一库的只读任务查询和工作树核验端。仅宿主可用 `capture(symbol)`，两个采集器的票据不跨进程。提供 `EvidenceAuthority.claim` 后架构师可以通过 `hub_capture` 请求 proposal 或 run；宿主按原任务、会话、操作和版本选择探针，`captureFor` 全程重查调用有效性，只返回种类和登记引用。没有 claim 不暴露该能力。关闭时注销原通道，外部证据与工件登记共用 5000ms 等待期限，迟到结果不能登记。合并缺省关闭，仅可显式提供隔离合成裸仓授权。

运行工厂只转交可信宿主显式提供的 `assignments`（架构师委派授权）与 `prepareTask`（派发前准备任务），构造时不触发准备。未配置 `synthetic` 时必须省略 `mergeGit` 属性，值为 `undefined` 也会被桌面试用入口的 `in` 检查拒绝。试用工厂必须提供可调用的 `executionHost.resolve`，数据库固定在隔离目录的 `hub.db`；未静态接入工厂时仍拒绝试用。

设计限任务树相对路径，登记原字节；宿主另收 HEAD、状态摘要和长度。实测期间用 `fs.watch` 监视任务树和 HEAD 漂移，发生变化立即中止。实测要求干净树与核准提交，固定 Node 只读探针，不执行模型传入代码或测试脚本。stdout 精确匹配宿主预期，退出异常、超时、断言不符登记失败；撤权、日志超限或树变化则拒绝登记。日志为一行 JSON 加两段定长原字节，包含命令、目录、退出信息、计时与分流摘要。

`createProjectEvidence({ git, task, tree, current, plan, grantId?, base? })` 适配独立任务克隆。`current(sessionId)` 查架构师授权，不是检查谁在读工件；主调用和操作号由 `captureFor` 上游绑定。只将五项原请求传给受信 `plan`，复制返回的 `Probe`；脚本、预期、接线和路径不能取自模型。仅 design 采下一契约设计，build 且 `canImplement` 时采下一交付实测，验收与交付按本次版本读回。每次核权用受信 `base(tree)` 返回的原始基线 SHA，重做多次提交也不推进；仅未配置时取 HEAD 第一父提交，根提交取自身。回调需低开销，返回无效值拒绝核权。不暂存、不提交。首次或 HEAD 改变时同步查 Git，常规松散分支和分离 HEAD 直接复核引用。原调用、树身份、语义、版本或 HEAD 漂移后旧句柄不可恢复。

## 踩坑

`grantId(tree)` 仅在每个工厂对每个任务首次授权时恢复持久代次，供同库重启后核验旧工件；实例 ID 始终随机，不恢复在途凭据。未配置或本次工厂观察到撤权后重授均随机换代。跨重启撤权必须由宿主持久更新代次，不能继续返回旧值。宿主必须在撤权时中止原信号、重授时换树身份，不能仅让 `current` 在两次检查之间短暂返回 false。只支持受保护的独立 `.git` 目录，不支持链接工作树。

探针、清单与覆盖必须由宿主绑定到不可换绑的资源；不可将模型输出直接注册为探针。Node 权限不是恶意代码沙箱。管理器须保护仓库配置、Git 元数据与忽略文件，防并发换树，撤权同步 abort，重授换持久 grantId。运行宿主存在不代表引擎已启用或允许操作真实主仓。
