import { familyForBackend, isDelegateBackendId, type DelegateBackendId } from '@cosyee/shared';
import { singleUseText } from '../engine/adapters/declarations.js';
import { createEngineRunnerFactory, type EngineRunnerFactoryOptions } from '../engine/host/oneshotRunner.js';
import { StaleTranslateAccountError, type TextRouteStep, type TranslateRunner, type TranslateRunnerFactory } from './engine.js';

export type EngineTextOptions = Required<Pick<EngineRunnerFactoryOptions, 'cwd' | 'executionGeneration' | 'accountKind'>> & {
  backgroundAvailable?: EngineRunnerFactoryOptions['backgroundAvailable'];
  /** undefined 表示还不确定，由引擎启动时判断 */
  cliInstalled(backend: DelegateBackendId): boolean | undefined;
  registry(): EngineRunnerFactoryOptions['registry'] | undefined;
  candidates(route: TextRouteStep): readonly string[];
};

/** 复用待命槽和原账号，不复用原生会话：同一个 EngineSession 会延续上次的对话。 */
function reusableSlot(first: TranslateRunner, backend: DelegateBackendId, next: () => TranslateRunner): TranslateRunner {
  let active: TranslateRunner | undefined = first;
  let disposed = false;
  let running = false;
  return {
    ...first, oneShot: false, accountFamily: familyForBackend(backend) ?? undefined,
    async run(request) {
      if (disposed || request.signal.aborted) throw new Error('已取消');
      if (running) throw new Error('翻译进程正忙');
      if (!first.accountCurrent?.()) throw new StaleTranslateAccountError();
      const child = active ??= next();
      running = true;
      try {
        if (child.accountGeneration !== first.accountGeneration) throw new StaleTranslateAccountError();
        return await child.run(request);
      } finally {
        child.dispose();
        active = undefined;
        running = false;
      }
    },
    dispose() {
      disposed = true;
      active?.dispose();
      active = undefined;
    },
  };
}

/** 装配早于引擎启动，不能提前读取注册中心。 */
export function createEngineTextFactory(deps: EngineTextOptions, pin?: string): TranslateRunnerFactory {
  return { create(route, options) {
    if (!isDelegateBackendId(route.backend)) throw new Error('不支持的文本引擎');
    const registry = deps.registry();
    if (!registry) throw new Error('文本引擎尚未就绪');
    let selected: string | undefined;
    const factory = createEngineRunnerFactory({
      ...deps, registry, actualModelOnly: true,
      candidates: () => {
        if (selected !== undefined) return [selected];
        const ids = deps.candidates(route);
        return pin === undefined ? ids : ids.filter(id => id === pin);
      },
    });
    const first = factory.create(route, options);
    if (singleUseText(route.backend)) return first;
    selected = first.accountId;
    return reusableSlot(first, route.backend, () => {
      if (deps.registry() !== registry) throw new Error('文本引擎已更换');
      return factory.create(route, options);
    });
  } };
}
