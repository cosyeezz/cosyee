---
paths:
  - server/src/hub/runtimeHost.ts
  - server/src/hub/hostProducers.ts
  - server/src/hub/hostProducers.test.ts
---

## 概要

显式 `createHubRuntimeHost`，不改启动默认值。管理器提供真实 runner 登记、精确资源、授权代次、Git 绝对路径及撤权信号；`assembleRuntimeHub` 通过 attach 传入同一库的只读任务查询和工作树核验端。仅宿主可用 `capture(symbol)`，两个采集器的票据不跨进程。关闭时注销原通道，外部证据与工件登记共用 5000ms 等待期限，迟到结果不能登记。合并缺省关闭，仅可显式提供隔离合成裸仓授权。

设计限任务树相对路径，登记原字节；宿主另收 HEAD、状态摘要和长度。实测期间用 `fs.watch` 监视任务树和 HEAD 漂移，发生变化立即中止。实测要求干净树与核准提交，固定 Node 只读探针，不执行模型传入代码或测试脚本。stdout 精确匹配宿主预期，退出异常、超时、断言不符登记失败；撤权、日志超限或树变化则拒绝登记。日志为一行 JSON 加两段定长原字节，包含命令、目录、退出信息、计时与分流摘要。

## 踩坑

探针、清单与覆盖必须由宿主绑定到不可换绑的资源；不可将模型输出直接注册为探针。Node 权限不是恶意代码沙箱。管理器须保护仓库配置、Git 元数据与忽略文件，防并发换树，撤权同步 abort，重授换持久 grantId。运行宿主存在不代表引擎已启用或允许操作真实主仓。
