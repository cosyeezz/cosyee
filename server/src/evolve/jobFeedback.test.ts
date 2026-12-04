import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeCwd } from '../paths.js';
import { helloWsKeyOf, MAX_FEEDBACK_ITEMS, parseFeedbackSection, parseHelloMismatchSection, sectionBody } from './jobFeedback.js';

describe('子代理报告的固定段落解析', () => {
  it('sectionBody 容忍缩进与 CRLF，到下一个一二级标题为止', () => {
    const text = '结论\r\n  ## 问题反馈\r\n  - a\r\n  ### 细节\r\n  - b\r\n  ## 其它\r\n  - c\r\n';
    expect(sectionBody(text, '问题反馈')).toBe('  - a\n  ### 细节\n  - b');
    expect(sectionBody(text, '知识库不符')).toBeNull();
  });

  it('问题反馈：解析 [对象] 与【对象】，省略对象时 target 为空，跳过占位行，最多取上限条', () => {
    const text = [
      '## 结论',
      '完成',
      '## 问题反馈',
      '- [skill:cosyee:hello] 步骤里的命令不存在',
      '- 【`tool:delegate`】：参数说明含糊',
      '* 说明要求先跑测试，但没有测试命令',
      '- 无',
      '- [agent:x]',
      '',
    ].join('\n');
    expect(parseFeedbackSection(text)).toEqual([
      { target: 'skill:cosyee:hello', title: '步骤里的命令不存在' },
      { target: 'tool:delegate', title: '参数说明含糊' },
      { title: '说明要求先跑测试，但没有测试命令' },
    ]);
    const many = ['## 问题反馈', ...Array.from({ length: 9 }, (_, i) => `- 问题 ${i}`)].join('\n');
    expect(parseFeedbackSection(many)).toHaveLength(MAX_FEEDBACK_ITEMS);
    expect(parseFeedbackSection('## 问题反馈\n无\n')).toEqual([]);
    expect(parseFeedbackSection('没有这一段')).toEqual([]);
  });

  it('知识库不符：列表项各一条；没有列表项时整段压成一行；占位行跳过', () => {
    expect(parseHelloMismatchSection('## 知识库不符\n- a.md 说在 x.ts，实际在 y.ts\n- 无\n- b 已删除\n')).toEqual([
      'a.md 说在 x.ts，实际在 y.ts',
      'b 已删除',
    ]);
    expect(parseHelloMismatchSection('## 知识库不符\n叶子 a.md 写的入口\n已经改名\n## 下一节\n- x')).toEqual(['叶子 a.md 写的入口 已经改名']);
    expect(parseHelloMismatchSection('## 知识库不符\n\n')).toEqual([]);
    expect(parseHelloMismatchSection('正文')).toEqual([]);
  });

  it('helloWsKeyOf：不存在的目录返回 null；非 git 目录用自身路径', () => {
    expect(helloWsKeyOf(path.join(os.tmpdir(), 'no-such-dir-for-hello-ws'))).toBeNull();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hello-ws-'));
    try {
      const key = helloWsKeyOf(dir);
      expect(key).toBe(encodeCwd(path.resolve(dir).replace(/^[a-z]:/, (d) => d.toUpperCase())));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
