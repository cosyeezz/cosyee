import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CapabilityDecl, EngineContent, EngineDescriptor, EngineModel, SubagentRoute,
} from '@cosyee/shared';
import type { GuestInstall } from '../contract.js';
import type { Engine, EngineAdapter } from '../contract.js';
import type { AdapterOptions } from '../adapters/acp/adapter.js';
import { createClaudeAdapter } from '../adapters/claude/index.js';
import { createCodexAdapter } from '../adapters/codex/index.js';
import { createAgyAdapter } from '../adapters/agy/index.js';
import { createPiAdapter } from '../adapters/pi/index.js';
import { createCodeBuddyAdapter } from '../adapters/codebuddy/index.js';
import { createDshAdapter } from '../adapters/dsh/index.js';
import { createKiroCliAdapter } from '../adapters/kirocli/index.js';
import { createKit } from './oneshotTestKit.js';
import { assertImagesSupported, createEngineRunnerFactory, fitEffort } from './oneshotRunner.js';
import { runAuxiliaryText } from './auxiliary.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempCwd() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneshot-images-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function route(backend: string, group?: string): SubagentRoute {
  return { backend, ...(group !== undefined ? { group } : {}), model: 'small', effort: null } as unknown as SubagentRoute;
}

function realAdapters(): Array<{ adapter: EngineAdapter; images: boolean }> {
  const install: GuestInstall = { kind: 'npm', package: 'fixture', bin: 'fixture', version: '1' };
  const base: AdapterOptions = { machine: 'local', accounts: async () => [], install: async () => install };
  const hosts = {
    machine: 'local',
    accounts: { list: () => ({ list: [] }), accountFor: () => null },
  };
  const claude = createClaudeAdapter({
    machine: 'local',
    baseHome: path.join(os.tmpdir(), 'cosyee-images-fixture'),
    accounts: {
      listAsync: async () => ({ list: [] }),
      activeId: () => 'default',
      subagentClaudeId: () => 'default',
      dirFor: () => null,
      sessionAccountState: (id) => ({ id, missing: false }),
    },
    version: async () => '1.0.0',
  });
  const codex = createCodexAdapter({ ...hosts, cli: { command: 'fixture-codex' } });
  const agy = createAgyAdapter({ ...hosts, cli: { command: 'fixture-agy' } });
  const pi = createPiAdapter(base);
  const codebuddy = createCodeBuddyAdapter(base);
  const dsh = createDshAdapter(base);
  const kirocli = createKiroCliAdapter({
    ...base, instances: { forAccount: async () => { throw new Error('unused'); } },
  });
  return [
    { adapter: claude, images: true },
    { adapter: codex, images: true },
    { adapter: agy, images: true },
    { adapter: pi, images: true },
    { adapter: codebuddy, images: false },
    { adapter: dsh, images: false },
    { adapter: kirocli, images: false },
  ];
}

const MODELS: EngineModel[] = [
  { id: 'm-on', label: '开启', efforts: [], images: true, isDefault: true },
  { id: 'm-off', label: '关闭', efforts: [], images: false },
];

function fakeEngine(
  adapter: Pick<EngineAdapter, 'type' | 'label' | 'icon'> & { capabilities: readonly CapabilityDecl[] },
  models: EngineModel[] = MODELS,
  options: { modelsThrows?: boolean } = {},
): Engine {
  const capabilities = adapter.capabilities.map((c) => ({ ...c }));
  const descriptor: EngineDescriptor = {
    type: adapter.type,
    label: adapter.label,
    icon: adapter.icon,
    machine: 'local',
    contractVersion: 1,
    available: true,
    capabilities,
  };
  return {
    type: adapter.type,
    machine: 'local',
    async describe() { return structuredClone(descriptor); },
    async models() {
      if (options.modelsThrows) throw new Error('模型列表读取失败');
      return structuredClone(models);
    },
  } as unknown as Engine;
}

describe('host/oneshot 图片能力（真实适配器声明 + assertImagesSupported）', () => {
  for (const { adapter, images } of realAdapters()) {
    it(`${adapter.type}: 能力声明 images=${images}，拒绝/放行判断与声明一致`, async () => {
      expect(adapter.capabilities.some((c) => c.id === 'images'), adapter.type).toBe(images);
      const engine = fakeEngine(adapter);
      if (!images) {
        await expect(assertImagesSupported(engine, { model: 'm-on' }, 'a', 'm-on'))
          .rejects.toThrow(`引擎「${adapter.label}」（${adapter.type}）不支持图片输入`);
        return;
      }
      await expect(assertImagesSupported(engine, { model: 'm-on' }, 'a', 'm-on')).resolves.toBeUndefined();
      await expect(assertImagesSupported(engine, { model: 'm-off' }, 'a', 'm-off'))
        .rejects.toThrow('模型「关闭」不支持图片输入');
      const defaultOff = fakeEngine(adapter, [
        { id: 'd', label: '默认关闭', efforts: [], images: false, isDefault: true },
      ]);
      await expect(assertImagesSupported(defaultOff, {}, 'a')).rejects.toThrow('模型「默认关闭」不支持图片输入');
    });
  }

  it('能力被禁用时给出原因；模型查询失败交给 openSession 报账号/模型错误', async () => {
    const base = realAdapters().find((x) => x.adapter.type === 'claude')!.adapter;
    const disabled = fakeEngine({
      ...base,
      capabilities: base.capabilities.map((c) => c.id === 'images' ? { ...c, disabledReason: '需要更新 CLI' } : c),
    });
    await expect(assertImagesSupported(disabled, { model: 'm-on' }, 'a', 'm-on'))
      .rejects.toThrow('暂不支持图片输入：需要更新 CLI');
    const throwing = fakeEngine(base, MODELS, { modelsThrows: true });
    await expect(assertImagesSupported(throwing, { model: 'm-on' }, 'a', 'm-on')).resolves.toBeUndefined();
  });
});

describe('host/oneshot 图片内容到 driver 的形状与拒绝路径', () => {
  it('同一账号第二次带图复用能力，辅助请求共享缓存，切模型仍逐次判断', async () => {
    const kit = createKit([{
      type: 'img', capabilities: ['images'], models: MODELS,
      accounts: [{ id: 'a', group: 'a' }, { id: 'b', group: 'b' }],
    }, { type: 'other', capabilities: ['images'], models: MODELS, accounts: [{ id: 'a', group: 'a' }] }]);
    cleanups.push(() => kit.dispose());
    const watch = vi.spyOn(kit.registry, 'watch');
    const deps = { registry: kit.registry, cwd: tempCwd() };
    const factory = createEngineRunnerFactory(deps);
    const images = [{ mimeType: 'image/png', data: 'AQID' }];
    const run = () => factory.create({ backend: 'img', group: 'a', model: 'm-on' }).run({
      lang: 'zh', text: '看图', images, signal: new AbortController().signal, onDelta: () => {},
    });
    const aux = (backend: string, group: string, model = 'm-on') => runAuxiliaryText(deps, {
      route: { ...route(backend, group), model }, images, systemPrompt: 'sys', userMessage: 'u',
    });
    await run();
    await run();
    expect(kit.counts).toMatchObject({ describe: 1, models: 1, prompt: 2 });
    await expect(aux('img', 'a', 'm-off')).rejects.toThrow('模型「关闭」不支持图片输入');
    expect(kit.counts).toMatchObject({ describe: 1, models: 1, prompt: 2 });
    await aux('img', 'b');
    await aux('other', 'a');
    expect(kit.counts).toMatchObject({ describe: 3, models: 3 });
    expect(watch).toHaveBeenCalledTimes(1);
    const change = watch.mock.calls[0]![0];
    change({ kind: 'accounts', machine: 'local', type: 'img' });
    await aux('other', 'a');
    expect(kit.counts.models).toBe(3);
    await run();
    expect(kit.counts).toMatchObject({ describe: 4, models: 4 });
    change({ kind: 'engines', machine: 'local' });
    await aux('other', 'a');
    await run();
    expect(kit.counts).toMatchObject({ describe: 6, models: 6 });
  });

  it('同代次的强度和图片共用目录，账号更新后不沿用旧代次的结果', async () => {
    const kit = createKit([]);
    cleanups.push(() => kit.dispose());
    const engine = fakeEngine(realAdapters()[0]!.adapter);
    const models = vi.spyOn(engine, 'models').mockResolvedValueOnce([
      { id: 'm-on', label: '旧模型', efforts: ['low'], images: false },
    ]);
    const effort = (generation: number) => fitEffort(kit.registry, engine, 'a', 'm-on', 'low', undefined, generation);
    const images = (generation: number) => assertImagesSupported(engine, { model: 'm-on' }, 'a', undefined, kit.registry, generation);
    expect(await effort(0)).toBe('low');
    await expect(images(0)).rejects.toThrow('旧模型');
    expect(models).toHaveBeenCalledTimes(1);
    await expect(images(1)).resolves.toBeUndefined();
    expect(await effort(1)).toBeUndefined();
    expect(models).toHaveBeenCalledTimes(2);
  });

  it('并发带图只探测一次，查询失败后重试，过期后重新校验', async () => {
    const kit = createKit([]);
    cleanups.push(() => kit.dispose());
    const engine = fakeEngine(realAdapters()[0]!.adapter);
    const models = vi.spyOn(engine, 'models').mockRejectedValueOnce(new Error('临时失败'));
    const check = () => assertImagesSupported(engine, { model: 'm-off' }, 'a', undefined, kit.registry);
    await Promise.all([check(), check()]);
    expect(models).toHaveBeenCalledTimes(1);
    await expect(check()).rejects.toThrow('模型「关闭」不支持图片输入');
    await expect(check()).rejects.toThrow('模型「关闭」不支持图片输入');
    expect(models).toHaveBeenCalledTimes(2);
    const later = Date.now() + 60_001;
    const now = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      await expect(check()).rejects.toThrow('模型「关闭」不支持图片输入');
      expect(models).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  });

  it('runAuxiliaryText 与 runner 都把图片映射为 {type:image,data,mediaType} 并保留文本在前', async () => {
    const kit = createKit([{
      type: 'img',
      accounts: [{ id: 'a', group: 'g' }],
      capabilities: ['images'],
    }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    kit.plan('img', 'a', (ctx) => { ctx.assistant('看图结果'); ctx.ok('看图结果'); });
    kit.plan('img', 'a', (ctx) => { ctx.assistant('原图结果'); ctx.ok('原图结果'); });

    const aux = await runAuxiliaryText({ registry: kit.registry, cwd }, {
      route: route('img', 'g'),
      systemPrompt: 'sys',
      userMessage: '看这张图',
      images: [{ mimeType: 'image/png', data: 'AQID' }],
    });
    expect(aux.text).toBe('看图结果');
    expect(kit.prompts[0]!.content).toEqual([
      { type: 'text', text: '看这张图' },
      { type: 'image', data: 'AQID', mediaType: 'image/png' },
    ] satisfies EngineContent[]);

    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const runner = factory.create(route('img', 'g'), { rawMessage: true });
    await runner.ready;
    const out = await runner.run({
      lang: 'zh', text: '原始文本', signal: new AbortController().signal, onDelta: () => {},
      images: [{ mimeType: 'image/jpeg', data: '/9j/' }],
    });
    expect(out.text).toBe('原图结果');
    expect(kit.prompts[1]!.content).toEqual([
      { type: 'text', text: '原始文本' },
      { type: 'image', data: '/9j/', mediaType: 'image/jpeg' },
    ] satisfies EngineContent[]);
  });

  it('模型 images:false：runAuxiliaryText 与 runner 都在发送前拒绝', async () => {
    const kit = createKit([{
      type: 'noimg',
      accounts: [{ id: 'a', group: 'g' }],
      capabilities: ['images'],
      models: [{ id: 'small', label: '小图禁用', efforts: [], images: false, isDefault: true }],
    }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    await expect(runAuxiliaryText({ registry: kit.registry, cwd }, {
      route: route('noimg', 'g'), systemPrompt: 'sys', userMessage: 'u',
      images: [{ mimeType: 'image/png', data: 'AQID' }],
    })).rejects.toThrow('模型「小图禁用」不支持图片输入');
    expect(kit.counts).toMatchObject({ open: 0, warm: 0, start: 0, prompt: 0 });

    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const runner = factory.create(route('noimg', 'g'));
    await runner.ready;
    await expect(runner.run({
      lang: 'zh', text: 'x', signal: new AbortController().signal, onDelta: () => {},
      images: [{ mimeType: 'image/png', data: 'AQID' }],
    })).rejects.toThrow('模型「小图禁用」不支持图片输入');
    expect(kit.counts.prompt).toBe(0);
    expect(kit.prompts).toHaveLength(0);
  });

  it('引擎未声明 images：直接以引擎不支持拒绝，不建会话', async () => {
    const kit = createKit([{ type: 'plain', accounts: [{ id: 'a', group: 'g' }] }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    await expect(runAuxiliaryText({ registry: kit.registry, cwd }, {
      route: route('plain', 'g'), systemPrompt: 'sys', userMessage: 'u',
      images: [{ mimeType: 'image/png', data: 'AQID' }],
    })).rejects.toThrow('引擎「plain」（plain）不支持图片输入');
    expect(kit.counts).toMatchObject({ open: 0, warm: 0, start: 0, prompt: 0 });
  });
});
