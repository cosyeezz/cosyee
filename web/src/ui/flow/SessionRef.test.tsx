// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionSummary } from '@cosyee/shared';
import { Markdown } from './Markdown';
import { UserMessage } from './UserMessage';
import { FlowMetaContext, defaultSkillLoader, type FlowMeta } from './flowContext';
import { sessionRefText } from '../../core/sessionRefs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const B = '9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a';
const UNKNOWN = '00000000-1111-4222-8333-444444444444';
const sessions: Record<string, string> = { [A]: '修复登录', [B]: '写周报' };

const meta: FlowMeta = {
  mcpServers: [],
  loadSkill: defaultSkillLoader,
  findSession: (id) => (sessions[id] ? ({ id, title: sessions[id] } as SessionSummary) : undefined),
};

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(node: React.ReactNode, value: FlowMeta = meta) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<FlowMetaContext.Provider value={value}>{node}</FlowMetaContext.Provider>));
  return host;
}

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const refs = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('.cz-sref'));

describe('会话流 Markdown（助手回复）里的会话 id', () => {
  it('已知 id 显示成标题 + 复制按钮，悬停是完整 id；未知 id 原样', () => {
    const el = mount(<Markdown text={`交给 ${A} 处理，${UNKNOWN} 不认识`} />);
    const [r, ...rest] = refs(el);
    expect(rest).toHaveLength(0);
    expect(r!.querySelector('.cz-sref__title')!.textContent).toBe('修复登录');
    expect(r!.title).toContain(A);
    expect(el.textContent).toContain(UNKNOWN);
    expect(el.textContent).not.toContain(A);
  });

  it('复制按钮复制完整 id，并短暂显示对勾', async () => {
    const el = mount(<Markdown text={`见 ${A}`} />);
    const btn = el.querySelector<HTMLButtonElement>('.cz-sref__copy')!;
    expect(btn.getAttribute('aria-label')).toBe('复制会话 ID');
    await act(async () => { btn.click(); });
    expect(writeText).toHaveBeenCalledWith(A);
    expect(btn.classList.contains('is-copied')).toBe(true);
  });

  it('代码块和行内代码里的不转换', () => {
    const el = mount(<Markdown text={['```', A, '```', '', `行内 \`${B}\``].join('\n')} />);
    expect(refs(el)).toHaveLength(0);
    expect(el.querySelector('pre')!.textContent).toContain(A);
    expect(el.querySelector('p code')!.textContent).toBe(B);
  });

  it('会话「标题」（sessionId: id）整段只显示一次标题；同段多个 id 各自转换', () => {
    const el = mount(<Markdown text={`先看${sessionRefText('旧名', A)}，再看 ${B} 和 ${A}`} />);
    expect(refs(el).map((r) => r.querySelector('.cz-sref__title')!.textContent)).toEqual(['修复登录', '写周报', '修复登录']);
    expect(el.textContent).not.toContain('旧名');
    expect(el.textContent).not.toContain('sessionId');
  });

  it('没有会话列表（不在会话流里）或预览浮窗里的 .md 文件不转换', () => {
    const el = mount(<Markdown text={`见 ${A}`} />, { mcpServers: [], loadSkill: defaultSkillLoader });
    expect(refs(el)).toHaveLength(0);
    expect(el.textContent).toContain(A);
    act(() => root!.render(<FlowMetaContext.Provider value={meta}><Markdown text={`见 ${A}`} baseFile="F:\\a\\doc.md" /></FlowMetaContext.Provider>));
    expect(refs(el)).toHaveLength(0);
  });
});

describe('用户消息里的会话 id', () => {
  it('输入框会话芯片发送出的整段文字显示成一个会话标识', () => {
    const el = mount(<UserMessage text={`请参考${sessionRefText('修复登录', A)}的结论`} attachments={[]} />);
    const [r, ...rest] = refs(el);
    expect(rest).toHaveLength(0);
    expect(r!.textContent).toBe('修复登录');
    expect(el.querySelector('.cz-umd')!.textContent).toBe('请参考修复登录的结论');
  });

  it('行内代码里的不转换', () => {
    const el = mount(<UserMessage text={`\`${A}\``} attachments={[]} />);
    expect(refs(el)).toHaveLength(0);
  });

  it('会话间消息来源行：来源会话显示成会话标识（本机标题），复制完整 id', async () => {
    const text = `帮我看下\n\n⟦会话间消息｜来自会话「旧标题」｜machine: home｜sessionId: ${A}⟧`;
    const el = mount(<UserMessage text={text} attachments={[]} />);
    const from = el.querySelector('.cz-flow__peer-from')!;
    const r = from.querySelector<HTMLElement>('.cz-sref')!;
    expect(r.querySelector('.cz-sref__title')!.textContent).toBe('修复登录');
    expect(from.querySelector('.cz-flow__peer-sid')).toBeNull();
    await act(async () => { r.querySelector<HTMLButtonElement>('.cz-sref__copy')!.click(); });
    expect(writeText).toHaveBeenCalledWith(A);
  });

  it('来源会话不在本机：用来源行里的标题；没有标题时仍显示 id 前 8 位', () => {
    const el = mount(<UserMessage text={`hi\n\n⟦会话间消息｜来自会话「远端」｜machine: pc2｜sessionId: ${UNKNOWN}⟧`} attachments={[]} />);
    expect(el.querySelector('.cz-flow__peer-from .cz-sref__title')!.textContent).toBe('远端');
    act(() => root!.render(<FlowMetaContext.Provider value={meta}><UserMessage text={`hi\n\n⟦会话间消息｜machine: pc2｜sessionId: ${UNKNOWN}⟧`} attachments={[]} /></FlowMetaContext.Provider>));
    expect(el.querySelector('.cz-flow__peer-from .cz-sref')).toBeNull();
    expect(el.querySelector('.cz-flow__peer-sid')!.textContent).toBe(UNKNOWN.slice(0, 8));
  });
});
