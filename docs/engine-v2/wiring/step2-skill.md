# engine-v2 第 2 步：宿主 Skill 处理器与非 Claude 子代理标记防伪

## 范围与文件

| 文件 | 类型 | 职责 |
|---|---|---|
| `server/src/engine/host/skill.ts` | 新增 | `SkillHandlerDeps` / `createSkillHandler(deps): ToolHandler`：非 Claude 引擎经 `ResourceResolver.skillContent` 读取 on 状态的技能正文。 |
| `server/src/engine/host/skill.test.ts` | 新增 | 6 例：正文格式、frontmatter、`${CLAUDE_SKILL_DIR}`、正斜杠、拒绝条件、不附加 args、沙箱映射与软链接、经 `createToolRouter` 合并跑通、非 Claude/Claude 目录覆盖。 |
| `server/src/engine/host/toolHandlers.ts` | 修改 | `HostToolHandlerDeps` 增加可选 `skill`；仅注入时注册 `handlers.Skill`。 |
| `server/src/engine/host/toolHandlers.test.ts` | 修改 | 豁免表移除 `Skill`，目录覆盖测试注入 `skill` 并要求未注入时无 `Skill` 处理器；保留 EnterPlanMode、ExitPlanMode、AskUserQuestion 豁免。 |
| `server/src/engine/resources/mcp.subagent.test.ts` | 新增 | 4 例：`createCosyeeMcp` 与 Codex/Agy `Bridge` 不透传伪造的 `subagent`；Claude 适配器真实子代理仍被拒绝。 |
| `docs/engine-v2/wiring/step2-skill.md` | 新增 | 本接线说明。 |

未修改 `resources/mcp.ts`、`resources/index.ts`、`catalog.ts`、`adapters/**` 生产代码、`runtime/**`、`consumers/**`、两份 `contract.ts`、`shared/**`、`server.ts`、`http.ts`、`progress.md`，也未触碰工作树里其他包/其他任务的未提交文件。

## 模块与接口

### `server/src/engine/host/skill.ts`

```ts
export interface SkillHandlerDeps {
  resolver: Pick<ResourceResolver, 'skillContent'>;
  requestFor(sessionId: string): ResourceRequest | Promise<ResourceRequest>;
}
export function createSkillHandler(deps: SkillHandlerDeps): ToolHandler;
```

- `call.args.skill` 不是字符串、为空或只有空白：直接抛 `Error('技能不存在或未启用')`，不调用 `requestFor` / resolver；由 `createToolRouter`（`host/tools.ts:9-19`）捕获并转成 `{ content: [{ type: 'text', text: '技能不存在或未启用' }], isError: true }`。
- 读取：`const request = await deps.requestFor(call.sessionId)`（支持同步或 Promise），再 `await deps.resolver.skillContent?.(request, skill, 'model')`。
  - `source` 固定 `'model'`：只允许 on 状态的 skill，off、`user-invocable-only`（manual）和管理包（pack）都返回 null。
  - resolver 未提供 `skillContent` 或返回 `null` 时同样抛「技能不存在或未启用」，不回退旧扫描。
- 成功输出：`Base directory for this skill: <dir>\n\n<body>`。
  - `EngineResourceResolver.skillContent` 已经在 `resources/index.ts:160` 做 `render.mount(host).replaceAll('\\', '/')`，并在 `resources/index.ts:161` 用该 dir 替换正文里的 `${CLAUDE_SKILL_DIR}`；handler 仍做一次幂等的 `hit.dir.replaceAll('\\', '/')`，保证自定义或其他 resolver 返回 Windows 路径时目录也是正斜杠。
  - 不再次替换 body 里的 `${CLAUDE_SKILL_DIR}`，不读取/附加 `args`。
  - 不复用旧 `kitTools`（`kit/tools.ts`）或同步 `skillsDisk` 扫描。

### `server/src/engine/host/toolHandlers.ts`

- `HostToolHandlerDeps` 新增可选字段 `skill?: SkillHandlerDeps`。
- 注册逻辑：`if (deps.skill) handlers.Skill = createSkillHandler(deps.skill);`。
- 未注入时行为与原来一致，现有调用方无需改动；注入后与其他处理器一样与 `createDecisionHost().handlers` 合并交给 `createToolRouter`。

## 装配注入说明

```ts
import { createHostToolHandlers } from './engine/host/toolHandlers.js';
import { createDecisionHost } from './engine/host/decisions.js';
import { createToolRouter } from './engine/host/tools.js';

const hostHandlers = createHostToolHandlers({
  jobsFor: (sessionId) => /* 原有注入 */,
  ctxFor: (sessionId) => /* 原有注入 */,
  sessionMessenger: /* 原有注入 */,
  vault: /* 原有注入 */,
  confirmIntentFor: (sessionId) => /* 原有注入 */,
  skill: {
    // 与 RegistryOptions.resources 共用同一个 EngineResourceResolver（createResourceResolver 的结果）
    resolver: resources,
    requestFor: (sessionId) => {
      const session = liveSessions.get(sessionId); // runtime Session（有运行中进程的会话）
      if (!session) throw fault('SESSION_NOT_FOUND', '会话不存在');
      const record = session.record;
      return {
        type: record.account.type,
        accountId: record.account.accountId,
        cwd: record.cwd,
        sessionId: record.sessionId,
        kind: record.kind,
        policy: record.resources,
        unattended: !!record.unattended,
        ephemeral: !!record.ephemeral,
        paths: session.paths,
      };
    },
  },
});
const handlers = { ...hostHandlers, ...decisionHost.handlers };
const callTool = createToolRouter(handlers);
```

`requestFor(sessionId)` 的字段来源与注意点：

| `ResourceRequest` 字段 | 从会话记录取值 | 说明 |
|---|---|---|
| `type` | `record.account.type` | 引擎类型；不要从 sessionId 或外部参数推断账号。 |
| `accountId` | `record.account.accountId` | 账号归属跟随会话记录。 |
| `cwd` | `record.cwd` | 项目目录，用于项目 Skill 发现与 `renderer` 路径映射。 |
| `sessionId` | 入参 `sessionId` / `record.sessionId` | 仅作请求标识。 |
| `policy` | `record.resources` | 会话显式 `ResourcePolicy`（`OpenSession.resources`）；缺省 `undefined` 沿用引擎默认。 |
| `kind` | `record.kind` | runtime `add()` 已把缺省 `kind` 规范为 `'chat'`。 |
| `unattended` | `!!record.unattended` | 无人答复会话。 |
| `ephemeral` | `!!record.ephemeral` | ephemeral 且无显式 `policy.skills` 时 `skillContent` 恒返回 null（`resources/index.ts:71-73`、`153`）。 |
| `paths` | 运行中 runtime `Session.paths` | `ResourceRequest.paths` 是实时 `PathMap`（`toGuest`/`toHost`）；`Session.start()` 从 `placement.driver(account).paths` 赋值，宿主机为 `undefined`。`RecordData.paths` / `EngineSessionInfo.paths` 只是 `{ guest, host }[]` 展示映射，不能当 `PathMap` 使用。 |
| `systemPrompt` | 可省略 | `skillContent` 不使用该字段。 |

- `resolver` 必须与 `RegistryOptions.resources` 使用同一个实例，避免策略、watch 和 Skill 基线状态分裂。
- `requestFor` 每次调用都实时读取当前 `Session.paths`；若会话进程重启或沙箱挂载变化，应反映最新映射，不要长期缓存旧 `PathMap`。
- 找不到会话时抛出 `SESSION_NOT_FOUND`，经 router 会变成工具错误；不要返回伪造或空 `cwd` 的请求，否则可能读错项目 Skill。
- 装配位置：宿主创建新引擎会话时，把 `createHostToolHandlers` 结果与 `createDecisionHost().handlers` 合并交给 `createToolRouter`，注入 `RegistryOptions.callTool`。本次任务未在宿主入口接线；`resources/catalog.ts:52-63` 已为非 Claude 引擎生成 `Skill` 并在 Claude 目录过滤掉，本身无需修改。

## 与旧实现的差异

旧实现 `server/src/engine/kit/tools.ts:63-75`：同步 `visibleSkills(scope())` + `fs.readFileSync` + `splitFrontmatter`，自行替换 `${CLAUDE_SKILL_DIR}`，目录反斜杠换正斜杠，只按名字查找，不区分空 skill 特殊提示。

新实现差异：

- 只经 `EngineResourceResolver.skillContent(r, id, 'model')`，遵守完整异步资源解析管线；仅 on 状态的 Skill 可被模型读取，off、manual（`user-invocable-only`）、pack（如 `offices:xlsx`）均被拒绝；管理包不向模型目录开放。
- resolver 已做 frontmatter 剥离、`${CLAUDE_SKILL_DIR}` 替换、沙箱路径映射（`resources/index.ts:150-174`），并已限制项目外软链接（`resources/skills.ts:93-97`）；目录本身已转正斜杠，handler 的反转斜杠是幂等防御，不重复替换正文。
- `args.skill` 类型不对、为空或纯空白时与找不到一样返回「技能不存在或未启用」（`isError: true`）。
- 不附加 `args`，与旧实现一致。
- 不引用旧 `kitTools` / `skillsDisk` / 同步扫描，不引入旧全局状态。
- 错误通过抛 `Error` 交给 router 统一转 `isError`，不返回假成功。
- `ResourceResolver.skillContent` 在契约中为可选方法，未提供时按不存在拒绝，不回退旧扫描。

## 子代理标记结论

- `createCosyeeMcp`（`resources/mcp.ts:77-79`）构造 `host.callTool` 调用时只传 `{ sessionId, name, args, turnId, toolUseId }`，不读取客户端 `params.subagent`、`params._meta.subagent` 或 `args.subagent` 作为调用级标记；`params.arguments` 原样透传为 `args`（其中同名键只是普通工具参数，宿主处理器读的是 `call.subagent`）。
- Codex/Agy `Bridge`（`adapters/codex/common/resources.ts:394-406`）只从 `params._meta?.toolUseId` 取 `toolUseId`，随后调用 `host.callTool({ name, args, sessionId, turnId, toolUseId })`，同样不把客户端伪造的 `subagent` 透传为调用级字段。
- 结论：非 Claude 驱动没有可验证的子代理来源，保持不传 `subagent` 是正确行为；各引擎原生子代理已被禁用/封禁或由 Cosyee `delegate` 接管（Agy/Codex 原生子代理工具封禁；DSH 的 `dsh/profile.ts` 禁用 subagent 相关特性；Pi 侧由提示引导 delegate）。
- Claude 适配器有可验证来源：`adapters/claude/session.ts:309-312` 根据子代理 assistant 消息记录的 `tool_use` id（`session.ts:457-465`）设置 `call.subagent`；因此真正来自子代理的 `confirm_intent`、`record_decision`、`request_compaction` 仍被宿主处理器拒绝，防伪测试覆盖了这三条。
- Codex v2 `spawn_agent`（`adapters/codex/common/resources.ts:19`）对模型/界面的可见性留到第 3 步实测；本次只验证 MCP/Bridge 不透传伪造的 `subagent`，不修改 `mcp.ts` 与 Bridge 生产逻辑。

## 验收项与测试对应

| 验收项 | 测试 |
|---|---|
| 正文格式、frontmatter 剥离、`${CLAUDE_SKILL_DIR}` 替换、dir 正斜杠、不附加 args | `host/skill.test.ts`「返回正文格式…」 |
| resolver 返回 Windows 路径时反转斜杠、不二次替换正文 | `host/skill.test.ts`「resolver 返回 Windows 路径时…」 |
| skill 为空/空白/非字符串、不存在、off、manual、pack 拒绝 → isError | `host/skill.test.ts`「skill 为空、不存在、off、manual、pack 时拒绝…」 |
| 沙箱会话映射 dir + 项目外软链接不能绕过 | `host/skill.test.ts`「沙箱会话使用映射后的目录…」 |
| 经 `createToolRouter` 合并宿主与纪要处理器跑通 | `host/skill.test.ts`「经 createToolRouter 合并…」 |
| codex/agy/pi/codebuddy/dsh/kirocli/unknown 目录含 Skill；Claude 目录不出现 cosyee Skill；未注入无处理器 | `host/skill.test.ts`「非 Claude 目录都包含 Skill…」、`host/toolHandlers.test.ts` 目录覆盖用例 |
| `toolHandlers` 豁免表移除 Skill、保留其余三项豁免 | `host/toolHandlers.test.ts` 目录覆盖用例 |
| `createCosyeeMcp` 忽略参数/顶层/`_meta` 伪造的 subagent | `resources/mcp.subagent.test.ts` 第 1 例 |
| Codex/Agy Bridge 忽略伪造的 subagent | `resources/mcp.subagent.test.ts` 第 2/3 例（`it.each`） |
| Claude 适配器真正来自子代理时三工具被拒 | `resources/mcp.subagent.test.ts` 第 4 例 |
| 既有处理器/MCP/资源解析回归 | `host/toolHandlers.test.ts`、`host/decisions.test.ts`、`resources/mcp.test.ts`、`resources/index.test.ts` |

## 变异自证

4 处均按「改坏 → 对应测试失败 → 恢复 → sha256 与改动前一致」执行：

| 文件基线 sha256 | 改坏方式 | 失败测试 | 恢复后 sha256 |
|---|---|---|---|
| `skill.ts` `FF6BA374A4521A41C88812D53C54E1EDC5F1099AD0690802F38C35F6D62280AB` | 删除 `if (!hit) throw new Error(MISSING);` | `host/skill.test.ts`「skill 为空…」1 failed（收到 `Cannot read properties of null (reading 'dir')`） | `FF6BA374A4521A41C88812D53C54E1EDC5F1099AD0690802F38C35F6D62280AB` 一致 |
| `skill.ts` 同上 | 把 `args` 附加进正文 | `host/skill.test.ts`「返回正文格式…」1 failed（正文多出 `--ignored 额外参数`） | `FF6BA374A4521A41C88812D53C54E1EDC5F1099AD0690802F38C35F6D62280AB` 一致 |
| `toolHandlers.ts` `58F7674AE3FBDC87DC428B6E1090AD473D801577ED3C68F8CCBDEB8E199E1E09` | 去掉 `if (deps.skill)`，未注入时也注册 `Skill` | `host/toolHandlers.test.ts`「目录覆盖…」1 failed（`plain.Skill` 为函数而非 undefined） | `58F7674AE3FBDC87DC428B6E1090AD473D801577ED3C68F8CCBDEB8E199E1E09` 一致 |
| `skill.ts` 同上 | 去掉 `dir` 反转斜杠（改为 `const dir = hit.dir;`） | `host/skill.test.ts`「Windows 路径…」1 failed（输出 `C:\skills\demo`） | `FF6BA374A4521A41C88812D53C54E1EDC5F1099AD0690802F38C35F6D62280AB` 一致 |

## 验证结果

- 定向测试（工作目录 `server/`，临时 `COSYEE_HOME` 与 `COSYEE_PORT=0`）：
  `npx vitest run src/engine/host/skill.test.ts src/engine/host/toolHandlers.test.ts src/engine/host/decisions.test.ts src/engine/resources/mcp.subagent.test.ts src/engine/resources/mcp.test.ts src/engine/resources/index.test.ts`
  → **6 个文件、82 例全部通过**（skill 6 + toolHandlers 8 + decisions 9 + mcp.subagent 4 + mcp 16 + resources/index 39）。
- 类型检查（按当前工作树实测）：仓库根目录 `npx tsc -p server/tsconfig.json --noEmit` 退出码 0、零错误；根目录 `npm run typecheck`（shared/server/web/desktop）同样退出码 0。
- 测试不启动真实 CLI、不使用真实账号、不访问外网、不写用户目录；仅 `mcp.subagent.test.ts` 按既有 `mcp.test.ts` 方式在 `127.0.0.1` 临时端口测试 Bridge/MCP。

## 未测项与风险

- 未在真实宿主入口装配 `HostToolHandlerDeps.skill`，未做真实非 Claude CLI 联调；`requestFor` 用 `Session.record` 与实时 `Session.paths` 的接线示例需在第 3 步装配时确认，尤其 VM 会话进程重启/挂载变化后的 `paths` 刷新时机。
- 装配漏注入 `skill`（或误注入无 `skillContent` 的 resolver）时，`Skill` 工具会返回 `UNSUPPORTED`（未注册）或「技能不存在或未启用」（resolver 缺失），不会回退旧扫描；需在装配清单中显式检查。
- 非 Claude 驱动没有子代理标记来源；各引擎原生子代理是否全部被策略/封禁拦住依赖适配器实现，本次未做真实 CLI 探测；Codex v2 `spawn_agent` 可见性待第 3 步实测。
- 未运行 server 全量测试（仅相关定向文件与 server `tsc`），未改禁止清单文件；未修改 `docs/hello`（受本次文件范围限制）。
