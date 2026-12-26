import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PI_CUSTOM_PROVIDER } from '@cosyee/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ensurePiCustomCapabilities, fetchPiModelsCatalog, fetchPiModelsList, managePiCustomModels, normalizePiFetchResult, PI_CAPABILITIES_FILE,
  PiModelManagementError, readPiCapabilities, readPiCustomModelEntries,
  writeCustomModels, writePiCredential,
} from './pi-status.js';

let dir: string;
const ids = Array.from({ length: 81 }, (_, i) => `m${i}`);
const read = () => managePiCustomModels(dir, { action: 'read' });
const saveAuto = () => managePiCustomModels(dir, { action: 'save', range: 'auto', models: ['ignored'] });
const saveSpecified = (models: string[]) => managePiCustomModels(dir, { action: 'save', range: 'specified', models });
const files = () => fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
const list = (models: string[]) => Response.json({ data: models.map(id => ({ id })) });
const catalog = () => Response.json({ models: ids.map(slug => ({ slug, supported_reasoning_levels: ['high'] })) });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pi-models-'));
  writePiCredential(dir, PI_CUSTOM_PROVIDER, { type: 'api_key', key: 'mock-secret' });
  writeCustomModels(dir, 'https://gateway.invalid/v1', [{ id: 'm80', name: 'Keep', contextWindow: 88888 }]);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unexpected request'); }));
});

it('短占位密钥只过滤与它完全相同的模型，不误删正常模型', async () => {
  vi.stubGlobal('fetch', async () => list(['g', 'gpt-4o', 'gpt-5']));
  expect(await fetchPiModelsList('https://gateway.invalid/v1', 'g')).toEqual(['gpt-4o', 'gpt-5']);
});

it('成功响应回显认证值或地址时，预览、自动保存、读取和能力目录只保留有效模型', async () => {
  const bad = ['prefix-mock-secret', 'https://test.invalid/path'];
  const base = 'https://gateway.invalid/v1';
  let models = [...bad, 'safe'];
  vi.stubGlobal('fetch', async (url: string) => url.includes('?')
    ? Response.json({ models: models.map(slug => ({ slug, supported_reasoning_levels: ['high'] })) }) : list(models));
  expect(await fetchPiModelsList(base, 'mock-secret')).toEqual(['safe']);
  expect((await fetchPiModelsCatalog(base, 'mock-secret')).map(m => m.id)).toEqual(['safe']);
  expect((await managePiCustomModels(dir, { action: 'preview' })).models).toEqual(['safe']);
  expect((await saveAuto()).models).toEqual(['safe']);
  expect((await read()).models).toEqual(['safe']);
  for (const id of bad) expect(files().some(([, text]) => text.includes(id))).toBe(false);
  models = bad;
  const before = files();
  await expect(saveAuto()).rejects.toThrow('未返回有效模型');
  await expect(managePiCustomModels(dir, { action: 'preview' })).rejects.toThrow('未返回有效模型');
  expect(files()).toEqual(before);
  writeCustomModels(dir, base, [...bad, 'safe'].map(id => ({ id })));
  expect((await read()).models).toEqual(['safe']);
  writeCustomModels(dir, base, bad.map(id => ({ id })));
  await expect(read()).rejects.toThrow('未返回有效模型');
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith('cosyee-pi-models-')) throw new Error('非测试目录');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

it('旧账号仅刷新能力；预览不写盘，自动保存重拉；超过 50 个模型两种范围均完整保留', async () => {
  const old = { range: 'specified', models: ['m80'] };
  expect(await read()).toEqual(old);
  let upstream = ['preview'];
  const fetchMock = vi.fn(async (url: string) => url.endsWith('?client_version=1') ? catalog() : list(upstream));
  vi.stubGlobal('fetch', fetchMock);
  await ensurePiCustomCapabilities(dir, true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(readPiCapabilities(dir).m80?.levels).toEqual(['high']);
  expect(await read()).toEqual(old);
  const before = files();
  expect(await managePiCustomModels(dir, { action: 'preview' })).toEqual({ range: 'auto', models: upstream });
  expect(files()).toEqual(before);
  upstream = ids;
  expect(await saveAuto()).toEqual({ range: 'auto', models: ids });
  expect(await read()).toEqual({ range: 'auto', models: ids });
  expect(readPiCustomModelEntries(dir).at(-1)).toMatchObject({ name: 'Keep', contextWindow: 88888, reasoning: true });
  upstream = ['added', 'm80'];
  await ensurePiCustomCapabilities(dir, true);
  expect(await read()).toEqual({ range: 'auto', models: upstream });
  expect(Object.keys(readPiCapabilities(dir))).toEqual(upstream);
  fetchMock.mockClear();
  expect(await saveSpecified([...ids, 'm2'])).toEqual({ range: 'specified', models: ids });
  await ensurePiCustomCapabilities(dir, true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await read()).toEqual({ range: 'specified', models: ids });
  expect(normalizePiFetchResult(ids.map(id => ({ id, levels: [] })))).toHaveLength(ids.length);
  expect(fs.readFileSync(path.join(dir, PI_CAPABILITIES_FILE), 'utf8')).not.toContain('mock-secret');
});

it('指定列表不能为空；自动列表为空、请求失败和强刷失败均不覆盖旧数据，不透传凭据', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => list(ids)));
  await saveAuto();
  const before = files();
  await expect(saveSpecified([' ', '\u0000'])).rejects.toThrow(PiModelManagementError);
  vi.stubGlobal('fetch', vi.fn(async () => list([])));
  await expect(saveAuto()).rejects.toThrow(PiModelManagementError);
  await expect(ensurePiCustomCapabilities(dir, true)).rejects.toThrow(PiModelManagementError);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('mock-secret'); }));
  for (const run of [saveAuto, () => ensurePiCustomCapabilities(dir, true)]) {
    await expect(run()).rejects.toMatchObject({ name: 'PiModelManagementError', message: expect.not.stringContaining('mock-secret') });
  }
  expect(files()).toEqual(before);
  fs.unlinkSync(path.join(dir, 'models.json'));
  await expect(read()).rejects.toThrow(PiModelManagementError);
});

it('能力目录不可用不阻断自动同步，已知模型保留旧能力', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('?') ? catalog() : list(ids)));
  await ensurePiCustomCapabilities(dir, true);
  await saveAuto();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('?') ? Response.error() : list(['m80', 'new'])));
  await ensurePiCustomCapabilities(dir, true);
  expect(await read()).toEqual({ range: 'auto', models: ['m80', 'new'] });
  expect(readPiCapabilities(dir).m80?.levels).toEqual(['high']);
});

it('迟到的自动保存和强刷不能覆盖用户的新选择', async () => {
  for (const sync of [false, true]) {
    vi.stubGlobal('fetch', vi.fn(async () => list(ids)));
    await saveAuto();
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => url.includes('?') ? catalog() : new Promise<Response>(resolve => { finish = resolve; })));
    const old = sync ? ensurePiCustomCapabilities(dir, true) : saveAuto();
    const saved = await saveSpecified(['m3']);
    finish(list(['late']));
    await expect(old).rejects.toThrow(PiModelManagementError);
    expect(await read()).toEqual(saved);
  }
});

it('账号目录是目录链接时保存和刷新都拒绝，链接指向的账号不被改写', async () => {
  const other = path.join(dir, 'other');
  const alias = path.join(dir, 'alias');
  fs.mkdirSync(other);
  writePiCredential(other, PI_CUSTOM_PROVIDER, { type: 'api_key', key: 'fake' });
  writeCustomModels(other, 'https://gateway.invalid/v1', [{ id: 'old' }]);
  fs.symlinkSync(other, alias, 'junction');
  vi.stubGlobal('fetch', vi.fn(async () => list(['changed'])));
  try {
    await expect(managePiCustomModels(alias, { action: 'save', range: 'specified', models: ['changed'] }))
      .rejects.toThrow('目录链接');
    await expect(managePiCustomModels(alias, { action: 'read' })).rejects.toThrow('目录链接');
    await expect(ensurePiCustomCapabilities(alias, true)).rejects.toThrow('目录链接');
    // 上级链路经过链接同样拒绝
    fs.mkdirSync(path.join(other, 'inner'));
    await expect(managePiCustomModels(path.join(alias, 'inner'), { action: 'read' })).rejects.toThrow('目录链接');
    // 不强刷时静默跳过，不写入
    await ensurePiCustomCapabilities(alias);
    expect((await managePiCustomModels(other, { action: 'read' })).models).toEqual(['old']);
    expect(fs.existsSync(path.join(other, PI_CAPABILITIES_FILE))).toBe(false);
  } finally { fs.unlinkSync(alias); }
});

it('给出账号根时，真实目录必须在真实根下', async () => {
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir);
  await expect(managePiCustomModels(dir, { action: 'read' }, rootDir)).rejects.toThrow('不在账号根目录下');
  await expect(ensurePiCustomCapabilities(dir, true, rootDir)).rejects.toThrow('不在账号根目录下');
  const inside = path.join(rootDir, 'a1');
  fs.mkdirSync(inside);
  writePiCredential(inside, PI_CUSTOM_PROVIDER, { type: 'api_key', key: 'fake' });
  writeCustomModels(inside, 'https://gateway.invalid/v1', [{ id: 'x' }]);
  expect((await managePiCustomModels(inside, { action: 'read' }, rootDir)).models).toEqual(['x']);
});

it('模型相关文件有硬链接时，保存与强刷均拒绝', async () => {
  for (const name of ['auth.json', 'models.json', PI_CAPABILITIES_FILE, 'models.json.bak']) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, '{}');
    const alias = path.join(dir, 'alias');
    fs.linkSync(file, alias);
    try {
      await expect(saveSpecified(['changed'])).rejects.toThrow('文件链接');
      await expect(ensurePiCustomCapabilities(dir, true)).rejects.toThrow('文件链接');
    } finally { fs.unlinkSync(alias); }
  }
});

it('强刷等待期间换成文件链接时不重读或写入', async () => {
  const file = path.join(dir, 'models.json');
  const before = fs.readFileSync(file);
  vi.stubGlobal('fetch', vi.fn(async () => {
    fs.linkSync(file, path.join(dir, 'alias'));
    return catalog();
  }));
  await expect(ensurePiCustomCapabilities(dir, true)).rejects.toThrow('文件链接');
  expect(fs.readFileSync(file)).toEqual(before);
});

it('异步拉取返回后目录被换成链接时不写入', async () => {
  const other = path.join(dir, 'other');
  const acct = path.join(dir, 'acct');
  fs.mkdirSync(other);
  writePiCredential(other, PI_CUSTOM_PROVIDER, { type: 'api_key', key: 'fake' });
  writeCustomModels(other, 'https://gateway.invalid/v1', [{ id: 'old' }]);
  fs.mkdirSync(acct);
  writePiCredential(acct, PI_CUSTOM_PROVIDER, { type: 'api_key', key: 'fake' });
  writeCustomModels(acct, 'https://gateway.invalid/v1', [{ id: 'old' }]);
  vi.stubGlobal('fetch', vi.fn(async () => {
    fs.renameSync(acct, path.join(dir, 'original'));
    fs.symlinkSync(other, acct, 'junction');
    return list(['changed']);
  }));
  try {
    await expect(managePiCustomModels(acct, { action: 'save', range: 'auto' })).rejects.toThrow();
    expect((await managePiCustomModels(other, { action: 'read' })).models).toEqual(['old']);
  } finally { fs.unlinkSync(acct); }
});
