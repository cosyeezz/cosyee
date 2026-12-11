import { describe, expect, it } from 'vitest';
import { summarizeVaultFiles } from './vaultTone';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('summarizeVaultFiles', () => {
  it('类型表单独一行，条目分片合成一行', () => {
    const rows = summarizeVaultFiles(
      [
        { file: 'types', dirty: false, lastOkAt: ago(30_000) },
        { file: 'items-00', dirty: false, lastOkAt: ago(30_000) },
        { file: 'items-07', dirty: false, lastOkAt: ago(5 * 60_000) },
        { file: 'items-15', dirty: false, lastOkAt: ago(60_000) },
      ],
      NOW,
    );
    expect(rows.map((r) => r.label)).toEqual(['类型表', '条目 · 3 个分片']);
    expect(rows[1].tone).toBe('ok');
    // 取最早一次成功时间
    expect(rows[1].meta).toBe('5 分钟前');
  });

  it('分片失败时取最严重的语气并显示失败数', () => {
    const rows = summarizeVaultFiles(
      [
        { file: 'types', dirty: true },
        { file: 'items-01', dirty: true },
        { file: 'items-02', dirty: false, lastError: 'gh 未登录', failSince: ago(25 * 3_600_000) },
        { file: 'items-03', dirty: false, lastError: '网络错误', failSince: ago(60_000) },
      ],
      NOW,
    );
    expect(rows[0]).toMatchObject({ label: '类型表', tone: 'accent', meta: '待上传' });
    expect(rows[1]).toMatchObject({ tone: 'danger', meta: '2 个失败：gh 未登录' });
    expect(rows[1].title).toContain('items-03：网络错误');
  });

  it('没有分片文件时只显示类型表', () => {
    expect(summarizeVaultFiles([{ file: 'types', dirty: false }], NOW).map((r) => r.key)).toEqual(['types']);
  });
});
