import { describe, expect, it, vi } from 'vitest';
import { windowsCommand } from './windowsCommand.js';

const files = new Set<string>();
vi.mock('node:fs', () => ({
  statSync: (file: string) => files.has(file.toLowerCase()) ? { isFile: () => true } : undefined,
}));

const cwd = 'C:\\工作 空间';
const system = 'C:\\Windows\\System32';
const env = { Path: ';"C:\\程序 目录";.;relative', PATHEXT: '.CMD;.EXE;.BAT', ComSpec: 'wrong.exe' };

describe('Windows 命令准备', () => {
  it('裸命令只查合并后的绝对 PATH，按 PATHEXT 优先级匹配，显式路径按 cwd 解析', () => {
    for (const name of ['c:\\工作 空间\\tool.cmd', 'c:\\程序 目录\\tool.cmd', 'c:\\程序 目录\\tool.exe']) files.add(name);
    const spec = windowsCommand('tool', ['你好 世界', '', '--flag'], { env, cwd }, system);
    expect(spec.file).toBe(system + '\\cmd.exe');
    expect(spec.line).toBe('"C:\\Windows\\System32\\cmd.exe" /d /s /v:off /c ""C:\\程序 目录\\tool.cmd" "你好 世界" "" "--flag""');
    expect(windowsCommand('tool', [], { cwd, env: { ...env, pathext: '.EXE;.CMD' } }, system).file).toBe('C:\\程序 目录\\tool.exe');
    expect(windowsCommand('.\\tool.cmd', [], { cwd, env }, system).line).toContain('C:\\工作 空间\\tool.cmd');
    expect(() => windowsCommand('tool', [], { cwd, env: { ...env, PATH: undefined } }, system)).toThrowError(/找不到/);
  });

  it('合并覆盖与删除忽略大小写，保留空值，按名称排序并以双零结尾', () => {
    files.add('c:\\程序 目录\\env.exe');
    vi.stubEnv('cOsYeE_parent_TRIAL_flag', 'inherited');
    vi.stubEnv('COSYEE_TRıAL_X', 'inherited-unicode');
    try {
      const spec = windowsCommand('env.exe', [], { cwd, env: {
        ...env, 'COſYEE_TRIAL': 'override-unicode', CosYee_Hub_Trial: 'secret', W2_Key: 'old', w2_KEY: '新值=1', W2_EMPTY: '', W2_DROP: 'x', w2_drop: undefined,
      } }, system);
      const block = spec.environment.toString('utf16le');
      expect(block).not.toMatch(/COSYEE_parent_TRIAL_flag=/i);
      expect(block).not.toMatch(/COSYEE_HUB_TRIAL=/i);
      expect(block).toContain('COSYEE_TRıAL_X=inherited-unicode\0');
      expect(block).toContain('COſYEE_TRIAL=override-unicode\0');
      expect(block.endsWith('\0\0')).toBe(true);
      const selected = block.split('\0').filter(s => /^W2_(key|empty|drop)=/i.test(s));
      expect(selected).toEqual(['W2_EMPTY=', 'w2_KEY=新值=1']);
    } finally { vi.unstubAllEnvs(); }
  });

  it('拒绝不安全的批处理值、歧义路径和 NUL', () => {
    files.add('c:\\程序 目录\\probe.bat');
    files.add('c:\\a%b\\probe.cmd');
    const batch = (a: string) => windowsCommand('probe.bat', [a], { cwd, env }, system);
    for (const a of ['%', '!', '"', '^', '&', '|', '<', '>', '(', ')', '\r', '\n', '\0', '尾\\', 'x'.repeat(8192)]) {
      expect(() => batch(a)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
    expect(() => windowsCommand('C:\\a%b\\probe.cmd', [], { cwd, env }, system)).toThrowError(/安全/);
    expect(() => windowsCommand('C:probe.exe', [], { cwd, env }, system)).toThrowError(/无效/);
    expect(() => windowsCommand('x', [], { env: { 'bad=name': '1' } }, system)).toThrowError(/无效/);
  });
});
