import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DesignData } from '@cosyee/shared';
import { HttpError } from '../workspaces.js';
import {
  DesignApplyError,
  designApply,
  designCheck,
  designDelete,
  designInit,
  designOverview,
  designPut,
} from './designApi.js';

const temps: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-design-api-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('designApi', () => {
  it('design/ 不存在时 overview 返回 exists=false，init 创建后再次 init 返回 409', async () => {
    const root = mkTmp();
    const empty = designOverview(root);
    expect(empty).toEqual({ root, exists: false, activeId: null, spec: null, designs: [] });

    const inited = await designInit(root, 'starter');
    expect(inited.exists).toBe(true);
    expect(inited.activeId).toBe('default');
    expect(inited.spec).toBeTruthy();
    expect(inited.designs.length).toBeGreaterThanOrEqual(1);
    expect(inited.designs.some((d) => d.id === 'default')).toBe(true);

    await expect(designInit(root, 'starter')).rejects.toMatchObject({ status: 409 });
  });

  it('put 写入设计并校验；id 不一致或非法 id 返回 400', async () => {
    const root = mkTmp();
    const ov = await designInit(root, 'starter');
    const base = ov.designs.find((d) => d.id === 'default')!;

    const ocean: DesignData = { ...base, id: 'ocean', name: '深海' };
    const putRes = await designPut(root, 'ocean', ocean);
    expect(putRes.design.id).toBe('ocean');
    expect(putRes.validation.id).toBe('ocean');
    expect(putRes.validation.ok).toBe(true);
    expect(putRes.validation.errors).toEqual([]);

    const raw = fs.readFileSync(path.join(root, 'design', 'designs', 'ocean.json'), 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw).toContain('  "id": "ocean"');

    // id 不一致 -> 400
    await expect(designPut(root, 'ocean', { ...base, id: 'other' })).rejects.toSatisfy(
      (e: unknown) => e instanceof HttpError && e.status === 400,
    );

    // 非法 id -> 400
    await expect(designPut(root, '../evil', { ...base, id: '../evil' })).rejects.toSatisfy(
      (e: unknown) => e instanceof HttpError && e.status === 400,
    );
    await expect(designPut(root, 'bad/id', { ...base, id: 'bad/id' })).rejects.toSatisfy(
      (e: unknown) => e instanceof HttpError && e.status === 400,
    );
    await expect(designPut(root, '', { ...base, id: '' })).rejects.toSatisfy(
      (e: unknown) => e instanceof HttpError && e.status === 400,
    );
  });

  it('delete 删除非当前设计成功；删除当前 active 设计返回 409', async () => {
    const root = mkTmp();
    const ov = await designInit(root, 'starter');
    const base = ov.designs.find((d) => d.id === 'default')!;
    await designPut(root, 'alt', { ...base, id: 'alt', name: '备选' });

    expect(() => designDelete(root, 'default')).toThrow(HttpError);
    try {
      designDelete(root, 'default');
    } catch (e) {
      expect((e as HttpError).status).toBe(409);
    }

    expect(designDelete(root, 'alt')).toEqual({ ok: true });
    expect(fs.existsSync(path.join(root, 'design', 'designs', 'alt.json'))).toBe(false);
  });

  it('apply 成功时更新 active.json 并返回 files；设计不完整时回滚 active.json 并 400 带 errors', async () => {
    const root = mkTmp();
    const ov = await designInit(root, 'starter');
    const base = ov.designs.find((d) => d.id === 'default')!;

    await designPut(root, 'alt', { ...base, id: 'alt', name: '备选' });
    const applied = await designApply(root, 'alt');
    expect(applied.activeId).toBe('alt');
    expect(applied.prevId).toBe('default');
    expect(applied.files.length).toBeGreaterThan(0);
    expect(designOverview(root).activeId).toBe('alt');

    // 写入一个残缺设计（缺 palette / scales / recipes），put 允许保存但 validate 报错
    const brokenPut = await designPut(root, 'broken', { id: 'broken', name: '残缺' });
    expect(brokenPut.validation.ok).toBe(false);
    expect(brokenPut.validation.errors.length).toBeGreaterThan(0);

    // apply 残缺设计：400 + errors + active.json 回滚为 alt
    let caught: unknown = null;
    try {
      await designApply(root, 'broken');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DesignApplyError);
    const err = caught as DesignApplyError;
    expect(err.status).toBe(400);
    expect(err.errors.length).toBeGreaterThan(0);
    expect(designOverview(root).activeId).toBe('alt');
  });

  it('check 返回 validate 与 lint，并从 baseline.json 求和补上 baselineTotal', async () => {
    const root = mkTmp();
    await designInit(root, 'starter');
    fs.writeFileSync(
      path.join(root, 'design', 'baseline.json'),
      JSON.stringify({ 'no-raw-color': { 'src/a.css': 3, 'src/b.css': 2 }, 'fs-on-scale': { 'src/a.css': 4 } }, null, 2) + '\n',
      'utf8',
    );

    const res = await designCheck(root);
    expect(res.validate.ok).toBe(true);
    expect(res.validate.active).toBe('default');
    expect(typeof res.lint.total).toBe('number');
    expect(res.lint.byRule).toBeTypeOf('object');
    expect(res.lint.byFile).toBeTypeOf('object');
    expect(Array.isArray(res.lint.issues)).toBe(true);
    expect(res.lint.baseline).toBeTruthy();
    expect(Array.isArray(res.lint.baseline?.increased)).toBe(true);
    expect(typeof res.lint.baseline?.decreased).toBe('number');
    expect(res.lint.baselineTotal).toBe(9);
  });
});
it('初始化 Cosyee 预设并生成可校验的主题', async () => {
  const root = mkTmp();
  const overview = await designInit(root, 'cosyee');
  expect(overview.activeId).toBe('stone');
  expect(overview.designs.map(d => d.id).sort()).toEqual(['mist', 'paper', 'stone']);
  expect(overview.spec).toMatchObject({ tokensOut: 'src/styles/tokens.css' });
  expect(overview.spec).not.toHaveProperty('gallery');
  expect((await designCheck(root)).validate.ok).toBe(true);
  expect(fs.existsSync(path.join(root, 'src/styles/tokens.css'))).toBe(true);
});

it('拒绝无效的预设参数', async () => {
  // @ts-expect-error 模拟 HTTP 请求传入未知预设
  await expect(designInit(mkTmp(), 'other')).rejects.toMatchObject({ status: 400 });
});
