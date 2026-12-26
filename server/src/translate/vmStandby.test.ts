import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountFamily, AuxiliaryTranslateConfig } from '@cosyee/shared';
import { TranslateEngine, type TextRouteStep, type TranslateRunner, type TranslateRunnerFactory } from './engine.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

interface FakeRunnerRecord {
  runner: TranslateRunner;
  step: TextRouteStep;
  disposed: boolean;
}

function makeFactory(opts: { oneShot: boolean; accountId: string; accountFamily: AccountFamily }) {
  const created: FakeRunnerRecord[] = [];
  const factory: TranslateRunnerFactory = {
    create(step) {
      const rec: FakeRunnerRecord = {
        step,
        disposed: false,
        runner: {
          oneShot: opts.oneShot,
          accountId: opts.accountId,
          accountFamily: opts.accountFamily,
          ready: Promise.resolve(),
          exited: new Promise<string>(() => {}),
          async run(r) {
            r.onDelta('译文');
            return { text: '译文', model: step.model ?? 'm' };
          },
          dispose() {
            rec.disposed = true;
          },
        },
      };
      created.push(rec);
      return rec.runner;
    },
  };
  return { factory, created };
}

function makeConfig(backend: 'claude' | 'agy', model: string | null, warm = true): AuxiliaryTranslateConfig {
  return {
    warm,
    target: 'zh',
    alt: 'en',
    route: { backend, group: backend, model, effort: null },
  };
}

describe('TranslateEngine 虚拟机账号不预热待命', () => {
  it.each([
    ['单次进程（claude）', 'claude', true] as const,
    ['可复用进程（agy）', 'agy', false] as const,
  ])('%s：位置为 vm 时启动、改设置、翻译完成三个入口都不建待命；用到时临时起用完即毁', async (_label, backend, oneShot) => {
    const { factory, created } = makeFactory({ oneShot, accountId: 'vm-acc', accountFamily: backend });
    const canStandby = vi.fn(() => false);
    const engine = new TranslateEngine({ factory, canStandby, log: () => {} });
    cleanups.push(() => engine.dispose());

    // 1. 启动时 applyConfig：不建待命
    const s1 = engine.applyConfig(makeConfig(backend, 'm1', true));
    expect(s1.status).toBe('off');
    expect(created).toHaveLength(0);

    // 2. 改设置后 applyConfig：仍不建待命
    const s2 = engine.applyConfig(makeConfig(backend, 'm2', true));
    expect(s2.status).toBe('off');
    expect(created).toHaveLength(0);

    // 3. 真正翻译时才按需创建，跑完立刻释放，不补待命
    const out = await engine.translate({
      lang: 'zh',
      text: 'hello',
      signal: new AbortController().signal,
      onDelta: () => {},
    });
    expect(out.text).toBe('译文');
    expect(created).toHaveLength(1);
    expect(created[0]!.disposed).toBe(true);
    expect(engine.state().status).toBe('off');
    expect(canStandby).toHaveBeenCalled();
  });

  it('账号位置从本机改到虚拟机时立即丢弃已有待命，且本机账号预热保持不变', async () => {
    const { factory, created } = makeFactory({ oneShot: true, accountId: 'acc-1', accountFamily: 'claude' });
    let place: 'host' | 'vm' = 'host';
    const engine = new TranslateEngine({
      factory,
      canStandby: () => place !== 'vm',
      log: () => {},
    });
    cleanups.push(() => engine.dispose());

    // 本机账号：启动即预热待命，翻译完立刻补下一个待命
    engine.applyConfig(makeConfig('claude', 'haiku', true));
    await Promise.resolve();
    expect(created).toHaveLength(1);
    expect(created[0]!.disposed).toBe(false);
    expect(engine.state().status).toBe('ready');

    await engine.translate({
      lang: 'zh',
      text: 'hi',
      signal: new AbortController().signal,
      onDelta: () => {},
    });
    await Promise.resolve();
    expect(created).toHaveLength(2);
    expect(created[0]!.disposed).toBe(true);
    expect(created[1]!.disposed).toBe(false);
    expect(engine.state().status).toBe('ready');

    // 位置从本机改到虚拟机：丢弃已有待命，不再补新待命
    place = 'vm';
    engine.dropStandby(r => r.accountId === 'acc-1' && r.accountFamily === 'claude');
    expect(created[1]!.disposed).toBe(true);
    expect(engine.state().status).toBe('off');
    expect(created).toHaveLength(2);

    // 之后用该虚拟机账号翻译：用完即毁，不再建待命
    await engine.translate({
      lang: 'zh',
      text: 'again',
      signal: new AbortController().signal,
      onDelta: () => {},
    });
    expect(created).toHaveLength(3);
    expect(created[2]!.disposed).toBe(true);
    expect(engine.state().status).toBe('off');
  });
});
