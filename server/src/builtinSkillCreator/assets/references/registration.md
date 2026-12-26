# 登记清单

下文 `<name>` 为短名（kebab-case），`<dir>` 为目录名（camelCase），`<X>` 为目录名首字母大写。`server/src/builtinSkills.test.ts` 会校验 1–6 项是否一致，漏了会失败。

| # | 文件 | 位置 | 加什么 |
|---|------|------|--------|
| 1 | `server/src/server.ts` | 文件头 import；`browserPlugin()` 里的 `renderSafely(...)` 列表（`evolve` 那行之前） | `import { ensure<X>Plugin } from './<dir>/skill.js';`<br>`renderSafely('<name>', () => ensure<X>Plugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:<name>') }));` |
| 2 | `server/src/evolve/userAssets.ts` | `ASSET_DIRS` | `'<dir>',` |
| 3 | `server/src/evolve/targets.ts` | `SKILL_DIR_BY_NAME` | `'<name>': '<dir>',` |
| 4 | `server/src/evolve/skill.ts` | `EVOLVE_SKILL_DIRS` | `'cosyee:<name>': '<dir>',` |
| 5 | `shared/src/protocol.ts` | `BUILTIN_SKILLS`（默认开启的才加） | `'cosyee:<name>'` |
| 6 | `server/src/capabilities/skillMode.ts` | `BUILTIN_MANUAL_SKILLS`（默认仅手动的才加，与第 5 项二选一） | `'cosyee:<name>'` |
| 7 | `server/src/capabilities/skillMode.ts` | `BUILTIN_OVERLAP_SKILLS`（整合了外部 skill 才加） | `'cosyee:<name>': ['外部短名', ...],` |

同步修改的测试：
- `server/src/evolve/skill.test.ts`：`EVOLVE_SKILL_DIRS` 键集合的 `toEqual` 断言加上新全名（按字母序）。
- 可选：`server/src/evolve/apply.test.ts` 的内置目标断言加 `skill:cosyee:<name>`。

无需登记：
- 打包：`server/scripts/bundle.mjs` 与 `desktop/scripts/build.mjs` 会自动复制所有 `server/src/*/assets`。
- 资源监听：源码模式下改 `assets/` 会自动重新渲染。
- 技能面板：读的是 CLI 实际加载的 skill，渲染出来就会出现。

自检：重启服务后技能面板出现新 skill 且默认模式正确；`<数据目录>/claude-plugin/skills/<name>/` 文件齐全、无 `{{` 残留；`/evolve list --target skill:cosyee:<name>` 能列出全部文件。
