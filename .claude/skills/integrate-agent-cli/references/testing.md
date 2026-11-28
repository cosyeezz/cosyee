# 测试惯例

测试框架是 vitest。server 的测试文件平铺在 `server/src/*.test.ts`，web 的测试和组件放在一起。

## 每个后端的测试矩阵（以 Codex 为例）

| 文件 | 测什么 | 手段 |
|---|---|---|
| `<id>.test.ts` | 可执行文件定位的优先级（`COSYEE_<ID>` > PATH > 默认目录）、npm 垫片穿透 | 在临时目录里伪造目录结构 |
| `<id>Config.test.ts` | StateStore 持久化和 sanitize、`<id>AccountsRoot` 的环境变量覆盖、路线中的 effort 校验 | 纯函数 |
| `<id>Events.test.ts` | 事件翻译状态机：delta 和 completed 去重、工具调用、diff 转成 Edit/Write、用量基线 | 内联真机样本 |
| `<id>AppServer.test.ts` / `<id>Backend.test.ts` | 进程池分桶、并发、看门狗、崩溃重试、取消、模型列表、参数拼装 | 内存版 `FakeChild`（`PassThrough` + `Writable`），对每一行请求给出应答 |
| `<id>Process.test.ts` | 真子进程：`spawnSpec`、UTF-8 拆包、中断、意外退出、`dispose` 杀进程树 | `beforeAll` 里写一个 `fake-<id>.cjs`，再包一层 `.cmd`/`.sh` |
| `<id>Cli.test.ts` | 版本解析和缓存、安装升级渠道、`findNpm` 绝对路径、日志脱敏 | mock `runCommand` |
| `<id>Accounts.test.ts` | 凭据解析、去重哈希、登录/取消/超时/切换/移除、HTTP 路由 | 假进程 + 临时目录 |
| `<id>Live.test.ts` / `<id>LiveSmoke.test.ts` | 真机冒烟 | 用环境变量控制开关 |

此外还有通用测试，新后端也要在其中补用例：`delegateUsage.test.ts`、`subagentRoutes.test.ts`、`delegate.test.ts`、`delegateRecord.test.ts`、`ledger/collect/collect.test.ts`。web 侧要补 `cost.test.ts`、`Subagents.test.tsx`、`reducer.delegate.test.ts`，完整接入还要补 `<Id>Account*.test.tsx`。

最小接入的底线是：事件翻译、用量适配、定位、一个假 CLI 子进程的 run/续聊/取消测试，再加上 live 冒烟。

Claude 类 stream-json 后端可以直接参考 `claudeBackend.test.ts` 和 `delegateClaudeBugs.test.ts`。后者就是用 `fake-claude.cjs` 测真实 spawn 的范例。

## Live 测试开关

```ts
const live = process.env.COSYEE_<ID>_LIVE === '1'
describe.skipIf(!live)('<id> live', () => { ... })
```

- 默认跳过，CI 和全量 `npm test` 都不会跑。
- 运行方式：`COSYEE_<ID>_LIVE=1 npx vitest run src/<id>Live` （在 `server/` 目录下执行）。
- 工作目录用 `mkdtempSync` 建临时目录。测沙箱拦截时先 `git init -q`。
- **绝不修改用户的 `~/.<cli>`**。登录类测试使用临时账号目录，拿到 url 或 userCode 后立即调用 `cancelLogin`。

## Fixture

- 第三方后端**不往 `shared/fixtures/` 放录制的大文件**。把真机抓到的帧精简后直接内联进测试，并在注释里写明来源（版本和日期）。
- 抓样本的方法见 `probe.md` 第 3 节。每一种帧类型至少保留一条，必须包含认证失败的帧和多请求时的 usage 帧。
