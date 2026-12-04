// Codex 翻译运行器（退化实现）：复用委派的 CodexPool（app-server 常驻进程，委派那套 features / skill 已关），
// 固定 cwd 预热并 hold；每次翻译开一个新线程，developerInstructions 直接是翻译提示（不套委派角色说明），
// 强度取 low（模型不支持时落到其默认档）；用完关闭线程。app-server 仍会注册自带的 shell / 补丁等工具，无法全部关掉。
import fs from 'node:fs';
import type { CachePoint, TranslateRoute } from '@cosyee/shared';
import type { BackendResult, BackendRunOptions } from '../delegate/backend.js';
import { pickAccount, type TranslateCreateOptions, type TranslateRun, type TranslateRunResult, type TranslateRunner } from './engine.js';
import { translateSystemPromptHot, translateUserMessage } from './prompt.js';

export interface CodexTranslateBackend {
  run(o: BackendRunOptions & { developerInstructions?: string }): Promise<BackendResult>;
  prewarm?(cwd: string, accountId?: string): void;
  hold?(cwd: string): () => void;
  forgetSession?(accountId: string, sessionId: string): void;
}

export interface CodexTranslateDeps {
  backend(): CodexTranslateBackend | null;
  candidates(route: TranslateRoute): string[];
  cwd(): string;
}

export function createCodexRunner(deps: CodexTranslateDeps, route: TranslateRoute, opts?: TranslateCreateOptions): TranslateRunner {
  const backend = deps.backend();
  if (!backend) throw new Error('没有安装 Codex CLI');
  const accountId = pickAccount(deps.candidates(route), opts?.exclude);
  if (!accountId) throw new Error('没有可用的 Codex 账号（未登录或已停用）');
  const cwd = deps.cwd();
  fs.mkdirSync(cwd, { recursive: true });
  const release = backend.hold?.(cwd) ?? (() => {});
  backend.prewarm?.(cwd, accountId);
  let disposed = false;
  const keep = setInterval(() => {
    if (!disposed) backend.prewarm?.(cwd, accountId);
  }, 60_000);
  keep.unref?.();

  const run = async (r: TranslateRun): Promise<TranslateRunResult> => {
    if (r.signal.aborted) throw new Error('已取消');
    let sid: string | undefined;
    let acc: string = accountId;
    let text = '';
    let model: string | undefined;
    try {
      const res = await backend.run({
        cwd,
        prompt: translateUserMessage(r.lang, r.text),
        routeAccountId: accountId,
        developerInstructions: translateSystemPromptHot(),
        defaults: { model: route.model, effort: 'low' },
        signal: r.signal,
        onSession: (s, a) => {
          sid = s;
          if (a) acc = a;
        },
        onModel: (m) => (model = m.model),
        ...(r.onUsage ? { onUsage: (pt: CachePoint) => r.onUsage?.(pt, { backend: 'codex', account: acc }) } : {}),
        onUpdate: (u) => {
          if (u?.sessionUpdate !== 'agent_message_chunk') return;
          const t = u.content?.type === 'text' && typeof u.content.text === 'string' ? u.content.text : '';
          if (t) {
            text += t;
            r.onDelta(t);
          }
        },
      });
      if (!text && res.response) {
        text = res.response;
        r.onDelta(res.response);
      }
      return { text, ...(model ? { model } : {}) };
    } finally {
      if (sid) backend.forgetSession?.(acc, sid);
    }
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearInterval(keep);
    release();
  };
  // 预热是后台的（prewarm 不报告完成），这里直接视为就绪
  return { oneShot: false, accountId, ready: Promise.resolve(), exited: new Promise<string>(() => {}), run, dispose };
}
