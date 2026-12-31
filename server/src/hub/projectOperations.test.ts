import { expect, it } from 'vitest';
import { directDataEntry } from './projectOperations.js';

it('只把被直接加载的 JSON 和交付文本全文标为实测入口', () => {
  expect(directDataEntry('defaults.json', 'json', '客户端直接导入 defaults.json 得到指定对象', 'Node 导入 defaults.json')).toBe(true);
  expect(directDataEntry('greeting.txt', 'equals', 'greeting.txt 全文严格等于 Hello!', '逐字比较 greeting.txt')).toBe(true);
});

it('文本片段、脚本、无关文件及跨模块行为不能冒充实测通过', () => {
  expect(directDataEntry('greeting.txt', 'contains', 'greeting.txt 全文含 Hello!', '读 greeting.txt')).toBe(false);
  expect(directDataEntry('app.ts', 'equals', 'app.ts 全文一致', '读取 app.ts')).toBe(false);
  expect(directDataEntry('a.json', 'json', '导入 a.json', '读取 b.json')).toBe(false);
  expect(directDataEntry('a.json', 'json', '导入 a.json', '导入 a.json 后更新 b.ts')).toBe(false);
  expect(directDataEntry('a.json', 'json', '导入 a.json 后点击按钮', '读取 a.json')).toBe(false);
});
