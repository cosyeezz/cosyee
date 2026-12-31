# Prompt Service 开发契约 1

本契约约束仓库出厂定义，不授予任何代理写用户文件或注册工具的权限。对应[设计](prompt-engineering.md)。状态：接口定稿；示例、校验和宿主接入通过之前禁止自动写入。未迁移旧出口继续按原契约运行。

## 定位与声明

仓库根 `server/src/promptEngineering/`；定义 `units/<id>.ts`，由 `catalog.ts` 显式导入，调用 `new PromptService(units, schemas)` 校验注册；不扫描安装目录、不执行用户脚本。`id` 和本地 `key` 均为 `[a-z][a-z0-9-]*`，组合 `id/key` 全局唯一。重复、格式非 1、未知引用或循环拒绝整个候选目录，原有效目录不变。版本为正整数，出厂内容或声明变化递增。代码定义身份、出口、事件、授权与顺序；编辑器只接收允许修改的文本。

```ts
const sample: PromptUnit = {format: 1, id: 'sample', version: 1, entries: [
  {key:'check', text:'请用 {{tool:Inspect}} 核对 {{fact:count}} 项。',
   at:'result', audience:'main', event:'check', order:10, optional:true,
   vars:{'tool:Inspect':'string','fact:count':'number'}}
]};
```

`service.ts` 导出 `PromptUnit`、`PromptService`、`PromptContext`。`schemas` 为逻辑工具名到合法参数路径数组的只读记录（点路径，不含根）；由注册侧从真实 Schema 生成，空数组表示无参数。`at` 取 `system|role|tool|parameter|skill|task|result|notice|resume|fragment`，后者仅供 `{{ref:unit/key}}` 引用。`audience` 为 `main|child|both`；`event` 精确匹配宿主机会；`order` 整数，同序按全名升序。可选 `mode` 为 `standard|ultra`，`role` 为授权角色名，`tool` 为工具或参数出口的逻辑名，`parameter` 为参数路径。工具与参数仅改说明；不可编辑项默认锁定，`editable:true` 才接受文案替换。片段只允许静态无条件文本，可嵌套，不得引用可执行出口。

## 数据与决策

`service.compose(context)` 纯计算，预览与运行使用同一入口。`context` 含 `at,event,audience,mode,roles`（角色名数组）、`tools`（仅本次已获准且可见的逻辑名到实际名记录）、`facts`（带命名空间的键到已授权原始值记录）、可选 `overrides`（全名到有效文案记录）、`accepted`（当前事件和位置已受理的全名数组）。身份为 main 或 child。事件实例、绑定代次和受理账本由调用方隔离，预览不写入。注册名变化需重装配，执行前宿主再次复核，服务本身不发送消息。

`vars` 声明 `tool:逻辑名`、`role:名称`、`fact:键` 或 `result:键` 到 `string|number|boolean`，文本用双花括号；工具取映射，角色须在 roles 内且从授权 facts 取值，其他值仅取同名 facts。字符串非空，数值有限，一次替换，不解释数据中的模板；输出是纯文本，由驱动按协议编码。未知参数、未声明变量、无效模板、覆盖增删引用或改变代码约束拒绝。缺失时可选段跳过，必需段阻断该出口，不能据此关闭整场对话。`compose` 返回 `{parts,trace,blocked}`；parts 为 `{id,version,text,tool?,parameter?}`；trace 按项记录 `{id,version,reason,source}`，只含元数据，区分未命中与缺失，不保存真实正文。提交、受理、失败和未知另由具备证据的宿主记录，预览不是提交。

### 可选分层覆盖

`layers` 是宿主为本次请求选定的 `global → engine → model → project → session` 五层字典；每层以完整 ID 对应 `{version, action, text?}`。仅出厂声明可编辑的项目接受改动。`inherit` 不改上层，`replace` 保留引用，`append` 只追加无变量文字，`disable` 仅对可选且非工具出口有效；项目、会话只能继承或追加。旧版 `overrides` 先于显式分层处理。版本不符、越权和引用变化按单项诊断，声明为必需的无效项阻断本出口。`affectedBy(fragmentId)` 返回间接引用的出口；验证见 `scopes.test.ts`。这不是开放新磁盘配置或新增项目写权限。

## 维护与恢复

沿用 `evolve` 用户副本、文件历史与写前比对，不另建版本表。旧出厂、用户、新出厂按稳定条目三方合并：单方改动或双方相同直接采纳，双方异改保留用户并标冲突，缺共同基线不猜；不兼容时停用该项。全局→引擎→模型按声明选择可编辑项，项目和会话只追加；回退重新校验当前代码与权限。调用方必须持有原编辑权限；预览禁止触发同步、认领事件、发送或清除未读。

临时工作区验证入口：`server/src/promptEngineering/service.test.ts`，在 server 下执行 `../node_modules/.bin/vitest run src/promptEngineering/service.test.ts`。新增示例后改 count，预览只改对应文本；移除工具应跳过，必需版本阻断；未知参数和循环注册失败，恢复上一有效目录后再验。自动生成器尚未获准发布用户副本。
