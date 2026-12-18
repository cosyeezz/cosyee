---
name: {{SKILL_NAME}}
description: 仅在用户主动要求时触发。在本应用源码仓库里新建内置 skill（插件前缀下的 skill，随应用分发、可被 /evolve 优化）：生成骨架、逐项登记、写正文、测试与渲染实测，并清理被整合的外部同名 skill。不用于编写普通的项目级或用户级 skill，也不用于修改已有内置 skill 的正文。
---

# 新建内置 skill

前提：当前目录在本应用源码仓库内（存在 `server/src/skillAssets.ts`）。

## 流程

1. **明确需求**，缺哪项问哪项：
   - skill 短名（kebab-case，全名为 `cosyee:<短名>`）与 `server/src` 下的目录名（camelCase）；
   - 默认模式：`on`（模型自动触发）或仅手动（只对开发本应用有用、或误触发代价高的选仅手动）；
   - 是否要脚本；要的话命令短名是什么（包装命令为 `cosyee-<cmd>`）；
   - 整合哪些外部同名 skill（写进 `BUILTIN_OVERLAP_SKILLS`，内置开启时自动隐藏它们）。
2. **生成骨架**（只新建、不覆盖，结束时打印待办清单）：
   ```bash
   {{SCAFFOLD_CMD}} <短名> <目录名> [--manual] [--scripts] [--cmd <命令短名>]
   ```
   生成 `skill.ts`、`skill.test.ts`、`assets/SKILL.md`，带 `--scripts` 时再加 `assets/scripts/<cmd>.mjs` 入口。三种 `skill.ts` 形态见 `references/templates.md`，需要 `node "<脚本>"` 形态时按模板手改。
3. **逐项登记**：按 `references/registration.md` 做完全部登记，一处都不能漏。
4. **写正文**：按 `references/writing.md` 写 SKILL.md、references 与脚本。
5. **验证**：
   ```bash
   npm test -w server -- builtinSkills <目录名> evolve skillAssets
   npm run typecheck
   ```
   再把 skill 渲染到临时目录（调用 `ensure<X>Plugin({ pluginDir: <临时目录> })`），打开生成的 SKILL.md 看一遍，脚本实际跑一次每个子命令。
6. **清理被整合的外部 skill**：先列出所有副本路径（项目 `.claude/skills/`、`.agents/skills/`，用户目录 `~/.claude/skills/`、`~/.agents/skills/`，以及它们挂在全局配置里的 hook）给用户确认，再删除。

## 索引

- `references/registration.md`：需要登记的每一处（文件、表名、示例行）与无需登记的打包环节。
- `references/templates.md`：纯文档型、`node "<脚本>"` 型、sh 包装型 `skill.ts` 与测试要点。
- `references/writing.md`：frontmatter、品牌约束、占位符规则、篇幅预算、脚本约束。
