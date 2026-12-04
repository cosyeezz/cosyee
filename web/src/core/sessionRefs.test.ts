import { describe, expect, it } from 'vitest';
import { findSessionRefs, scanSessionRefs, sessionRefText, splitSessionRefs } from './sessionRefs';

const A = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const B = '9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a';
const UNKNOWN = '00000000-1111-4222-8333-444444444444';
const titles: Record<string, string> = { [A]: '修复登录', [B]: '写周报' };
const lookup = (id: string) => titles[id];

describe('splitSessionRefs', () => {
  it('已知的完整 sessionId → 会话标识，前后文字保留', () => {
    expect(splitSessionRefs(`发给 ${A} 看看`, lookup)).toEqual([
      { kind: 'text', text: '发给 ' },
      { kind: 'ref', id: A, title: '修复登录', raw: A },
      { kind: 'text', text: ' 看看' },
    ]);
  });

  it('查不到标题的 UUID 原样保留', () => {
    expect(splitSessionRefs(`id ${UNKNOWN} 不认识`, lookup)).toEqual([{ kind: 'text', text: `id ${UNKNOWN} 不认识` }]);
    // 标题为空白也算查不到
    expect(splitSessionRefs(A, () => '  ')).toEqual([{ kind: 'text', text: A }]);
    // 没有会话表时不转换
    expect(splitSessionRefs(A, undefined)).toEqual([{ kind: 'text', text: A }]);
  });

  it('大写写法也认，按小写查', () => {
    const segs = splitSessionRefs(A.toUpperCase(), lookup);
    expect(segs).toEqual([{ kind: 'ref', id: A.toUpperCase(), title: '修复登录', raw: A.toUpperCase() }]);
  });

  it('不是完整 UUID（更长的串、前后紧贴字母数字）不识别', () => {
    expect(splitSessionRefs(`x${A}`, lookup)).toEqual([{ kind: 'text', text: `x${A}` }]);
    expect(splitSessionRefs(`${A}0`, lookup)).toEqual([{ kind: 'text', text: `${A}0` }]);
    expect(splitSessionRefs(`${A}-1`, lookup)).toEqual([{ kind: 'text', text: `${A}-1` }]);
    expect(splitSessionRefs(A.slice(0, 30), lookup)).toEqual([{ kind: 'text', text: A.slice(0, 30) }]);
  });

  it('围栏代码块和行内代码里的不转换', () => {
    const text = ['```', A, '```', `\`${A}\` 和 ${B}`, '~~~sh', `echo ${B}`, '~~~'].join('\n');
    const refs = splitSessionRefs(text, lookup).filter((s) => s.kind === 'ref');
    expect(refs).toEqual([{ kind: 'ref', id: B, title: '写周报', raw: B }]);
  });

  it('会话「标题」（sessionId: id）整段识别为一个会话标识，标题按当前会话表', () => {
    const raw = sessionRefText('旧标题', A);
    expect(raw).toBe(`会话「旧标题」（sessionId: ${A}）`);
    expect(splitSessionRefs(`请看${raw}。`, lookup)).toEqual([
      { kind: 'text', text: '请看' },
      { kind: 'ref', id: A, title: '修复登录', raw },
      { kind: 'text', text: '。' },
    ]);
  });

  it('整段写法里的 id 查不到时整段原样保留', () => {
    const raw = sessionRefText('别的机器', UNKNOWN);
    expect(splitSessionRefs(raw, lookup)).toEqual([{ kind: 'text', text: raw }]);
  });

  it('同一段文字里多个 id（含重复）各自识别', () => {
    const segs = splitSessionRefs(`${A}、${sessionRefText('写周报', B)}、${UNKNOWN}、${A}`, lookup);
    expect(segs.filter((s) => s.kind === 'ref').map((s) => (s.kind === 'ref' ? s.id : ''))).toEqual([A, B, A]);
    expect(segs.map((s) => (s.kind === 'text' ? s.text : s.raw)).join('')).toBe(`${A}、${sessionRefText('写周报', B)}、${UNKNOWN}、${A}`);
  });

  it('空串返回空数组', () => {
    expect(splitSessionRefs('', lookup)).toEqual([]);
  });
});

describe('findSessionRefs / scanSessionRefs', () => {
  it('偏移相对整段文本（跨行、跳过代码后仍正确）', () => {
    const text = `\`${A}\`\n第二行 ${B}`;
    const [r] = findSessionRefs(text, lookup);
    expect(text.slice(r!.start, r!.end)).toBe(B);
  });

  it('scanSessionRefs 只找候选不查标题', () => {
    expect(scanSessionRefs(`${UNKNOWN} ${sessionRefText('t', A)}`).map((m) => m.id)).toEqual([UNKNOWN, A]);
  });
});
