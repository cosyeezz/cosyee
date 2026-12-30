# 新架构优先合流：隔离的源码快照

`next-a.bundle` 是相对 `723c3e82` 的增量 Git 归档，不参与编译。它保留了当时尚未进入主提交链的 34 个分支引用，以及 5 份工作树快照。归档不是合并，也不表示相关功能已启用或通过测试。不要整批覆盖当前引擎。

| 归档引用（refs/archive/next-a/ 下） | 来源 | 文件数 |
|---|---|---:|
| main | 47a13bfc；含资源组、旧纪要调度与交接 | 226 |
| b20 | e3358f6e；账号强删附加测试 | 1 |
| gone2b | f296d6cb；删除、回放和信箱改动 | 11 |
| mut2 | 45c765d1；账号测试 | 3 |
| v5acct | 49b3cd55；账号基线和变异测试 | 17 |

在拥有完整 engine-next 历史的仓库根目录中用 `git bundle verify docs/v2-handoff/next-a.bundle` 核验；`git bundle list-heads docs/v2-handoff/next-a.bundle` 列出原始分支和快照。示例：`git fetch --no-tags docs/v2-handoff/next-a.bundle refs/archive/next-a/main:refs/archive/review/main` 后可用 `git diff refs/archive/review/main^ refs/archive/review/main` 审阅，不需切换分支。

块 14、块 20、gone 系列、fleet 和 fleet-web 有平行版本，需独立审查后才能接入。块 6 旧基线、已移除的计划流程和旧纪要分叉调度不作为现行实现。未包含旧工作树的原生构建产物、预览截图、非项目动画和临时计划目录。
