import { expect, it } from 'vitest';
import { outputSlot } from './toolOutput.js';

const image = { type: 'image', source: { data: 'AA==' } };
const text = (text: string) => ({ type: 'text', text });
const short = '头\n尾';

it.each([
  { name: '字符串', raw: '原文', expected: short },
  { name: '内容块', raw: [text('原'), image, text('文')], expected: [text(short), image] },
  { name: 'Bash', raw: { stdout: '原', stderr: '文', interrupted: false }, expected: { stdout: short, stderr: '', interrupted: false } },
  { name: 'Read', raw: { type: 'text', file: { content: '原文', filePath: 'a', numLines: 1 } },
    expected: { type: 'text', file: { content: short, filePath: 'a', numLines: 2 } } },
  { name: 'Grep', raw: { mode: 'content', content: '原文', numLines: 1 }, expected: { mode: 'content', content: short, numLines: 2 } },
])('$name 提取并按原形状换回文字', ({ name, raw, expected }) => {
  const slot = outputSlot(raw)!;
  expect(slot.text).toBe(name === '内容块' || name === 'Bash' ? '原\n文' : '原文');
  expect(slot.put(short)).toEqual(expected);
});

it('标记已有存档，跳过图片和未知形状', () => {
  expect(outputSlot({ stdout: '原文', persistedOutputPath: 'out.txt' })?.storedPath).toBe('out.txt');
  for (const raw of [{ stdout: 'AA==', isImage: true }, [image], { mode: 'files', content: 'a' }, null]) {
    expect(outputSlot(raw)).toBeNull();
  }
});
