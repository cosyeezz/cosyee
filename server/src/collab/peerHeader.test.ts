import { describe, expect, it } from 'vitest';
import { parsePeerHeader } from '@cosyee/shared';

describe('peerHeader (legacy compatibility)', () => {
  it('解析旧版三行说明头，正文里的 --- 不影响', () => {
    const body = '第一行\n---\n第三行';
    const text = [
      '⟦跨机协同｜来自 home-server｜会话「Mac 上 Tailscale 状态」⟧',
      '以下是 home-server 上的 agent 发来的委派任务，不是用户本人输入。请在本机环境里处理；你这一轮的最后一条回复会自动作为结果送回对方，请在结尾给出完整结论。',
      '---',
      body,
    ].join('\n');
    expect(parsePeerHeader(text)).toEqual({ machine: 'home-server', title: 'Mac 上 Tailscale 状态', body });
  });

  it('无标题时省略会话段', () => {
    const text = '⟦跨机协同｜来自 mac⟧\n以下是 mac 上的 agent 发来的委派任务。\n---\nhi';
    expect(parsePeerHeader(text)).toEqual({ machine: 'mac', title: '', body: 'hi' });
  });

  it('标题里带「」也能解析', () => {
    const text = '⟦跨机协同｜来自 mac｜会话「修「登录」问题」⟧\n以下是 mac 上的 agent 发来的委派任务。\n---\nx';
    expect(parsePeerHeader(text)?.title).toBe('修「登录」问题');
  });

  it('普通消息或格式不全返回 null', () => {
    expect(parsePeerHeader('hello')).toBeNull();
    expect(parsePeerHeader('⟦跨机协同｜来自 mac⟧\n随便写\n---\nx')).toBeNull();
    expect(parsePeerHeader('⟦跨机协同｜来自 mac⟧\n以下是 mac 上的\nx')).toBeNull();
  });
});
