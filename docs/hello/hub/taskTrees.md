---
paths:
  - server/src/hub/taskTrees.ts
  - server/src/hub/taskTrees.test.ts
---

## 概要

`createTaskTrees({ root, workspace, workspaceId, git, generation })` 是单工作空间的宿主工厂，不自动接启动。宿主提供可信 Git 可执行文件绝对路径、明确授权的本机规范仓库、不可复用代次和预建的独占私有根。首次根须为空，不能与仓库重叠。配置或根绑定不符时构造抛错。

- 第二参数 `authorized` 由受信总装绑定账号和关闭状态；各次 Git 调用之间和发布登记前重查。撤权后不接管复制残留，仍保留私有根防重叠保护。
- `authority` 交给 `HubWorkspaces`。建树前有工作空间授权，无任务登记；重启后按任务重核，不扫描目录自动授予。普通工作空间也不能与整个私有根交叠。
- `prepareTask(task)` 只供允许首次准备的任务。按工作空间和任务号核对，同号并发共用 Promise；跨实例由独占建目录防止重复创建。成功后重试保留原树和未提交编辑。失败返回 false，残留不删除、不接管。
- `restoreTask(task)` 供已受理或结果未知的原信。只查已有凭据和批准，未登记、缺证或本实例尚在准备时返回 false，不调用 Git，不补建。调用方不得在失败后无条件回退到 prepare。

## 踩坑

`workspace.*` 用根目录作为内部锚点，不对外登记。`task-N.credential` 与 `task-N.approval` 在 `task-N.tree` 外，由宿主排他写入。重开通过 `reopenWorkspaceCredential` 比较独立保存的摘要、绑定和原物理指纹，共享本次重开的 grant；另核 Git 元数据目录和配置。热查询也重核，换树、改配置、删证均拒绝。摘要不是签名：宿主必须保护根及登记文件，任务只能写自己的树；不能用本模块代替系统级隔离、执行点复核或操作期间的防换目录措施。

## 关键变更

使用本机 `clone --local --no-hardlinks --no-checkout`，清空继承配置、禁用模板和钩子，移除 origin 后只在新树检出 HEAD。每任务独立复制对象库，耗时和磁盘随仓库体积增长；不带未提交内容，不递归子模块，不支持外置 Git 目录或共享对象库。查询同步读小型登记及 Git 元数据，物理独占核对随已恢复树数增长。宿主应保证复制期间源仓库稳定，失败残留由宿主核实后处理。
