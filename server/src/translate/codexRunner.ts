// Codex 文本运行器：使用独立的受限 CodexPool，固定 cwd 预热，每次新建临时线程，用完关闭。
import fs from 'node:fs';
import { scheduler } from '../scheduler/index.js';
import { isDelegateEffort, type CachePoint } from '@cosyee/shared';
import type { BackendResult, BackendRunOptions } from '../delegate/backend.js';
import { NoTranslateAccountError, pickAccount, type TextRouteStep, type TranslateCreateOptions, type TranslateRun, type TranslateRunResult, type TranslateRunner } from './engine.js';
import { translateSystemPromptHot, translateUserMessage } from './prompt.js';

export interface CodexTranslateBackend {
  run(o: BackendRunOptions & { developerInstructions?: string; images?: TranslateRun['images'] }): Promise<BackendResult>;
  prewarm?(cwd: string, accountId?: string): void;
  hold?(cwd: string): () => void;
  forgetSession?(accountId: string, sessionId: string): void;
}

export interface CodexTranslateDeps {
  backend(): CodexTranslateBackend | null;
  candidates(route: TextRouteStep): string[];
  cwd(): string;
}

let runnerSequence = 0;

export function createCodexRunner(deps: CodexTranslateDeps, route: TextRouteStep, opts?: TranslateCreateOptions): TranslateRunner {
  const backend = deps.backend();
  if (!backend) throw new Error('没有安装 Codex CLI');
  const accountId = pickAccount(deps.candidates(route), opts?.exclude);
  if (!accountId) throw new NoTranslateAccountError('没有可用的 Codex 账号（未登录或已停用）');
  const cwd = deps.cwd();
  fs.mkdirSync(cwd, { recursive: true });
  const release = backend.hold?.(cwd) ?? (() => {});
  backend.prewarm?.(cwd, accountId);
  let disposed = false;
  const keep = scheduler.upsertKeyed({
    id: 'session.translate.codex.prewarm',
    owner: `account:${accountId}`,
    title: 'Codex 文本运行器定期预热',
    group: 'session',
    lane: 'process',
    cost: 'medium',
    schedule: { kind: 'interval', everyMs: 60_000 },
    run: () => { if (!disposed) backend.prewarm?.(cwd, accountId); },
  }, `${accountId}:${++runnerSequence}`);

  const run = async (r: TranslateRun): Promise<TranslateRunResult> => {
    if (r.signal.aborted) throw new Error('已取消');
    let sid: string | undefined;
    let acc: string = accountId;
    let text = '';
    let model: string | undefined;
    try {
      const res = await backend.run({
        cwd,
        prompt: opts?.rawMessage ? r.text : translateUserMessage(r.lang, r.text),
        routeAccountId: accountId,
        images: r.images,
        developerInstructions: opts?.systemPrompt ?? translateSystemPromptHot(),
        defaults: { model: route.model, effort: isDelegateEffort(opts?.effort) ? opts.effort : route.effort ?? 'low' },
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
    scheduler.unregister(keep);
    release();
  };
  // 预热是后台的（prewarm 不报告完成），这里直接视为就绪
  return { oneShot: false, accountId, ready: Promise.resolve(), exited: new Promise<string>(() => {}), run, dispose };
}
