// 选中翻译服务：翻译设置（持久化 + 引擎预热）、流式翻译接口（NDJSON）、按会话保存的译文。
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isTranslateLang,
  type CachePoint,
  resolveTargetLang,
  type LedgerAccountKind,
  type LedgerBackend,
  type ReplySource,
  type TranslateConfig,
  type TranslateEvent,
  type TranslateLang,
  type TranslateRoute,
  type TranslateState,
  type TranslationMap,
} from '@cosyee/shared';
import { recordTranslateUsage } from '../ledger/collect/translate.js';
import { isSafeId } from '../paths.js';
import { sanitizeTranslateConfig } from '../workspaces.js';
import type { TranslateCreateOptions, TranslateEngine, TranslateRunner, TranslateRunnerFactory, TranslateUsageMeta } from './engine.js';
import { TRANSLATE_SOURCE_MAX, type TranslationStore } from './store.js';

export const NO_ROUTE_MESSAGE = '还没选择翻译子代理，请在右侧「全局设置 → 翻译」里选择';

export interface TranslateConfigStore {
  getTranslateConfig(): TranslateConfig;
  setTranslateConfig(c: TranslateConfig): TranslateConfig;
}

export interface TranslateServiceOptions {
  engine: Pick<TranslateEngine, 'state' | 'applyConfig' | 'translate' | 'dispose'>;
  store: Pick<TranslationStore, 'read' | 'upsert' | 'remove' | 'delete' | 'appendUsage'>;
  config: TranslateConfigStore;
  /** 请求带了 cwd 时校验会话存在；不传 = 不校验 */
  sessionExists?: (sessionId: string, cwd: string) => Promise<boolean>;
  /** 解析 pi / codex 等账号的计费类型（运行器没给 accountKind 时用）；不传或未覆盖的后端按固定规则 */
  accountKind?: (backend: LedgerBackend, accountId: string) => LedgerAccountKind | null | undefined;
  now?: () => number;
  log?: (msg: string) => void;
}

/** 校验失败时抛出（HTTP 层转 400） */
export class TranslateInputError extends Error {}

function parseSource(v: unknown): ReplySource {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new TranslateInputError('缺少 source');
  const o = v as Record<string, unknown>;
  if (typeof o.msgId !== 'string' || !o.msgId.trim() || o.msgId.length > 200) throw new TranslateInputError('source.msgId 不合法');
  if (typeof o.exact !== 'string') throw new TranslateInputError('source.exact 不合法');
  return {
    msgId: o.msgId,
    ...(typeof o.toolUseId === 'string' && o.toolUseId && o.toolUseId.length <= 200 ? { toolUseId: o.toolUseId } : {}),
    exact: o.exact,
    ...(typeof o.prefix === 'string' && o.prefix ? { prefix: o.prefix } : {}),
    ...(typeof o.suffix === 'string' && o.suffix ? { suffix: o.suffix } : {}),
  };
}

/** 翻译用量的账号计费类型：agy / codebuddy 订阅，dsh 按量，kirocli 走 Kiro 月额度，其余由 resolver 决定 */
export function fallbackKind(backend: LedgerBackend): LedgerAccountKind {
  if (backend === 'dsh' || backend === 'pi') return 'api';
  if (backend === 'kirocli') return 'kiro';
  return 'subscription';
}

export class TranslateService {
  private readonly log: (m: string) => void;

  constructor(private readonly o: TranslateServiceOptions) {
    this.log = o.log ?? ((m) => console.log(m));
  }

  /** 启动时按持久化的设置预热 */
  start(): TranslateState {
    return this.o.engine.applyConfig(this.o.config.getTranslateConfig());
  }

  state(): TranslateState {
    return this.o.engine.state();
  }

  /** 保存设置（不合法抛 TranslateInputError），并按新设置重建待命进程 */
  setConfig(raw: unknown): TranslateState {
    const c = sanitizeTranslateConfig(raw);
    if (!c) throw new TranslateInputError('翻译设置不合法');
    const saved = this.o.config.setTranslateConfig(c);
    return this.o.engine.applyConfig(saved);
  }

  translationsOf(sessionId: string): TranslationMap {
    return this.o.store.read(sessionId);
  }

  removeEntry(sessionId: string, entryId: string): boolean {
    return this.o.store.remove(sessionId, entryId);
  }

  forgetSession(sessionId: string): void {
    this.o.store.delete(sessionId);
  }

  dispose(): void {
    this.o.engine.dispose();
  }

  /**
   * POST /api/translate：body 已解析。响应 NDJSON（每行一个 TranslateEvent）。
   * 客户端断开（响应在完成前关闭）= 取消：中止生成、不保存。
   */
  async handle(body: unknown, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    if (!isSafeId(b.sessionId)) throw new TranslateInputError('会话 id 不合法');
    const sessionId = b.sessionId;
    const source = parseSource(b.source);
    const want = b.lang;
    if (want !== undefined && want !== 'auto' && !isTranslateLang(want)) throw new TranslateInputError('lang 不合法');
    if (typeof b.cwd === 'string' && b.cwd && this.o.sessionExists && !(await this.o.sessionExists(sessionId, b.cwd))) {
      throw new TranslateInputError('会话不存在');
    }

    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();
    const write = (ev: TranslateEvent): void => {
      if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(ev)}\n`);
    };
    const fail = (message: string): void => {
      write({ type: 'error', message });
      res.end();
    };

    const text = source.exact;
    if (!text.trim()) return fail('选中的文本为空');
    if (text.length > TRANSLATE_SOURCE_MAX) return fail(`选中的文本太长（${text.length} 字），一次最多翻译 ${TRANSLATE_SOURCE_MAX} 字`);
    if (!this.o.engine.state().config.route) return fail(NO_ROUTE_MESSAGE);

    const cfg = this.o.engine.state().config;
    const lang: TranslateLang = isTranslateLang(want) ? want : resolveTargetLang(text, cfg.target, cfg.alt);
    const ac = new AbortController();
    let finished = false;
    const onClose = (): void => {
      if (!finished) ac.abort();
    };
    res.on('close', onClose);
    req.on('aborted', onClose);
    const model = this.o.engine.state().modelLabel;
    write({ type: 'start', lang, ...(model ? { model } : {}) });
    try {
      // 用量逐点即时记（账本 + 会话 sidecar）：取消 / 出错前已产生的也算
      const onUsage = (point: CachePoint, meta: TranslateUsageMeta): void => {
        try {
          const account = meta.account || 'default';
          let kind = meta.accountKind;
          if (!kind) {
            try {
              kind = this.o.accountKind?.(meta.backend, account) ?? undefined;
            } catch { /* 用兜底 */ }
          }
          recordTranslateUsage(point, {
            backend: meta.backend,
            account,
            accountKind: kind ?? fallbackKind(meta.backend),
            session: sessionId,
            at: point.at ?? (this.o.now ?? Date.now)(),
          });
          this.o.store.appendUsage(sessionId, point.at === undefined ? { ...point, at: (this.o.now ?? Date.now)() } : point);
        } catch { /* 用量只为记账，不影响翻译 */ }
      };
      const out = await this.o.engine.translate({
        lang,
        text,
        signal: ac.signal,
        onDelta: (d) => write({ type: 'delta', text: d }),
        onUsage,
        // 额度用尽换号（引擎已记日志）：告诉前端，只做提示不保存
        onSwitch: (message) => write({ type: 'switch', message }),
      });
      if (ac.signal.aborted) return;
      const result = out.text.replace(/\s+$/, '');
      if (!result.trim()) return fail('翻译结果为空');
      const entry = this.o.store.upsert(sessionId, source, { lang, text: result, ...(out.model ?? model ? { model: out.model ?? model } : {}) });
      this.log(`[translate] ${text.length} 字 → ${result.length} 字：首个 delta ${out.firstDeltaMs ?? '-'}ms，总计 ${out.totalMs}ms`);
      finished = true;
      write({ type: 'done', entry });
      res.end();
    } catch (e) {
      if (ac.signal.aborted) {
        this.log('[translate] 客户端已取消');
        return;
      }
      finished = true;
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      finished = true;
      res.off('close', onClose);
      req.off('aborted', onClose);
    }
  }
}

/** 按路线的 backend 分派到对应运行器 */
export function routeFactory(byBackend: Partial<Record<TranslateRoute['backend'], (route: TranslateRoute, opts?: TranslateCreateOptions) => TranslateRunner>>): TranslateRunnerFactory {
  return {
    create(route, opts) {
      const make = byBackend[route.backend];
      if (!make) throw new Error(`暂不支持该账号类型（${route.group}）`);
      return make(route, opts);
    },
  };
}
