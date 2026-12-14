import { expect, it } from 'vitest';
import { textMsg } from './input';

it('B05 按 48 KiB 截断且保留完整码点', () => {
  const msg = textMsg('a' + '😀'.repeat(16000)) as { text: string };
  expect(new TextEncoder().encode(msg.text).length).toBe(49149);
  expect(msg.text.endsWith('😀')).toBe(true);
});
