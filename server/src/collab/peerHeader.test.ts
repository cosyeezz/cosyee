import { describe, expect, it } from 'vitest';
import { formatPeerHeader, parsePeerHeader } from '@cosyee/shared';

describe('peerHeader', () => {
  it('格式化后能原样解析回来，正文里的 --- 不影响', () => {
    const body = '第一行\n---\n第三行';
    const text = formatPeerHeader({ machine: 'home-server', title: 'Mac 上 Tailscale 状态' }, body);
    expect(text.split('\n')[0]).toBe('⟦跨机协同｜来自 home-server｜会话「Mac 上 Tailscale 状态」⟧');
    expect(parsePeerHeader(text)).toEqual({ machine: 'home-server', title: 'Mac 上 Tailscale 状态', body });
  });

  it('无标题时省略会话段', () => {
    const text = formatPeerHeader({ machine: 'mac' }, 'hi');
    expect(text.split('\n')[0]).toBe('⟦跨机协同｜来自 mac⟧');
    expect(parsePeerHeader(text)).toEqual({ machine: 'mac', title: '', body: 'hi' });
  });

  it('标题里带「」也能解析', () => {
    const text = formatPeerHeader({ machine: 'mac', title: '修「登录」问题' }, 'x');
    expect(parsePeerHeader(text)?.title).toBe('修「登录」问题');
  });

  it('普通消息或格式不全返回 null', () => {
    expect(parsePeerHeader('hello')).toBeNull();
    expect(parsePeerHeader('⟦跨机协同｜来自 mac⟧\n随便写\n---\nx')).toBeNull();
    expect(parsePeerHeader('⟦跨机协同｜来自 mac⟧\n以下是 mac 上的\nx')).toBeNull();
  });
});
