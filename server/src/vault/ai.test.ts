import { describe, expect, it, vi } from 'vitest';
import { NoTranslateAccountError } from '../translate/engine.js';
import { maskSecrets, VaultAi, type VaultAiDeps } from './ai.js';
import { VaultDb, type VaultItemView } from './db.js';
import { generateDataKey } from './crypto.js';

const pi = { backend: 'pi', group: 'pi', model: null, effort: null } as const;
const image = { mimeType: 'image/png', data: 'YWJj' };
const input = { text: '密码:super123 token=abcd456 私钥 myprivate', source: 'manual' } as const;
const item = (id: string) => ({
  id, title: id, tags: [], types: ['note'], note: 'a'.repeat(161), params: { hidden: true }, updatedHlc: id,
}) as unknown as VaultItemView;

function setup(options: Partial<VaultAiDeps> = {}) {
  const putItem = vi.fn<VaultAiDeps['service']['putItem']>(() => item('saved'));
  const service = {
    listItems: vi.fn<VaultAiDeps['service']['listItems']>(filter => filter?.q ? [item('a')] : [item('b'), item('a'), item('c')]),
    getItem: () => null, putItem,
  };
  const ai = new VaultAi({
    service, getConfig: () => ({ enabled: true, route: null }),
    runModel: async () => '{"title":"test"}', ...options,
  });
  return { ai, service, putItem };
}

describe('maskSecrets', () => {
  it.each(['密码:','口令：','pWd=', 'PASSWORD 是 ', 'Pass ', 'PIN\t', '密保： ', 'secret = ', 'TOKEN:', 'key ', '私钥是', 'API Key:'])('%s', prefix => {
    const { masked, map } = maskSecrets(prefix + 'abc!\n密码 “带 空格” pass=\'x y\' pin:"12 34"');
    expect(masked).toBe(prefix + '⟦秘密1⟧\n密码 “⟦秘密2⟧” pass=\'⟦秘密3⟧\' pin:"⟦秘密4⟧"');
    expect([...map.values()]).toEqual(['abc!', '带 空格', 'x y', '12 34']);
  });
  it('保留普通文本', () => {
    const text = '明天整理笔记 monkey business compass north';
    expect(maskSecrets(text)).toEqual({ masked: text, map: new Map() });
  });
});

it('文字整理只发送占位符，保存时还原内置和自定义秘密，成功后不可重复提交', async () => {
  const runModel = vi.fn(async () => '```json\n{"title":"网站","types":["otp","login"],"note":"⟦秘密1⟧ ⟦秘密2⟧ ⟦秘密3⟧","secrets":{"login.password":"⟦秘密1⟧"},"extras":[{"placeholder":"⟦秘密2⟧","name":"令牌"}],}\n```');
  const { ai, putItem } = setup({ runModel });
  const result = await ai.organize(input);
  expect(JSON.stringify([runModel.mock.calls, result])).not.toMatch(/super123|abcd456|myprivate/);
  expect(result.types).toEqual(['login']);
  expect(ai.commitDraft(result.draftId, { ...result, extraSecrets: [{ name: '新增', value: 'added' }] })).toEqual({ id: 'saved' });
  const [, patch, opts] = putItem.mock.calls[0]!;
  expect(patch.f?.note).toBe('（见 🔒 字段：密码） （见 🔒 字段：令牌） （见 🔒 字段：秘密 3）');
  expect(patch.u).toEqual({ source: 'manual' });
  expect(opts?.secrets?.['login.password']).toBe('super123');
  expect(Object.entries(patch.x!).map(([id, spec]) => [spec?.name, spec?.sensitive, opts!.secrets![id]])).toEqual([
    ['令牌', true, 'abcd456'], ['秘密 3', true, 'myprivate'], ['新增', true, 'added'],
  ]);
  expect(() => ai.commitDraft(result.draftId, result)).toThrow(/过期/);
});

it('真实存储只通过 revealParam 取回密码与自定义字段', async () => {
  const db = new VaultDb({ dbPath: ':memory:', key: generateDataKey(), deviceId: 'test' });
  try {
    const { ai } = setup({
      service: {
        listItems: filter => db.listItems(filter), getItem: id => db.getItem(id),
        putItem: (id, patch, opts) => db.putItem(id, patch, opts).item,
      },
      runModel: async () => JSON.stringify({
        title: '账号', note: '⟦秘密1⟧ ⟦秘密2⟧ ⟦秘密3⟧ 选中文字',
        secrets: { 'login.password': '⟦秘密1⟧' },
      }),
    });
    const draft = await ai.organize(input);
    const { id } = ai.commitDraft(draft.draftId, { ...draft, extraSecrets: [{ name: '补充', value: '选中文字' }] });
    const saved = db.getItem(id)!;
    expect(saved.ui.source).toBe('manual');
    expect(JSON.stringify(saved)).not.toMatch(/super123|abcd456|myprivate|选中文字/);
    expect(db.revealParam(id, 'login.password')).toBe('super123');
    expect(Object.keys(saved.custom).map(key => db.revealParam(id, key)).sort()).toEqual(['abcd456', 'myprivate', '选中文字']);
  } finally {
    db.close();
  }
});

it('草稿满十分钟不能保存', async () => {
  let now = 0;
  const { ai, putItem } = setup({ now: () => now });
  const draft = await ai.organize(input);
  now += 600_000;
  expect(() => ai.commitDraft(draft.draftId, draft)).toThrow(/过期/);
  expect(putItem).not.toHaveBeenCalled();
});

it('文字选 Claude 时拍照仍自动走 Pi，显式图片路线优先', async () => {
  const route = { backend: 'claude', group: 'claude', model: null, effort: null } as const;
  const auto = vi.fn(() => ({ route: pi }));
  const runModel = vi.fn(async () => '{"title":"photo"}');
  for (const imageRoute of [null, { ...pi, model: 'custom' }]) {
    const { ai } = setup({ getConfig: () => ({ enabled: true, route, imageRoute }), imageRoute: auto, runModel });
    await ai.organize({ image, source: 'photo' });
    expect(runModel).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), expect.any(AbortSignal), imageRoute ?? pi, [image]);
  }
  expect(auto).toHaveBeenCalledTimes(1);
});

it('禁用优先于图片选路，无账号时返回原因', async () => {
  const reason = '没有可用的 Pi 账号';
  const imageRoute = vi.fn(() => ({ route: null, reason }));
  const photo = { image, source: 'photo' } as const;
  const disabled = setup({ getConfig: () => ({ enabled: false, route: null }), imageRoute });
  await expect(disabled.ai.organize(photo)).rejects.toMatchObject({ code: 'organize_disabled' });
  expect(imageRoute).not.toHaveBeenCalled();
  await expect(setup({ imageRoute }).ai.organize(photo)).rejects.toMatchObject({ code: 'image_route_unsupported', message: reason });
});

it.each([new NoTranslateAccountError('未登录'), new Error('未安装 Pi')])('Pi 启动失败保留原因 %s', async error => {
  const { ai } = setup({ imageRoute: () => ({ route: pi }), runModel: undefined, factory: { create() { throw error; } } });
  await expect(ai.organize({ image, source: 'photo' })).rejects.toMatchObject({
    code: 'image_route_unsupported', message: error.message,
  });
});

it('自动选出的图片路线不能收图时拒绝，不调用模型', async () => {
  const runModel = vi.fn(async () => '{"title":"photo"}');
  const route = { backend: 'codex', group: 'codex', model: null, effort: null } as const;
  const { ai } = setup({ imageRoute: () => ({ route }), runModel });
  await expect(ai.organize({ image, source: 'photo' })).rejects.toMatchObject({ code: 'image_route_unsupported' });
  expect(runModel).not.toHaveBeenCalled();
});

it('图片仅走 Pi，预览去除重复出现的图片秘密', async () => {
  const photo = { image, source: 'photo' } as const;
  await expect(setup().ai.organize(photo)).rejects.toMatchObject({ code: 'image_route_unsupported' });
  const runModel = vi.fn(async () => JSON.stringify({
    title: 'picpass', note: 'picpass mytoken', tags: ['mytoken'], params: { 'login.username': 'picpass' },
    secrets: { 'login.password': 'picpass' }, extras: [{ name: 'token', value: 'mytoken' }],
  }));
  const { ai, putItem } = setup({ imageRoute: () => ({ route: pi }), runModel });
  const draft = await ai.organize(photo);
  expect(runModel).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.any(AbortSignal), pi, [image]);
  expect(JSON.stringify(draft)).not.toMatch(/picpass|mytoken/);
  ai.commitDraft(draft.draftId, draft);
  expect(Object.values(putItem.mock.calls[0]![2]!.secrets!)).toEqual(['picpass', 'mytoken']);
});

it.each(['disabled', 'error', 'invalid'])('搜索退回本地 %s', async mode => {
  const { ai } = setup({
    getConfig: () => ({ enabled: mode !== 'disabled', route: null }),
    runModel: async () => { if (mode === 'error') throw new Error(); return mode === 'disabled' ? '[]' : 'bad'; },
  });
  expect(await ai.search({ q: 'q' })).toEqual({ ids: ['a'], fallback: true });
});

it('候选只给摘要，命中优先再按时间降序，忽略未知 id', async () => {
  const runModel = vi.fn(async (_system: string, _prompt: string) => '["b","unknown","a","b",]');
  const { ai } = setup({ runModel });
  expect(await ai.search({ q: 'q' })).toEqual({ ids: ['b', 'a'], fallback: false });
  const { candidates } = JSON.parse(runModel.mock.calls[0]![1]);
  expect(candidates).toEqual(['a', 'c', 'b'].map(id => ({ id, title: id, tags: [], types: ['note'], note: 'a'.repeat(160) })));
});

it('额度耗尽后排除旧账号并释放两次运行器', async () => {
  const quota = { noteFailure: vi.fn(() => true), noteSuccess: vi.fn() };
  const dispose = vi.fn();
  const { ai } = setup({
    quota, runModel: undefined, getConfig: () => ({ enabled: true, route: pi }),
    factory: { create: (_, opts) => {
      const accountId = opts?.exclude?.includes('first') ? 'second' : 'first';
      return {
        accountId, oneShot: true, ready: Promise.resolve(), exited: Promise.resolve(''), dispose,
        run: async () => {
          if (accountId === 'first') throw new Error('quota');
          return { text: '["c"]' };
        },
      };
    } },
  });
  expect(await ai.search({ q: 'q' })).toEqual({ ids: ['c'], fallback: false });
  expect(quota.noteFailure).toHaveBeenCalledWith('pi', 'first', null, 'quota');
  expect(quota.noteSuccess).toHaveBeenCalledWith('pi', 'second', null);
  expect(dispose).toHaveBeenCalledTimes(2);
});
