// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineSkillInfo, EngineToolInfo, ResourcePolicy } from '@cosyee/shared';
import { EngineResourcePanel } from './EngineResourcePanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const base = { type: 'test-echo', capabilities: ['tools', 'skills'].map((id) => ({ id, version: 1 })) };
const scope = { machine: 'west', accountId: 'a', sessionId: 's', cwd: '/work' };
const tool: EngineToolInfo = {
  id: 'run', name: '终端', category: 'shell', enabled: true, visible: true, source: 'builtin',
};
const skill: EngineSkillInfo = { id: 'sk', name: '总结', source: 'project', mode: 'on' };
const http = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
let policy: ResourcePolicy;
let tools: EngineToolInfo[];
let skills: EngineSkillInfo[];
let root: Root;
let host: HTMLDivElement;
let writes: { method: string; url: string; body: unknown }[];

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  policy = { tools: { only: ['run', 'read'], disableCategories: ['edit'] }, skills: { other: 'off' }, mcp: { remove: ['x'] } };
  tools = [
    tool,
    { ...tool, category: 'read', id: 'read', name: '读取', locked: '保留基础能力', visible: null },
    { ...tool, category: 'edit', id: 'edit', name: '编辑文件', visible: false, enabled: false },
  ];
  skills = [skill];
  writes = [];
  http.mockReset().mockImplementation(async (url, init) => {
    const path = url.split('?')[0];
    if (init.method === 'GET') {
      if (path.endsWith('/policy')) return Response.json(policy);
      if (path.endsWith('/tools')) return Response.json(tools);
      if (path.endsWith('/skills')) return Response.json(skills);
      throw new Error('意外请求');
    }
    const body = JSON.parse(String(init.body));
    writes.push({ method: init.method!, url, body });
    const resources = body.resources ?? body;
    if (resources.skills?.sk) skills = [{ ...skill, mode: resources.skills.sk }];
    if (resources.tools?.disable?.includes('run')) tools[0] = { ...tool, enabled: false };
    if (init.method === 'PUT') return Response.json(body);
    return Response.json({
      revision: 1, fields: { tools: { effective: 'next-start', enforced: true }, skills: { effective: 'next-turn' } },
    });
  });
  vi.stubGlobal('fetch', http);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const control = (name: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
const button = (name: string) => [...host.querySelectorAll('button')].find((el) => el.textContent === name)!;
const click = (el: HTMLElement) => act(async () => el.click());
const mount = (sessionPolicy?: ResourcePolicy) =>
  act(async () => root.render(<EngineResourcePanel {...base} scope={scope} sessionPolicy={sessionPolicy} />));

describe('会话资源', () => {
  const closeResources = () => {
    const normal = http.getMockImplementation()!;
    http.mockImplementation(async (url, init) => /\/(tools|skills)(\?|$)/.test(url)
      ? Response.json({ error: { code: 'SESSION_CLOSED', message: '会话未登记' } }, { status: 409 }) : normal(url, init));
    return () => http.mockImplementation(normal);
  };

  it('会话没有运行时只说明一次，不算错误，刷新后一起恢复', async () => {
    const message = '会话未启动或已结束，暂时读不到工具和 Skill';
    const restore = closeResources();
    await mount({});
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(host.textContent!.split(message)).toHaveLength(2);
    restore();
    await click(button('刷新'));
    expect(host.textContent).not.toContain(message);
    expect(host.textContent).toContain('终端');
    expect(host.textContent).toContain('总结');
  });

  it('引擎默认返回同样的错误码时仍按错误显示', async () => {
    closeResources();
    await act(async () => root.render(<EngineResourcePanel {...base} scope={{}} />));
    expect([...host.querySelectorAll('[role=alert]')].map((el) => el.textContent)).toEqual([
      '工具读取失败：会话未登记重试', 'Skill 读取失败：会话未登记重试',
    ]);
    expect(host.textContent).not.toContain('会话未启动或已结束');
  });

  it('读取失败时写明是工具还是 Skill', async () => {
    http.mockImplementation(async () => Response.json({ error: { code: 'INTERNAL', message: '无响应' } }, { status: 503 }));
    await mount({});
    expect([...host.querySelectorAll('[role=alert]')].map((el) => el.textContent)).toEqual(expect.arrayContaining([
      '工具读取失败：无响应重试', 'Skill 读取失败：无响应重试',
    ]));
  });

  it('按会话列举，锁定、分类禁用、实际可见性与策略分别呈现，命令可写文件有警告', async () => {
    await mount({});
    expect(http.mock.calls.map(([url]) => url)).toContain(
      '/api/engines/test-echo/tools?machine=west&accountId=a&sessionId=s&cwd=%2Fwork',
    );
    expect(host.textContent).toContain('仍可执行命令');
    expect(host.textContent).toContain('可见性未知 · 保留基础能力');
    expect(host.textContent).toContain('模型不可见 · 类别已禁用');
    expect(control('读取').disabled).toBe(true);
    expect(control('编辑文件').disabled).toBe(true);
    await click(control('终端'));
    expect(writes).toEqual([{
      method: 'PATCH', url: '/api/engine/sessions/s?machine=west',
      body: { resources: { tools: { ...policy.tools, disable: ['run'] } } },
    }]);
    expect(host.textContent).toContain('引擎下次启动时生效 · 已拦截禁用项的执行');
    expect(control('终端').getAttribute('aria-checked')).toBe('false');
    expect(host.textContent).toContain('模型可见');
    expect(host.textContent).toContain('可能通过命令写入文件');
  });

  it('使用已知会话白名单，启用单项、再禁用类别均保留不在本页的规则', async () => {
    tools[0] = { ...tool, enabled: false, visible: false };
    await mount({ tools: { only: ['old'], disable: ['run', 'future'], disableCategories: ['edit'] } });
    expect(host.textContent).not.toContain('写入文件');
    expect(http.mock.calls.some(([url]) => url.includes('/policy'))).toBe(false);
    await click(control('终端'));
    await click(button('执行命令'));
    expect(writes.at(-1)?.body).toEqual({
      resources: { tools: { only: ['old', 'run'], disable: ['future'], disableCategories: ['edit', 'shell'] } },
    });
  });

  it('未知会话策略不以默认值覆盖，Skill 每次只改一个 id，三种模式往返', async () => {
    await mount();
    expect(control('终端').disabled).toBe(true);
    expect(host.textContent).toContain('暂时只能查看');
    await click(button('手动'));
    await click(button('关闭'));
    await click(button('打开'));
    expect(writes.map((w) => w.body)).toEqual(
      ['user-invocable-only', 'off', 'on'].map((sk) => ({ resources: { skills: { sk } } })),
    );
    expect(host.textContent).toContain('下一轮生效');
    expect(button('打开').getAttribute('data-state')).toBe('on');
  });

  it('只读默认清单不加载策略，工具和 Skill 均不可修改', async () => {
    await act(async () => root.render(<EngineResourcePanel {...base} scope={{ cwd: '/workspace' }} listOnly />));
    expect(control('终端').disabled).toBe(true);
    expect(button('手动').disabled).toBe(true);
    await click(control('终端'));
    await click(button('手动'));
    expect(writes).toEqual([]);
    expect(http.mock.calls.some(([url]) => url.includes('/policy'))).toBe(false);
  });

  it('引擎默认设置使用 PUT，连续改动保留未操作的 Skill 和 MCP', async () => {
    await act(async () => root.render(<EngineResourcePanel {...base} scope={{ machine: 'west' }} />));
    await click(button('手动'));
    await click(control('终端'));
    expect(writes.at(-1)).toEqual({
      method: 'PUT', url: '/api/engines/test-echo/policy?machine=west',
      body: {
        ...policy, skills: { other: 'off', sk: 'user-invocable-only' },
        tools: { ...policy.tools, disable: ['run'] },
      },
    });
  });

  it('拒绝配置保留已确认状态并允许重试', async () => {
    await mount({});
    http.mockResolvedValueOnce(Response.json({
      fields: { tools: { error: { code: 'UNSUPPORTED', message: '无法隐藏工具' } } },
    }));
    await click(control('终端'));
    expect(host.querySelector('[role=alert]')?.textContent).toBe('无法隐藏工具');
    expect(control('终端').getAttribute('aria-checked')).toBe('true');
    await click(control('终端'));
    expect(control('终端').getAttribute('aria-checked')).toBe('false');
    expect(host.querySelector('[role=alert]')).toBeNull();
  });

  it('未声明的面板不请求，长列表分页限制渲染数量', async () => {
    skills = Array.from({ length: 90 }, (_, i) => ({ ...skill, id: String(i), name: '能力' + i }));
    await act(async () => root.render(
      <EngineResourcePanel {...base} scope={scope} capabilities={[{ id: 'skills', version: 1 }]} />,
    ));
    expect(http).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll('.ui-seg')).toHaveLength(30);
    expect(control('能力30')).toBeNull();
    await click(button('下一页'));
    expect(control('能力30')).toBeTruthy();
    expect(control('能力0')).toBeNull();
  });
});
