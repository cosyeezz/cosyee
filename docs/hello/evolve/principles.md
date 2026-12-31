---
paths:
  - server/src/evolve/
  - server/src/evolve/assets/SKILL.md
---

## 概要

- 用户副本升级：`evolve/userAssets.ts` 保留底稿与待合并版本，`apply.ts` 的 `previewUpstreamMerge` 只读三方快照；`mergeUpstream` 在显式提交时复核 revision、白名单和内容，自动合并仅用于可确定的无冲突改动，冲突保留用户稿并允许手动处理。`GET /api/evolve/merge-preview?file=` 不扩大代理白名单；`POST /api/evolve/merge` 支持 auto/manual 与 revision，陈旧提交和冲突返回 409，旧正文提交继续兼容。不要用会触发同步的 list 实现只读预览。

- 两路分工（用户 2026-12-04 定）：机制维护的内容（如 hello 产出的 docs/hello）执行完当场改，上下文最全；机制本身（skill 正文、规则、脚本、evolve 自身）只上报，人工审核后改，evolve 自举走 bug 模式改源码。全局加载的内容（hello/global.md）影响面同机制，按审核处理。原因：内容改错只影响一条，机制改错会连带坏掉修复它的通道。
- skill 不写自成长逻辑：evolve 按对象注入页脚（自维护规则 + 上报规则），出厂默认随发版积累、初始为空；未配置的 skill 在面板由用户决定是否纳入。启动时同步用户资源与自装 skill 上报区块；会话准备或重渲染触发 browserPlugin()，渲染内置 skill 时注入页脚，主会话与子代理看到同一份带页脚的 skill。
- 不设通用上报兜底：上报点必须明确，不明确就不上报、不优化；对象不限 skill，也含主代理、子代理提示词等内部机制。token 上限这类属于机制问题，走上报审核。
- evolve 是一个组件 = 固定 UI（右侧自我优化面板）+ 模型为对象定制注入内容（提示词、上报点）+ 系统固定的程序化上报点（子代理超长、token 大等）；三者只需可溯源（会话 id + 定位点），不携带大量证据，人工介入时按定位点查原始记录（`cosyee-evolve trace`）。
- skill 结构模式按官方 best-practices 分为四类（single / guide / domain / conditional），优化走五阶段流程（结构检查 → 准备用例 → 效果评估 → 改进正文 → 触发评估，见 skill-opt.md）。
