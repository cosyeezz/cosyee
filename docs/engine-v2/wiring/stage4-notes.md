# 第四阶段 A1 纪要：接线说明

存取在 `server/src/notes/`，`DecisionStore` 保留原方法，新增 `decisionStore.notes`（`NotesStore`）。
不接线也能运行：纪要写在 `<数据目录>/notes/<会话 id>/`，旧文件只读不改。行号是起点 `ccb8a42f` 上的约数。

## 已生效的行为变化

- 追加只在文件尾部加行，取消条数、字数、过少和清空拦截，不再写归档。旧归档仍可查看。
- 新链路 `engine/host/decisions.ts`：`record_decision` 只收 `text`，返回“已记录，继续”。传 `all` 会报错并给出文件位置。
- 整理提醒随 `record_decision` 的结果返回，不需要在轮末另外检查。
- `<数据目录>/decisions/` 下的旧文件只在永久删除会话时删，其余时候不改，main 版本能照常读。

## 应用接线（engine-next-wire）

| 位置 | 改法 | 怎么验 |
|---|---|---|
| `claude/manager.ts`，`new DecisionStore(stateDir)` | 传 `{ cwdOf }`，查会话、执行器、原生绑定、未结束和停止记录，未知返回 `undefined`。冷读优先看 `notes-index` | 新会话记录后出现 `<项目>/.cosyee/notes/<id>/notes.md` |
| 新链路主会话的系统提示 | 会话启动时 `const { dir } = store.notes.prepare(id, cwd)`，把 `notesPrompt(dir)` 放进系统提示，替换 `WORK_PROMPT.decision`。子代理不放 | 主会话提示里有实际目录，子代理没有 |
| 新链路工具定义（`engine/host/appResources.ts` 53） | `record_decision` 改用 `RECORD_NOTE_TOOL`，去掉 `all` | 工具清单里只有 `text` |
| `engine/host/appTools.ts`、`engine/pi/bridge.ts` | Manager 创建一个 `DecisionHost`，通过 `RunnerInit.decisions` 给 dual。两工具转给它；未传时保留旧入口 | 返回“已记录，继续” |
| 压缩工具及清单 | `notesPrompts: true`，`requestAppCompaction` 首次调端口 `checklist()`，第二次 `request(focus)`；手动清单同步登记。`compactContext(after)` 可取原文。统一压缩消费者、Manager 的 `onCompaction` 属并行任务，未替换其恢复注入 | `decisions.test.ts` 验原文，`appTools.test.ts` 和 `pi.test.ts` 验两次调用；端到端恢复待联调 |
| 分支（`claude/manager.ts` 7102-7150 及新链路 fork） | 新会话建好后 `store.notes.copyTo(原 id, 新 id, 新 cwd)`。目标已有内容时返回 `false`，可重复调用 | 新会话有全部条目和详情，之后互不影响 |
| 本机交接（8550 及新会话创建处） | 同上复制；指令用 `buildHandoffInstruction(items, held, digest, { notesCopied: true })`；新会话首轮用 `HANDOFF_NOTES_COPIED_NOTE` 代替 `HANDOFF_DECISIONS_NOTE`。无条目按旧指令。目标 id 到投递时才确定，届时复制以含整理轮补记；迟发失败退旧首轮提示并补正文 | 说明不含纪要全文，新会话面板有纪要 |
| 跨机交接 | 发送方 `exportBundle(id)` 得到 `{ path, data(base64) }[]`，随可选 `session.msg.notesBundle` 传，旧端读正文，不传账号设置；接收方 `importBundle(id, files, cwd)`，路径不合法会抛出且不写任何文件 | 对端内容一致 |
| 编号详情接口 | `http.ts` 3391-3400 旁加 `GET /api/sessions/:id/notes/:n`，返回 `{ text: store.notes.detail(id, n) }`，`null` 表示没有 | 点 `#3` 显示 `3.md` |
| 前端取数 | `web/src/core/api.ts` 加上面的接口；`SessionDock` 给 `DecisionList` 传 `loadDetail={(n) => …}`，用 `useCallback` 保持引用稳定。不传时编号按普通文字显示 | 同上 |
| 模型直接编辑后的面板刷新 | Manager 的 `onTurnEnd` 对当前 V2 实例调用 `refreshDecisions`，有订阅时才读并广播 | 编辑文件后面板更新 |
| 删除 | Trash 把冷会话 cwd 交给清理守卫，`forgetSession` 在丢弃 cwd 前调用 `decisionStore.delete(id)`，跳过幽灵清理 | 软删除后恢复，纪要还在 |

## 已知限制

- `\\server\share`、`\\wsl$` 等网络路径的会话写在数据目录，避免同步读写卡住服务或拉起虚拟机。虚拟机里的引擎能否读写该目录，由接线时按路径映射处理。
- 路径中的 `.cosyee` 或 `notes` 是链接时，退回数据目录。
- `git clean -xdf` 会清掉项目里的纪要。有旧纪要的会重新带入，之后新增的找不回来。
- 模型编辑 `notes.md` 与追加恰好同时发生时，编辑工具可能覆盖刚追加的行。只有主会话能写，风险低，没有加锁。
- 位置、整理阈值和旧归档兼容见 [会话纪要](../../hello/plan/intent-and-decisions.md)。

## 未测

真实引擎读写该目录是否弹授权、计划模式和虚拟机里能否写、真实长纪要的整理效果、面板实机截图。
