// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { mockPinned, mockSessionsFor, mockWorkspaces } from './shell';

const ENGINES = ['claude', 'agy', 'pi', 'codex'];
const STATES = ['idle', 'attention', 'waiting', 'running', 'error', 'retry', 'unread'];

describe('dev shell mock fixture', () => {
  it('主工作空间的会话覆盖四种主会话引擎与七种状态', () => {
    const list = mockSessionsFor(mockWorkspaces[0].path);
    const engines = new Set(list.map((s) => s.engine ?? s.config?.engine ?? 'claude'));
    const states = new Set(list.map((s) => s.dot ?? 'idle'));
    expect([...engines].sort()).toEqual([...ENGINES].sort());
    expect([...states].sort()).toEqual([...STATES].sort());
    // 保留缺省 engine 的样例，同时预览 Claude 回退
    expect(list.some((s) => s.engine === undefined && s.config?.engine === undefined)).toBe(true);
  });

  it('置顶样例带引擎，并保留手动 / 执行中 / 等待处理三种状态', () => {
    const pins = mockPinned();
    expect(new Set(pins.map((s) => s.engine ?? s.config?.engine ?? 'claude'))).toEqual(new Set(['claude', 'pi', 'codex']));
    expect(new Set(pins.map((s) => s.dot ?? 'idle'))).toEqual(new Set(['idle', 'running', 'attention']));
  });
});
