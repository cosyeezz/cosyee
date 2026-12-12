import { describe, expect, it } from 'vitest';
import { agentCommand, findNodeOnPath } from './agentCommand.js';

describe('agentCommand', () => {
  const opts = { mjs: 'C:\\中文 目录\\tool.mjs', fallback: "'/old path/tool'" };

  it('PATH 有 node 时只写命令名，含空格的脚本路径用双引号', () => {
    expect(findNodeOnPath()).toBeTruthy();
    expect(agentCommand(opts)).toBe('node "C:/中文 目录/tool.mjs"');
    expect(agentCommand({ ...opts, nodeOnPath: 'C:/Program Files/node.exe' })).toBe('node "C:/中文 目录/tool.mjs"');
  });

  it('命令值可以显式指定 node 是否可用', () => {
    expect(agentCommand({ mjs: '/opt/bin/tool.mjs', fallback: 'old', nodeOnPath: '/usr/bin/node' }))
      .toBe('node "/opt/bin/tool.mjs"');
  });

  it('找不到 node 时原样返回 sh 命令', () => {
    expect(findNodeOnPath({ PATH: '' })).toBeNull();
    expect(findNodeOnPath({ PATH: process.env.PATH, PATHEXT: '.CMD' }, 'win32')).toBeNull();
    expect(agentCommand({ ...opts, nodeOnPath: null })).toBe(opts.fallback);
  });
});
