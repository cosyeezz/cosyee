# skill.ts 模板

三种形态都导出 `<NAME>_SKILL_NAME`、`<NAME>_FULL_SKILL`（`${PLUGIN_NAME}:<name>`）、`<x>SkillMarkdown()`（测试用）与 `ensure<X>Plugin(o)`，`o` 至少含 `pluginDir` 与 `evolveFooter`。渲染统一走 `renderSkillDir({ dir, target: <pluginDir>/skills/<name>, vars, footer })`：递归复制 `assets/`，替换占位符，`scripts/` 下文件 0755，其余 0644，内容没变不重写，assets 里删掉的文件也会从目标目录删掉。

## 1. 纯文档型（参考 `ship/skill.ts`）

`vars` 只有 `SKILL_NAME`；scaffold 不带 `--scripts` 时生成的就是这种。脚本若由 SKILL.md 里写死的解释器调用（如 `python '<绝对路径>'`），在 vars 里放一个用 `shq(posixPath(script))` 拼好的命令。

## 2. `node "<脚本>"` 型（参考 `delegateProbe/skill.ts`）

```ts
const nodeCmd = (p: string, platform: NodeJS.Platform) =>
  `node "${posixPath(p, platform).replace(/"/g, '\\"')}"`;
// vars: { SKILL_NAME, PROBE_CMD: nodeCmd(path.join(scriptsDir, 'probe.mjs'), platform) }
```

依赖 PATH 里的 `node`，只适合面向开发者、源码环境必有 Node 的 skill。

## 3. sh 包装型（参考 `video/skill.ts`；scaffold `--scripts` 生成）

面向所有用户：安装版不一定有 Node，用应用自身的可执行文件跑脚本。

- 在 `<pluginDir>/bin/cosyee-<cmd>` 写 `#!/bin/sh` 包装：`exec '<process.execPath>' '<入口.mjs>' "$@"`；Electron 下（`process.versions.electron`）先 `export ELECTRON_RUN_AS_NODE=1`。
- 包装用 `writeIfChanged(file, text, 0o755)` 写，在 `renderSkillDir` 之后。
- vars 里 `<CMD>: shq(<包装路径>)`，SKILL.md 中写 `{{<CMD>}} <子命令>`。
- `ensure<X>Plugin` 接受 `platform`、`nodePath`、`isElectron` 便于测试。

## 测试要点（scaffold 生成的 `skill.test.ts` 已包含）

- 全名正确；默认开启的 `isBuiltinSkill(...)` 为真，仅手动的在 `BUILTIN_MANUAL_SKILLS` 里。
- 渲染到 `os.tmpdir()` 下的临时目录：assets 里每个文件都渲染出来，无 `{{大写名}}` 残留；SKILL.md 以 `---\nname: <name>\ndescription: ` 开头。
- 二次渲染不改 mtime。
- 包装型：`platform: 'win32'` 时路径为正斜杠，Electron 下含 `ELECTRON_RUN_AS_NODE=1`。
- 品牌词：先剥离允许的机器标识（`cosyee:<x>`、`cosyee-<x>`、`claude-plugin` 等路径段），再用与 `evolve/skill.test.ts` 相同的禁用词正则断言；SKILL.md、references、脚本都要查。
