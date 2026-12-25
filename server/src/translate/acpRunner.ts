// ACP 系（agy / codebuddy / dsh / kirocli）翻译运行器：每个后端一个独立的 AcpPool（翻译专用 flavor，固定 cwd），
// 预热并保持常驻进程；每次翻译 session/new 一个全新会话，用完 session/close。
// 翻译 flavor 在委派 flavor 的基础上：去掉委派角色说明注入、能关的工具都关掉、拒绝一切权限请求、思考强度取最低。
import fs from 'node:fs';
import { scheduler } from '../scheduler/index.js';
import path from 'node:path';
import { familyForBackend, isDelegateEffort, type CachePoint, type DelegateEffort } from '@cosyee/shared';
import { agyAccountArgs, agyGeminiDir } from '../accounts/agy-env.js';
import { dshAccountArgs } from '../accounts/dsh-env.js';
import { type AcpFlavor, AcpPool, type AcpPoolBaseOptions } from '../delegate/acpPool.js';
import { type AcpAccountRef } from '../delegate/parse/acp.js';
import { agyAcpFlavor } from '../delegate/agyAcp.js';
import { codebuddyAcpFlavor } from '../delegate/codebuddyAcp.js';
import { dshAcpFlavor } from '../delegate/dshAcp.js';
import { writeDshTextOnlyPatch } from '../delegate/dshPatch.js';
import { KIROCLI_AGENT_ID, kirocliAcpFlavor } from '../delegate/kirocliAcp.js';
import type { Json } from '../transcript.js';
import { NoTranslateAccountError, StaleTranslateAccountError, pickTranslateAccount, waitTranslateReady, type TextRouteStep, type TranslateCreateOptions, type TranslateRun, type TranslateRunResult, type TranslateRunner } from './engine.js';
import { translateSystemPromptHot, translateUserMessage } from './prompt.js';

export type AcpTranslateBackend = 'agy' | 'codebuddy' | 'dsh' | 'kirocli';

export const AGY_TRANSLATOR_AGENT = 'cosyee-translator';
const AGY_MAIL_AGENT = 'cosyee-mail-triage';
const AGY_TITLE_AGENT = 'cosyee-title-gen';
type TextPurpose = 'translate' | 'mail' | 'title';

/** agy 翻译智能体文件：不声明任何工具 */
export function agyTranslatorAgentContent(): string {
  return ['---', `name: ${AGY_TRANSLATOR_AGENT}`, 'description: Translation engine.', 'tools: []', '---', '', 'Translate the given text. Do not use tools.', ''].join('\n');
}

function ensureAgyTextAgent(geminiDir: string, purpose: TextPurpose): string {
  const name = purpose === 'mail' ? AGY_MAIL_AGENT : purpose === 'title' ? AGY_TITLE_AGENT : AGY_TRANSLATOR_AGENT;
  const dir = path.join(geminiDir, 'config', 'agents');
  const file = path.join(dir, `${name}.md`);
  const content = purpose === 'mail'
    ? ['---', `name: ${name}`, 'description: Mail triage.', 'tools: []', '---', '', 'Follow the system instructions. Do not use tools.', ''].join('\n')
    : purpose === 'title'
      ? ['---', `name: ${name}`, 'description: Session title generator.', 'tools: []', '---', '', 'Follow the system instructions. Do not use tools.', ''].join('\n')
      : agyTranslatorAgentContent();
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error(`无法写入 agy 文本智能体：${file}`);
  if (st && fs.readFileSync(file, 'utf8') === content) return name;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return name;
}

/** 拒绝权限请求：选 reject 类选项，没有就 cancelled */
export function rejectPermissionResult(params: Json): Json {
  const opts: Json[] = Array.isArray(params?.options) ? params.options : [];
  const pick = opts.find((o) => typeof o?.kind === 'string' && o.kind.startsWith('reject'));
  return { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } };
}

/** 拼在新会话第一条 prompt 前的翻译指令（这些后端不支持独立系统提示） */
function withTranslateInstructions(systemPrompt: string | undefined, text: string): string {
  const sp = systemPrompt?.trim();
  return sp ? `<system-instructions>\n${sp}\n</system-instructions>\n\n${text}` : text;
}

/** 翻译用 flavor：在委派 flavor 上覆盖启动参数 / 提示注入 / 权限策略 */
export function translateFlavor(backend: AcpTranslateBackend, purpose: TextPurpose = 'translate'): AcpFlavor {
  const reject = { handlePermissionRequest: (params: Json) => rejectPermissionResult(params) };
  switch (backend) {
    case 'agy':
      return {
        ...agyAcpFlavor,
        ...reject,
        // 换成不带工具的翻译智能体；系统提示经 _meta 追加（agyAcpFlavor.newSessionParams）
        spawnArgs: (account: AcpAccountRef) => {
          const agent = ensureAgyTextAgent(agyGeminiDir(account.dir), purpose);
          return ['acp', '--agent', agent, ...agyAccountArgs(account.dir)];
        },
      };
    case 'codebuddy':
      return { ...codebuddyAcpFlavor, ...reject, spawnArgs: () => ['--acp', '--tools', ''] };
    case 'dsh':
      return {
        ...dshAcpFlavor,
        ...reject,
        spawnArgs: ({ dir }) => {
          if (!dir) throw new Error('未配置 DeepSeek 文本任务的账号目录');
          return dshAccountArgs(dir, [writeDshTextOnlyPatch(dir)]);
        },
        // 不注入委派角色说明，只带翻译指令
        preparePromptText: (text, { runOptions, isNewSession, isCrashRetry }) =>
          isNewSession && !isCrashRetry ? withTranslateInstructions(runOptions.systemPrompt, text) : text,
      };
    case 'kirocli':
      return {
        ...kirocliAcpFlavor,
        ...reject,
        // 自定义智能体：prompt 换成翻译提示，不带任何工具
        newSessionParams: ({ systemPrompt }) => ({
          _meta: {
            kiro: {
              modeId: KIROCLI_AGENT_ID,
              customAgents: [{ id: KIROCLI_AGENT_ID, description: purpose === 'mail' ? 'Mail triage' : purpose === 'title' ? 'Session title generator' : 'Translation engine', prompt: systemPrompt ?? '', tools: [], model: 'auto' }],
            },
          },
        }),
      };
  }
}

/** 各后端的最低思考强度（configureSession 会就近落到模型支持的档位） */
const LOWEST_EFFORT: Record<AcpTranslateBackend, DelegateEffort | null> = {
  agy: 'low',
  codebuddy: 'none',
  dsh: 'none',
  kirocli: null,
};

export interface AcpTranslateDeps {
  bin(backend: AcpTranslateBackend): string | null;
  candidates(route: TextRouteStep): string[];
  accountFor(backend: AcpTranslateBackend, id: string): AcpAccountRef | null;
  captureAccount?(backend: AcpTranslateBackend, id: string): () => boolean;
  executionGeneration?(backend: AcpTranslateBackend, id: string): number | undefined;
  cwd(): string;
  purpose?: TextPurpose;
  /** 测试注入 */
  poolOptions?: AcpPoolBaseOptions;
}

/** 管理各 ACP 后端的翻译专用进程池（懒创建）；heldAccount 由当前翻译路线决定 */
let runnerSequence = 0;

export class AcpTranslatePools {
  private readonly pools = new Map<AcpTranslateBackend, AcpPool>();
  private held: { backend: AcpTranslateBackend; accountId: string; liveKey: string } | null = null;
  /** 按后端、账号和执行代次计数，最后一个引用释放时回收空闲进程。 */
  private readonly live = new Map<string, number>();

  constructor(private readonly deps: AcpTranslateDeps) {}

  private generationFor(backend: AcpTranslateBackend) {
    return this.deps.executionGeneration?.bind(this.deps, backend) ?? this.deps.poolOptions?.executionGeneration;
  }

  pool(backend: AcpTranslateBackend): AcpPool {
    let p = this.pools.get(backend);
    if (!p) {
      const captureAccount = this.deps.captureAccount?.bind(this.deps);
      p = new AcpPool({
        ...this.deps.poolOptions,
        executionGeneration: this.generationFor(backend),
        ...(captureAccount ? { captureAccount: (id: string) => captureAccount(backend, id) } : {}),
        flavor: translateFlavor(backend, this.deps.purpose),
        heldAccountIds: () => (this.held?.backend === backend ? [this.held.accountId] : []),
      });
      this.pools.set(backend, p);
    }
    return p;
  }

  retire(backend: AcpTranslateBackend): void {
    this.pools.get(backend)?.retireAll();
  }

  create(route: TextRouteStep, opts?: TranslateCreateOptions): TranslateRunner {
    const backend = route.backend as AcpTranslateBackend;
    const bin = this.deps.bin(backend);
    if (!bin) throw new Error(`没有安装 ${translateFlavor(backend).label} CLI`);
    const selected = pickTranslateAccount(this.deps.candidates(route), opts?.exclude, { executionGeneration: this.generationFor(backend) });
    const target = selected && this.deps.accountFor(backend, selected.accountId);
    if (!selected || !target || target.id !== selected.accountId) throw new NoTranslateAccountError(`没有可用的 ${translateFlavor(backend).label} 账号（未登录或已停用）`);
    const { accountGeneration } = selected;
    if (!selected.accountCurrent() || (accountGeneration !== undefined && target.generation !== undefined &&
        target.generation !== accountGeneration)) throw new StaleTranslateAccountError();
    const account = accountGeneration === undefined ? target : { ...target, generation: accountGeneration };
    const cwd = this.deps.cwd();
    fs.mkdirSync(cwd, { recursive: true });
    const pool = this.pool(backend);
    const liveKey = `${backend}:${accountGeneration ?? ''}:${account.id}`;
    this.held = { backend, accountId: account.id, liveKey };
    this.live.set(liveKey, (this.live.get(liveKey) ?? 0) + 1);
    const release = pool.hold(bin, cwd);
    let disposed = false;
    const accountCurrent = () => !disposed && selected.accountCurrent();
    // 预热：起进程、建一个临时会话读模型列表（之后 configureSession 设模型 / 强度直接用缓存）
    const ready = pool.models({ binPath: bin, cwd, account }).then(() => undefined);
    ready.catch(() => {});
    // 常驻进程意外退出时由池在下次请求时重建；这里定期补一次预热，保证常驻
    const keep = scheduler.upsertKeyed({
      id: 'session.translate.acp.prewarm',
      owner: `account:${account.id}`,
      title: 'ACP 文本运行器定期预热',
      group: 'session',
      lane: 'process',
      cost: 'medium',
      schedule: { kind: 'interval', everyMs: 60_000 },
      run: () => { if (accountCurrent()) pool.prewarm(bin, cwd, account); },
    }, `${account.id}:${++runnerSequence}`);
    const routeFallback = route.effort && route.effort !== 'persistent' ? route.effort : null;
    const effort = backend === 'kirocli' ? null
      : (isDelegateEffort(opts?.effort) && opts.effort !== 'persistent' ? opts.effort : routeFallback ?? LOWEST_EFFORT[backend]);

    const run = async (r: TranslateRun): Promise<TranslateRunResult> => {
      // 等预热探测结束再跑：探测会话还开着时同进程再开会话（CodeBuddy 一进程只支持一个 prompt）会吞掉结果、永不返回。
      // 换号后新建的待命会被立刻拿来重试，正好撞上这个窗口。探测失败不拦，照常跑
      await waitTranslateReady(ready.catch(() => {}), r.signal, accountCurrent);
      let sid: string | undefined;
      let text = '';
      let model: string | undefined;
      try {
        const res = await pool.run({
          binPath: bin,
          account,
          cwd,
          images: r.images,
          prompt: opts?.rawMessage ? r.text : translateUserMessage(r.lang, r.text),
          systemPrompt: opts?.systemPrompt ?? translateSystemPromptHot(),
          defaults: { model: route.model, effort },
          signal: r.signal,
          onSession: (s) => (sid = s),
          onModel: (m) => (model = m.model),
          ...(r.onUsage ? { onUsage: (pt: CachePoint) => r.onUsage?.(pt, { backend, account: account.id }) } : {}),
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
      } catch (e) {
        if (!r.signal.aborted && !selected.accountCurrent()) throw new StaleTranslateAccountError();
        throw e;
      } finally {
        // 每次翻译都是全新会话：用完关闭，不留上下文
        if (sid && selected.accountCurrent()) pool.forgetSession(account.id, sid);
      }
    };
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      scheduler.unregister(keep);
      release();
      const n = (this.live.get(liveKey) ?? 1) - 1;
      if (n > 0) {
        this.live.set(liveKey, n);
        return;
      }
      this.live.delete(liveKey);
      if (this.held?.liveKey === liveKey) this.held = null;
      if (selected.accountCurrent()) pool.stopAccount(account.id);
      else if (accountGeneration !== undefined) pool.retireStaleGeneration(account.id, accountGeneration);
    };
    // 池自己处理进程崩溃（下次 run 重建），不向引擎报告退出
    return { oneShot: false, accountId: account.id, accountFamily: familyForBackend(backend) ?? undefined,
      accountGeneration, accountCurrent, ready, exited: new Promise<string>(() => {}), run, dispose };
  }

  dispose(): void {
    for (const p of this.pools.values()) p.dispose(true);
    this.pools.clear();
  }
}
