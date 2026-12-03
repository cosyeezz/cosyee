import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DesignBoardData } from '@cosyee/shared';
import { HttpError } from '../workspaces.js';
import { designInit } from './designApi.js';
import { boardCodegen, boardDelete, boardGet, boardList, boardPut } from './boardApi.js';

const temps: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-board-api-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_DATA: DesignBoardData = {
  root: { props: {} },
  content: [
    {
      type: 'Stack',
      props: {
        id: 'st-1',
        gap: '3',
        items: [
          { type: 'Text', props: { id: 't-1', label: '标题', variant: 'title' } },
          {
            type: 'Row',
            props: {
              id: 'r-1',
              gap: '2',
              items: [{ type: 'Button', props: { id: 'b-1', label: '确定', variant: 'primary' } }],
            },
          },
        ],
      },
    },
  ],
};

describe('boardApi', () => {
  it('空目录 list 返回空数组；get/delete 不存在返回 404；非法 id 返回 400', () => {
    const root = mkTmp();
    expect(boardList(root)).toEqual({ boards: [] });
    expect(() => boardGet(root, 'missing')).toThrow(HttpError);
    try {
      boardGet(root, 'missing');
    } catch (e) {
      expect((e as HttpError).status).toBe(404);
    }
    try {
      boardDelete(root, 'missing');
    } catch (e) {
      expect((e as HttpError).status).toBe(404);
    }
    try {
      boardGet(root, '../evil');
    } catch (e) {
      expect((e as HttpError).status).toBe(400);
    }
  });

  it('put 写入画板、list 按 updatedAt 倒序并统计 nodes、get 读取、delete 删除', async () => {
    const root = mkTmp();
    await designInit(root);

    const p1 = await boardPut(root, 'first', { name: '第一个画板', data: SAMPLE_DATA });
    expect(p1).toEqual({ ok: true, file: 'design/boards/first.json', errors: [] });

    // 手动把 first 的 updatedAt 改旧，确保排序确定
    const firstFile = path.join(root, 'design', 'boards', 'first.json');
    const firstJson = JSON.parse(fs.readFileSync(firstFile, 'utf8'));
    firstJson.updatedAt = '2026-01-01T00:00:00.000Z';
    fs.writeFileSync(firstFile, JSON.stringify(firstJson, null, 2) + '\n', 'utf8');

    // second 带契约错误：不阻止保存，errors 返回问题
    const badData: DesignBoardData = {
      root: { props: {} },
      content: [{ type: 'Button', props: { id: 'b-root', label: '顶层错位' } }],
    };
    const p2 = await boardPut(root, 'second', { name: '第二个画板', data: badData });
    expect(p2.ok).toBe(true);
    expect(p2.file).toBe('design/boards/second.json');
    expect(p2.errors.length).toBeGreaterThan(0);
    expect(p2.errors[0]!.path).toBe('content[0]');

    const listed = boardList(root);
    expect(listed.boards.map((b) => b.id)).toEqual(['second', 'first']);
    expect(listed.boards.find((b) => b.id === 'first')?.nodes).toBe(4);
    expect(listed.boards.find((b) => b.id === 'second')?.nodes).toBe(1);

    const got = boardGet(root, 'first');
    expect(got.id).toBe('first');
    expect(got.name).toBe('第一个画板');
    expect(got.data).toEqual(SAMPLE_DATA);

    expect(boardDelete(root, 'second')).toEqual({ ok: true });
    expect(boardList(root).boards.map((b) => b.id)).toEqual(['first']);
  });

  it('codegen 支持按 id 或按临时 data 生成代码并跑 lint', async () => {
    const root = mkTmp();
    await designInit(root);
    await boardPut(root, 'demo', { name: '演示', data: SAMPLE_DATA });

    const byId = await boardCodegen(root, { id: 'demo', name: 'DemoPanel' });
    expect(byId.errors).toEqual([]);
    expect(byId.lint.total).toBe(0);
    expect(byId.components).toEqual(['Button', 'Row', 'Stack', 'Text']);
    expect(byId.code).toContain('export default function DemoPanel()');

    const byData = await boardCodegen(root, { data: SAMPLE_DATA, name: 'TempPanel' });
    expect(byData.errors).toEqual([]);
    expect(byData.lint.total).toBe(0);
    expect(byData.code).toContain('export default function TempPanel()');

    await expect(boardCodegen(root, {})).rejects.toSatisfy(
      (e: unknown) => e instanceof HttpError && e.status === 400,
    );
  });
});
