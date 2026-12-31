---
paths:
  - server/src/promptEngineering/
  - server/src/capabilities/skills.ts
  - server/src/engine/shared/skillSource.ts
  - server/src/capabilities/skillReference.ts
  - server/src/paths.ts
  - server/src/capabilities/skillMode.ts
  - server/src/capabilities/files.ts
  - server/src/capabilities/frontmatter.ts
  - server/src/capabilities/catalog.ts
  - server/src/capabilities/session.ts
  - server/src/capabilities/preferences.ts
  - server/src/claude/manager.ts
  - server/src/skillsDisk.ts
  - server/src/skillDetail.ts
  - server/src/engine/shared/skillMention.ts
  - server/src/delegate/skillInject.ts
  - server/src/evolve/targets.ts
  - web/src/ui/capabilities/
  - web/src/ui/preview/SkillPage.tsx
  - web/src/ui/evolve/SkillsTab.tsx
---

## 概要

内置资源根由 `paths.ts:builtinResourceRoot` 选择：干净安装使用数据根的 `builtin/`，已有独立 `claude-plugin/` 时旧树优先，不移动、不混读。`engine/shared/skillSource.ts` 统一解析两种目录变量，按执行端路径单次绑定。`CapabilitySession.resolveSkillReference` 仅预检本地当轮已交付、版本未变、正文明确引用的单层 references/*.md（≤16 KiB），不读正文、不授权。Pi 1.12.0 原生 Read 在预检后按路径重新打开，不能保证文件身份或 16 KiB 上限，故未接入；不能把脚本路径改成相对于项目的 `./`。宿主 Skill 工具只返回正文。`engine/shared/skillMention.ts:renderSkillBody` 统一手动点名与委派的展示，纯文本不附根目录，超限不交付。ACP、Codex/Agy 与 Claude 按可用工具名引导加载；资源依赖正文与 Claude 无宿主工具时的原生读取仍有路径兼容，不能视为全部隐藏。目标见 `docs/architecture/unified-capabilities.md`。

内置 `cosyee:prompt-engineering` 默认开启，入口 `server/src/promptEngineering/assets/SKILL.md`。开发本应用能力涉及模型行为时按 `docs/architecture/prompt-authoring-standard.md` 设计、编写、审查和分析迁移；`docs/architecture/prompt-service-v1.md` 已定义注册与纯装配，修改前按 `prompt-migration.md` 核对具体出口；不自动写入用户副本。技能先区分已定约束、示例和待决项，新增交付可评审文案，修改只给最小差异，审查迁移核对反例和正反场景。不要把技能正文当作另一份标准。

Cosyee 只从当前执行环境的 `~/.agents/skills/` 和 `<项目>/.agents/skills/` 加载外部技能，保留内置插件及管理包。加载目录与原生扫描目录分离。未接入的远端和沙箱不能复用本机路径。

- `capabilities/skills.ts` 的 loadShared 校验技能目录及主文档。nativeSources 和宿主配置提供识别到的原生候选目录。SkillLibrary.scan 只比较原生和共享副本，返回来源、范围、文件规模、同步状态及相对路径差异。扫描不会导入、建模、运行脚本或注册原生技能。CLI 原生自载独立标明，遇到名称冲突时暂扣共享项。旧的纯名称读取入口不能任意挑选重名项。
- 用户从管理页选择一项或多项。原生全局只能进入共享全局，项目只能进入对应项目。服务端重新计算来源、目标、快照和选择版本，逐项核对。相同跳过，来源消失保留副本。目标有本地修改、来源冲突或同名时先显示差异，须选保留或覆盖。原件不写回，不联动删除。
- 整树比较包括脚本、引用、资源、目录和权限位。拒绝越界、链接、硬链接文件、危险名字、大小写冲突和同一目录。限深度 24、项目数 4096、单件 32 MiB、合计 128 MiB，主文档限 512 KiB。暂存在同范围 `.agents/.cosyee-sync/<随机编号>/new`，校验后替换，已有内容留在 previous。捕获到失败时尝试还原，未确认时重新比较。主动移除仅把共享副本移到同范围 `.agents/.cosyee-removed/`。
- 技能模式唯一规则：`server/src/capabilities/skillMode.ts`（`resolveSkillMode` / `configuredSkillMode` / `activeOverlapBases`）统一维护内置默认开启/手动、未知内置关闭、共享默认手动、`agent-browser` 默认关、同名重叠强制关与不可用云端/自带技能关闭；`Manager.skillModes`、`engine/resources/applicationSkills.ts` 与 `capabilities/catalog.ts` 均调用此纯函数。
- 内置与旧全局开关保留。外部技能默认仅手动。全局关阻止本范围放行。全局开单凭名称不能激活同名文件，旧页明确选择时附带当前会话和文档版本，跨项目、换号、重开或内容变化后须重新核对选择。旧开关值保留。能力管理另设当前范围覆盖。常驻或按需的选择与本次安装关联，同来源正常更新可保留，换来源、替换或重装须重新选择。禁用与手写关键词保留。目录识别依赖可信宿主状态和文件系统，勿在多处同时替换同一目标。
- 全局开关的确认记录由 GlobalSkillChoices 按名称摘要、范围标识和安装标识保存。切回手动或关会撤销同名的全局确认，包括暂时关闭的项目。不会替用户清除各范围另设的覆盖。记录损坏时拒绝激活并保留原件。进程退出后，已打开的订阅只恢复静态策略。换号、关停或排空期间不恢复旧选择。无本项目文档或原生观测的裸名不能仅凭全局设置出现在侧栏。
- 经允许加载时，Skill 交付处理文档头后的正文、技能名与执行环境根目录，支持 `${SKILL_DIR}` 与 `${CLAUDE_SKILL_DIR}`。不递归改写 Markdown。由模型决定按正文分支用原 Read 读取相对引用、用 Shell 运行脚本，遵循现有沙箱与审批。缺少能力时明示限制。没有 Skill(path) 和 SkillRead。

## 踩坑

- `Manager.removeSkill` 移除项目共享副本后按项目隐藏 CLI 仍回报的旧名称；静态和运行中面板共用，其他项目同名技能不受影响。该项目重新扫描到文件时撤销隐藏，不删除禁用策略。

- 同步完成只表示共享副本更新。缓存的右栏收到当前项目与全局差量，不能据此认定 CLI 已加载。既有 Claude/Codex 启动清单斜杠处理、Unicode 和占位符存在冻结限制。真实可见性待实测。
- 对话、委派、恢复、成长和旧详情均需检查来源。委派沿用父会话项目和授权，成长只处理全局共享技能。版本变化或未授权时停止，不探测未获准文件。

## 关键变更

隔离候选未提交。目录身份与内容版本分开，避免仅凭同名或相同正文给被替换的脚本沿用许可。
