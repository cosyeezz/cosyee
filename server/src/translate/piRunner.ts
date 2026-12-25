// Pi 翻译运行器：预启动一个单次待命的 `pi --mode rpc` 进程（不存会话、无工具 / skill / 扩展 / MCP / 上下文文件、思考关），
// 起好后用 get_state 确认就绪；请求到来时发一条 prompt，流式转发 text_delta，结束（agent_settled）后进程即弃。
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { isDelegateEffort, type DelegateEffort } from '@cosyee/shared';
import { ensurePiAgentDir, piAccountEnv } from '../accounts/pi-env.js';
import { piSpawnSpec, type PiInfo } from '../delegate/pi.js';
import { fitPiLevel } from '../delegate/piBackend.js';
import { type PiAccountRef } from '../delegate/parse/pi.js';
import { PiRpcProcess } from '../delegate/piRpc.js';
import { PiUsageAdapter } from '../delegate/usage/piUsage.js';
import { checkTranslatePrompt, NoTranslateAccountError, pickTranslateAccount, StaleTranslateAccountError, waitTranslateReady, type TextRouteStep, type TranslateCreateOptions, type TranslateRun, type TranslateRunResult, type TranslateRunner } from './engine.js';
import { translateSystemPromptHot, translateUserMessage } from './prompt.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export interface PiTranslateDeps {
  info(): PiInfo | null;
  candidates(route: TextRouteStep): string[];
  accountFor(id: string): PiAccountRef | null;
  executionGeneration?(id: string): number | undefined;
  cwd(): string;
  spawn?: typeof nodeSpawn;
  kill?: (pid: number) => void;
}

/** 翻译用 pi 的命令行参数（不含 node 与 cli.js） */
export function piTranslateArgs(o: { provider: string; model: string | null; system: string; effort?: DelegateEffort | null }): string[] {
  return [
    '--mode', 'rpc',
    '--offline',
    '--no-session',
    '--no-tools', '--no-skills', '--no-extensions', '--no-mcp', '--no-context-files', '--no-prompt-templates', '--no-themes', '--no-approve',
    '--thinking', fitPiLevel(undefined, o.effort) ?? 'off',
    '--system-prompt', o.system,
    // Pi 要求 --provider 必须配 --model；没选模型时都不传，由 Pi 按账号目录里的凭据挑默认模型
    ...(o.model ? ['--provider', o.provider, '--model', o.model] : []),
  ];
}

export function createPiRunner(deps: PiTranslateDeps, route: TextRouteStep, opts?: TranslateCreateOptions): TranslateRunner {
  const info = deps.info();
  if (!info) throw new Error('未安装 Pi');
  const selected = pickTranslateAccount(deps.candidates(route), opts?.exclude, deps);
  const account = selected ? deps.accountFor(selected.accountId) : null;
  if (!selected || !account) throw new NoTranslateAccountError('没有可用的 Pi 账号（未登录或已停用）');
  const { accountId, accountGeneration, accountCurrent } = selected;
  if (account.id !== accountId || !accountCurrent() ||
      (accountGeneration !== undefined && account.generation !== undefined && account.generation !== accountGeneration)) {
    throw new StaleTranslateAccountError();
  }
  ensurePiAgentDir(account.dir);
  const cwd = deps.cwd();
  fs.mkdirSync(cwd, { recursive: true });
  const spec = piSpawnSpec(info, piTranslateArgs({
    provider: account.provider,
    model: route.model,
    system: opts?.systemPrompt ?? translateSystemPromptHot(),
    effort: isDelegateEffort(opts?.effort) && opts.effort !== 'persistent'
      ? opts.effort
      : route.effort && route.effort !== 'persistent' ? route.effort : null,
  }));
  let onEvent: ((ev: Obj) => void) | null = null;
  const env = piAccountEnv(account.dir);
  if (!accountCurrent()) throw new StaleTranslateAccountError();
  const proc = new PiRpcProcess(
    { command: spec.command, args: spec.args, verbatim: spec.verbatim, cwd, env },
    { ...(deps.spawn ? { spawn: deps.spawn } : {}), ...(deps.kill ? { kill: deps.kill } : {}), onEvent: (ev) => onEvent?.(ev) },
  );
  let disposed = false;
  let modelLabel: string | undefined;
  const ready = proc.request('get_state', {}, 30_000).then((st) => {
    if (!st.success) throw new Error(st.error || 'Pi 启动失败');
    const sm = isObj(st.data) && isObj(st.data.model) ? st.data.model : null;
    if (sm && typeof sm.id === 'string') {
      modelLabel = typeof sm.name === 'string' && sm.name ? sm.name : sm.id;
      runner.modelLabel = modelLabel;
    }
  });
  ready.catch(() => {});
  const exited = proc.exited.then(() => proc.exitMessage());
  let onExit: ((reason: string) => void) | null = null;
  void exited.then((r) => onExit?.(r));

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    proc.dispose();
  };

  let used = false;
  const run = async (r: TranslateRun): Promise<TranslateRunResult> => {
    if (used) throw new Error('翻译进程只能用一次');
    used = true;
    if (disposed) throw new Error('翻译进程已关闭');
    try {
      await waitTranslateReady(ready, r.signal, accountCurrent);
      const prompt = {
        message: opts?.rawMessage ? r.text : translateUserMessage(r.lang, r.text),
        images: r.images?.map(({ mimeType, data }) => ({ type: 'image', mimeType, data })),
      };
      checkTranslatePrompt(r.signal, accountCurrent);
      if (disposed || !proc.alive) throw new Error('翻译进程已关闭');
      return send(r, prompt);
    } catch (e) {
      dispose();
      throw e;
    }
  };
  const send = (r: TranslateRun, prompt: Obj): Promise<TranslateRunResult> => {
    return new Promise<TranslateRunResult>((resolve, reject) => {
      let text = '';
      let streamed = false;
      let model: string | undefined = modelLabel;
      let errMsg = '';
      let settled = false;
      const usage = r.onUsage ? new PiUsageAdapter({ sessionId: `translate-${randomUUID()}`, model: route.model }) : null;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        onEvent = null;
        onExit = null;
        r.signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = (): void => {
        proc.write({ type: 'abort', id: 'translate-abort' });
        done(() => reject(new Error('已取消')));
        dispose();
      };
      r.signal.addEventListener('abort', onAbort, { once: true });
      onExit = (reason) => done(() => reject(new Error(reason)));
      onEvent = (ev) => {
        if (ev.type === 'message_start') streamed = false;
        if (ev.type === 'message_update') {
          const e = isObj(ev.assistantMessageEvent) ? ev.assistantMessageEvent : null;
          if (e?.type === 'text_delta') {
            const d = str(e.delta);
            if (d) {
              streamed = true;
              text += d;
              r.onDelta(d);
            }
          }
          return;
        }
        if (ev.type === 'message_end') {
          const m = isObj(ev.message) ? ev.message : null;
          if (!m || m.role !== 'assistant') return;
          if (usage) {
            try {
              for (const pt of usage.push(ev)) r.onUsage?.(pt, { backend: 'pi', account: accountId });
            } catch { /* 用量只为记账 */ }
          }
          if (str(m.model)) model = str(m.model);
          if (str(m.stopReason) === 'error') errMsg = str(m.errorMessage) || 'Pi 翻译失败';
          if (!streamed && Array.isArray(m.content)) {
            const t = m.content.filter(isObj).map((c) => (c.type === 'text' ? str(c.text) : '')).join('');
            if (t) {
              text += t;
              r.onDelta(t);
            }
          }
          return;
        }
        if (ev.type === 'agent_settled' || ev.type === 'agent_end') {
          if (errMsg && !text) done(() => reject(new Error(`Pi：${errMsg}`)));
          else done(() => resolve({ text, ...(model ? { model } : {}) }));
          dispose();
        }
      };
      proc.request('prompt', prompt, 60_000).then(
        (res) => {
          if (!res.success) {
            done(() => reject(new Error(`Pi：${res.error || '拒绝了请求'}`)));
            dispose();
          }
        },
        (e) => {
          done(() => reject(e instanceof Error ? e : new Error(String(e))));
          dispose();
        },
      );
    });
  };
  const runner: TranslateRunner = { oneShot: true, accountFamily: 'pi', ...selected, ready, exited, run, dispose };
  return runner;
}
