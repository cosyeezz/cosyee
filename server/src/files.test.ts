// 文件预览：路径解析（cwd 之内 / 之外 / .. / 符号链接 / junction 不限；设备名拒绝）、读取与解码、类型识别，
// 以及 /api/files/* 接口（含注入的 spawner：reveal / terminal 不会真的启动进程）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeFileText, hasReservedName, isInside, lexicalTarget, previewFile, resolveTarget, sniffMedia, TEXT_LIMIT } from './files.js';
import { attachmentDisposition } from './http.js';
import { encodeCwd } from './engine/shared/pathIds.js';
import { isRunnableFile, openFileCommand, openPath, openTerminal, revealCommand, revealFileCommand, revealPath, terminalCommands } from './reveal.js';
import { type RunningServer, startServer } from './server.js';

const isWin = process.platform === 'win32';
// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>';

let tmp: string;
let cwd: string;
let outside: string;
let prevClaude: string | undefined;
let prevHome: string | undefined;
let linkSkipped = false;
let junctionSkipped = false;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-files-')));
  prevClaude = process.env.CLAUDE_CONFIG_DIR;
  prevHome = process.env.COSYEE_HOME;
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
  process.env.COSYEE_HOME = path.join(tmp, 'home');
  cwd = path.join(tmp, 'my project'); // 带空格
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.mkdirSync(path.join(cwd, '文档 目录'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'export const a = 1;\nexport const b = 2;\n');
  fs.writeFileSync(path.join(cwd, 'README.md'), '# 标题\n\n正文\n');
  fs.writeFileSync(path.join(cwd, 'notes.txt'), 'plain\n');
  fs.writeFileSync(path.join(cwd, '文档 目录', '中文 文件.md'), '# 中文\n');
  fs.writeFileSync(path.join(cwd, 'gbk.txt'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a])); // GBK「中文」
  fs.writeFileSync(path.join(cwd, 'bom.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bom 文本')]));
  fs.writeFileSync(path.join(cwd, 'pic.png'), PNG);
  fs.writeFileSync(path.join(cwd, 'fake.png'), 'not really a png'); // 扩展名骗人
  fs.writeFileSync(path.join(cwd, 'vec.svg'), SVG);
  fs.writeFileSync(path.join(cwd, 'page.html'), '<!doctype html><script>alert(1)</script>');
  fs.writeFileSync(path.join(cwd, 'empty.bin'), Buffer.alloc(0));
  fs.writeFileSync(path.join(cwd, 'doc.pdf'), '%PDF-1.4\n%%EOF\n');
  fs.writeFileSync(path.join(cwd, 'bin.dat'), Buffer.from([1, 2, 0, 3, 4]));
  fs.writeFileSync(path.join(cwd, 'app.apk'), 'fake-apk');
  fs.writeFileSync(path.join(cwd, 'run.bat'), '@echo hi\n');
  fs.writeFileSync(path.join(cwd, 'a#b.md'), '# hash\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET');
  // 指向 cwd 之外的符号链接 / junction
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(cwd, 'link.txt'), 'file');
  } catch {
    linkSkipped = true; // Windows 没有开发者模式 / 管理员权限时建不了文件符号链接
  }
  try {
    fs.symlinkSync(outside, path.join(cwd, 'jump'), 'junction');
  } catch {
    junctionSkipped = true;
  }
});

afterAll(() => {
  if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevClaude;
  if (prevHome === undefined) delete process.env.COSYEE_HOME;
  else process.env.COSYEE_HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const status = async (p: Promise<unknown>): Promise<number> => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { status?: number }).status ?? 500;
  }
};

describe('路径授权', () => {
  it('cwd 之内：相对路径 / 绝对路径 / file:// 都可以', async () => {
    const abs = path.join(cwd, 'src', 'a.ts');
    expect((await previewFile(cwd, 'src/a.ts')).path).toBe(abs);
    expect((await previewFile(cwd, abs)).path).toBe(abs);
    expect((await previewFile(cwd, `file:///${abs.replace(/\\/g, '/').replace(/^\//, '')}`)).path).toBe(abs);
  });

  it('行号后缀 / #L 锚点带出 line，路径不含后缀', async () => {
    expect(await previewFile(cwd, 'src/a.ts:2')).toMatchObject({ path: path.join(cwd, 'src', 'a.ts'), line: 2 });
    expect(await previewFile(cwd, 'src/a.ts#L1')).toMatchObject({ line: 1 });
  });

  it('%20 / 中文解码；%23 属于文件名', async () => {
    expect((await previewFile(cwd, '%E6%96%87%E6%A1%A3%20%E7%9B%AE%E5%BD%95/%E4%B8%AD%E6%96%87%20%E6%96%87%E4%BB%B6.md')).kind).toBe('markdown');
    expect((await previewFile(cwd, 'a%23b.md')).name).toBe('a#b.md');
  });

  it('cwd 之外的绝对路径可以预览（文件 / 目录 / 盘符根）', async () => {
    expect(await previewFile(cwd, path.join(outside, 'secret.txt'))).toMatchObject({ kind: 'text', text: 'TOP SECRET' });
    expect((await previewFile(cwd, outside)).kind).toBe('directory');
    expect((await previewFile(cwd, path.parse(cwd).root)).kind).toBe('directory');
  });

  it('.. 相对路径按 cwd 解析到外面（相对 / 混合分隔符）', async () => {
    const want = path.join(outside, 'secret.txt');
    expect((await previewFile(cwd, '../outside/secret.txt')).path).toBe(want);
    expect((await previewFile(cwd, 'src/../../outside/secret.txt')).path).toBe(want);
    if (isWin) expect((await previewFile(cwd, '..\\outside\\secret.txt')).path).toBe(want);
  });

  it('isInside：前缀相同的兄弟目录不算在内', () => {
    expect(isInside(path.join(`${cwd}-evil`, 'x.txt'), cwd)).toBe(false);
    expect(isInside(path.join(cwd, 'x.txt'), cwd)).toBe(true);
    expect(isInside(cwd, cwd)).toBe(true);
  });

  it('符号链接指向 cwd 之外也能预览（文件）', async (ctx) => {
    if (linkSkipped) return ctx.skip();
    expect((await previewFile(cwd, 'link.txt')).text).toBe('TOP SECRET');
  });

  it('junction 指向 cwd 之外也能预览（目录，及其下的文件）', async (ctx) => {
    if (junctionSkipped) return ctx.skip();
    expect((await previewFile(cwd, 'jump')).kind).toBe('directory');
    expect((await previewFile(cwd, 'jump/secret.txt')).text).toBe('TOP SECRET');
  });

  it('不存在的文件 404；非本地路径 400', async () => {
    expect(await status(previewFile(cwd, 'nope.txt'))).toBe(404);
    expect(await status(previewFile(cwd, 'http://example.com/a'))).toBe(400);
    expect(await status(previewFile(cwd, 'javascript:alert(1)'))).toBe(400);
    expect(await status(previewFile(cwd, ''))).toBe(400);
    expect(await status(previewFile(cwd, undefined))).toBe(400);
  });

  it('UNC / 设备路径 / 保留名 / 备用数据流被拒绝', () => {
    for (const p of ['\\\\host\\share\\a.txt', '//host/share/a.txt', '\\\\.\\C:\\x', '\\\\?\\C:\\x']) {
      expect([400, 403], p).toContain((() => { try { lexicalTarget(cwd, p); return 200; } catch (e) { return (e as { status: number }).status; } })());
    }
    if (isWin) {
      for (const p of ['con', 'NUL.txt', 'src/com1', 'lpt1.log', 'aux ', 'src\\nul.']) {
        expect(() => lexicalTarget(cwd, p), p).toThrow(/设备名/);
      }
      expect(() => lexicalTarget(cwd, 'notes.txt:stream')).toThrow();
    }
    expect(hasReservedName('C:\\a\\CON')).toBe(true);
    expect(hasReservedName('C:\\a\\console.txt')).toBe(false);
    expect(hasReservedName('C:\\a\\com10.txt')).toBe(false);
  });

  it('resolveTarget 返回 realpath 与 stat', async () => {
    const t = await resolveTarget(cwd, 'src/a.ts');
    expect(t.real).toBe(path.join(cwd, 'src', 'a.ts'));
    expect(t.stat.isFile()).toBe(true);
  });
});

describe('读取与类型识别', () => {
  it('Markdown / 代码 / 纯文本', async () => {
    expect(await previewFile(cwd, 'README.md')).toMatchObject({ kind: 'markdown', encoding: 'UTF-8', name: 'README.md' });
    expect((await previewFile(cwd, 'README.md')).text).toContain('# 标题');
    expect(await previewFile(cwd, 'src/a.ts')).toMatchObject({ kind: 'code', language: 'typescript', size: 40 });
    expect(await previewFile(cwd, 'notes.txt')).toMatchObject({ kind: 'text', text: 'plain\n' });
  });

  it('UTF-8（含 BOM）与 GB18030 解码', async () => {
    const bom = await previewFile(cwd, 'bom.txt');
    expect(bom.text).toBe('bom 文本');
    expect(bom.encoding).toBe('UTF-8');
    const gbk = await previewFile(cwd, 'gbk.txt');
    expect(gbk.text).toBe('中文\n');
    expect(gbk.encoding).toContain('GB18030');
    expect(decodeFileText(Buffer.from('héllo 你好'))).toMatchObject({ text: 'héllo 你好', encoding: 'UTF-8' });
    expect(decodeFileText(Buffer.from([0xff, 0xfe, 0x41, 0x00]))).toMatchObject({ text: 'A', encoding: 'UTF-16LE' });
  });

  it('含 NUL 的二进制与 apk 等已知二进制扩展名 → unsupported + 原因', async () => {
    const r = await previewFile(cwd, 'bin.dat');
    expect(r.kind).toBe('unsupported');
    expect(r.reason).toBeTruthy();
    expect(r.text).toBeUndefined();
    const apk = await previewFile(cwd, 'app.apk');
    expect(apk.kind).toBe('unsupported');
    expect(apk.reason).toContain('请用本地应用打开');
  });

  it('图片按魔数识别（不信扩展名）；SVG 单独识别；PDF', async () => {
    expect(await previewFile(cwd, 'pic.png')).toMatchObject({ kind: 'image', mimeType: 'image/png' });
    expect(await previewFile(cwd, 'vec.svg')).toMatchObject({ kind: 'image', mimeType: 'image/svg+xml' });
    expect(await previewFile(cwd, 'doc.pdf')).toMatchObject({ kind: 'pdf', mimeType: 'application/pdf' });
    const fake = await previewFile(cwd, 'fake.png');
    expect(fake.kind).toBe('unsupported');
    expect(sniffMedia(PNG)).toEqual({ type: 'image/png', kind: 'image' });
    expect(sniffMedia(Buffer.from('hello'))).toBeNull();
  });

  it('视频按魔数识别（mp4/mov/mkv/webm/avi）并可预览', async () => {
    const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, ...Buffer.from('ftypisom'), 0x00, 0x00, 0x02, 0x00]);
    const mov = Buffer.from([0x00, 0x00, 0x00, 0x14, ...Buffer.from('ftypqt  '), 0x00, 0x00, 0x00, 0x00]);
    const mkv = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88, ...Buffer.from('matroska')]);
    const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, ...Buffer.from('webm')]);
    const avi = Buffer.from([...Buffer.from('RIFF'), 0x24, 0x00, 0x00, 0x00, ...Buffer.from('AVI ')]);

    expect(sniffMedia(mp4)).toEqual({ type: 'video/mp4', kind: 'video' });
    expect(sniffMedia(mov)).toEqual({ type: 'video/quicktime', kind: 'video' });
    expect(sniffMedia(mkv)).toEqual({ type: 'video/x-matroska', kind: 'video' });
    expect(sniffMedia(webm)).toEqual({ type: 'video/webm', kind: 'video' });
    expect(sniffMedia(avi)).toEqual({ type: 'video/x-msvideo', kind: 'video' });

    fs.writeFileSync(path.join(cwd, 'clip.mp4'), mp4);
    fs.writeFileSync(path.join(cwd, 'clip.mov'), mov);
    fs.writeFileSync(path.join(cwd, 'clip.mkv'), mkv);
    fs.writeFileSync(path.join(cwd, 'clip.webm'), webm);
    fs.writeFileSync(path.join(cwd, 'clip.avi'), avi);
    fs.writeFileSync(path.join(cwd, 'fake.mp4'), 'not a video');

    expect(await previewFile(cwd, 'clip.mp4')).toMatchObject({ kind: 'video', mimeType: 'video/mp4' });
    expect(await previewFile(cwd, 'clip.mov')).toMatchObject({ kind: 'video', mimeType: 'video/quicktime' });
    expect(await previewFile(cwd, 'clip.mkv')).toMatchObject({ kind: 'video', mimeType: 'video/x-matroska' });
    expect(await previewFile(cwd, 'clip.webm')).toMatchObject({ kind: 'video', mimeType: 'video/webm' });
    expect(await previewFile(cwd, 'clip.avi')).toMatchObject({ kind: 'video', mimeType: 'video/x-msvideo' });
    expect((await previewFile(cwd, 'fake.mp4')).kind).toBe('unsupported');
  });

  it('超过 2MB 的文本 → unsupported + 原因，不读内容', async () => {
    fs.writeFileSync(path.join(cwd, 'big.log'), Buffer.alloc(TEXT_LIMIT + 1, 0x61));
    const r = await previewFile(cwd, 'big.log');
    expect(r.kind).toBe('unsupported');
    expect(r.reason).toMatch(/2MB/);
    expect(r.size).toBe(TEXT_LIMIT + 1);
  });

  it('目录：kind = directory，带子项列表（目录在前）', async () => {
    const r = await previewFile(cwd, 'src');
    expect(r.kind).toBe('directory');
    expect(r.entries).toEqual([{ name: 'a.ts', isDir: false }]);
    const root = await previewFile(cwd, '.');
    expect(root.entries![0]).toMatchObject({ isDir: true });
    expect(root.entries!.some((e) => e.name === 'README.md')).toBe(true);
  });

  it('目录列表最多 500 项并标记 truncated', async () => {
    const d = path.join(cwd, 'many');
    fs.mkdirSync(d, { recursive: true });
    for (let i = 0; i < 510; i++) fs.writeFileSync(path.join(d, `f${i}.txt`), '');
    const r = await previewFile(cwd, 'many');
    expect(r.entries).toHaveLength(500);
    expect(r.truncated).toBe(true);
  });
});

describe('reveal / terminal 命令构造', () => {
  it('Windows reveal：explorer /select,"path"，verbatim 参数，路径用反斜杠，空格与中文原样', () => {
    const c = revealFileCommand('F:/我的 项目/中文 文件.md', 'win32');
    expect(c.cmd).toBe('explorer.exe');
    expect(c.args).toEqual(['/select,"F:\\我的 项目\\中文 文件.md"']);
    expect(c.opts?.windowsVerbatimArguments).toBe(true);
  });
  it('macOS reveal：open -R；Linux：xdg-open 父目录', () => {
    expect(revealFileCommand('/Users/a/b c/d.md', 'darwin')).toMatchObject({ cmd: 'open', args: ['-R', '/Users/a/b c/d.md'] });
    expect(revealFileCommand('/home/a/b c/d.md', 'linux')).toMatchObject({ cmd: 'xdg-open', args: ['/home/a/b c'] });
  });
  it('Windows 终端：wt.exe -d → cmd start → powershell；目录不进命令行', () => {
    const cs = terminalCommands('F:\\我的 项目', 'win32');
    expect(cs[0]).toMatchObject({ cmd: 'wt.exe', args: ['-d', 'F:\\我的 项目'] });
    expect(cs[1]).toMatchObject({ cmd: 'cmd.exe', args: ['/c', 'start', '', 'cmd.exe'], opts: { cwd: 'F:\\我的 项目' } });
    expect(cs[2]!.cmd).toBe('powershell.exe');
    expect(cs[2]!.args.join(' ')).not.toContain('我的');
    expect(cs[2]!.opts?.env?.COSYEE_TERMINAL_CWD).toBe('F:\\我的 项目');
  });
  it('Windows 目录含 ; 或以反斜杠结尾时跳过 wt', () => {
    expect(terminalCommands('F:\\a;b', 'win32')[0]!.cmd).toBe('cmd.exe');
    expect(terminalCommands('F:\\', 'win32')[0]!.cmd).toBe('cmd.exe');
  });
  it('macOS：open -a Terminal <dir>；Linux：按常见终端依次尝试', () => {
    expect(terminalCommands('/Users/a/b c', 'darwin')).toEqual([{ cmd: 'open', args: ['-a', 'Terminal', '/Users/a/b c'] }]);
    expect(terminalCommands('/home/a', 'linux').map((c) => c.cmd)).toEqual(['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'xterm']);
  });
  it('revealPath / openTerminal 走注入的 spawner；不存在的路径不会 spawn', async () => {
    const calls: string[][] = [];
    const sp = (c: string, a: string[]) => calls.push([c, ...a]);
    expect(revealPath(path.join(cwd, 'nope'), sp)).toBe(false);
    expect(await openTerminal(path.join(cwd, 'nope'), sp)).toBe(false);
    expect(calls).toEqual([]);
    expect(revealPath(path.join(cwd, 'README.md'), sp, 'linux')).toBe(true);
    expect(calls).toEqual([['xdg-open', cwd.split(path.sep).join('/')]]);
  });
  it('终端：前一个候选启动失败（返回 false）就试下一个', async () => {
    const tried: string[] = [];
    const ok = await openTerminal(cwd, (c) => { tried.push(c); return c !== 'wt.exe' && c !== 'x-terminal-emulator'; });
    expect(ok).toBe(true);
    expect(tried).toHaveLength(2);
    const none = await openTerminal(cwd, () => Promise.resolve(false));
    expect(none).toBe(false);
  });

  it('openFileCommand：各平台命令构造（Windows 规范化反斜杠 + verbatim 引号）', () => {
    const w = openFileCommand('F:/我的 项目/a, b.apk', 'win32');
    expect(w).toEqual({
      cmd: 'explorer.exe',
      args: ['"F:\\我的 项目\\a, b.apk"'],
      opts: { windowsVerbatimArguments: true },
    });
    expect(openFileCommand('/Users/a/b c/d.pdf', 'darwin')).toEqual({ cmd: 'open', args: ['/Users/a/b c/d.pdf'] });
    expect(openFileCommand('/home/a/b c/d.pdf', 'linux')).toEqual({ cmd: 'xdg-open', args: ['/home/a/b c/d.pdf'] });
  });

  it('isRunnableFile：识别脚本 / 可执行扩展名 / 末尾点空格 / 大写 / 无扩展名可执行位 / .app 目录；放行 apk/html/txt', () => {
    const fileStat = { isFile: () => true, mode: 0o100644 };
    const execStat = { isFile: () => true, mode: 0o100755 };
    const dirStat = { isFile: () => false, mode: 0o040755 };
    for (const p of ['a.bat', 'a.js', 'a.lnk', 'a.BAT', 'a.JS', 'evil.bat. ', 'evil.cmd .']) {
      expect(isRunnableFile(p, fileStat, 'win32'), p).toBe(true);
      expect(isRunnableFile(p, fileStat, 'linux'), p).toBe(true);
    }
    // 目录：只有 macOS 的 .app 这类包算；别处只是普通目录
    expect(isRunnableFile('/tmp/My.app', dirStat, 'darwin')).toBe(true);
    expect(isRunnableFile('/tmp/next.js', dirStat, 'linux')).toBe(false);
    expect(isRunnableFile('C:\tmp\next.js', dirStat, 'win32')).toBe(false);
    // 非 win32：无扩展名且带可执行位的普通文件算可执行；win32 不看 POSIX 权限位；目录不算
    expect(isRunnableFile('/tmp/tool', execStat, 'linux')).toBe(true);
    expect(isRunnableFile('/tmp/tool', execStat, 'darwin')).toBe(true);
    expect(isRunnableFile('/tmp/tool', fileStat, 'linux')).toBe(false);
    expect(isRunnableFile('/tmp/tool', dirStat, 'linux')).toBe(false);
    expect(isRunnableFile('C:\\tmp\\tool', execStat, 'win32')).toBe(false);
    // 普通文档 / 安装包 / 网页必须不在名单内
    for (const p of ['app.apk', 'index.html', 'notes.txt', 'doc.pdf', 'a.ts', 'a.zip', 'a.docx', 'pic.png']) {
      expect(isRunnableFile(p, fileStat, 'win32'), p).toBe(false);
      expect(isRunnableFile(p, execStat, 'linux'), p).toBe(false);
    }
  });

  it('openPath：missing / failed 返回正确状态', async () => {
    const missing = await openPath(path.join(cwd, 'nope.txt'), path.join(cwd, 'nope.txt'), () => true);
    expect(missing).toBe('missing');
    const readme = path.join(cwd, 'README.md');
    expect(await openPath(readme, readme, () => false, 'linux')).toBe('failed');
    expect(await openPath(readme, readme, () => Promise.reject(new Error('boom')), 'linux')).toBe('failed');
  });

  it('openPath：Windows 上没有默认打开程序时返回 noHandler 且不 spawn（不弹「选择打开方式」）', async () => {
    const apk = path.join(cwd, 'app.apk');
    const calls: string[][] = [];
    const spawner = (...a: unknown[]) => { calls.push(a as string[]); return true; };
    expect(await openPath(apk, apk, spawner, 'win32', () => false)).toBe('noHandler');
    expect(calls).toEqual([]);
    // 有默认程序 / 查不出来：照常打开
    expect(await openPath(apk, apk, spawner, 'win32', () => true)).toBe('opened');
    expect(await openPath(apk, apk, spawner, 'win32', () => undefined)).toBe('opened');
    // Linux / macOS 不查关联，行为不变
    expect(await openPath(apk, apk, spawner, 'linux', () => false)).toBe('opened');
    // 目录和可执行文件也不查关联：目录始终能打开，脚本仍只 reveal
    expect(await openPath(path.join(cwd, 'src'), path.join(cwd, 'src'), spawner, 'win32', () => false)).toBe('opened');
    const bat = path.join(cwd, 'run.bat');
    expect(await openPath(bat, bat, spawner, 'win32', () => false)).toBe('revealed');
  });
});

describe('/api/files/* 接口', () => {
  const SID = '4f3c2b1a-0000-4000-8000-000000000001';
  let srv: RunningServer;
  let base: string;
  let calls: { cmd: string; args: string[]; opts?: unknown }[];
  const prev = (rel: string, session = SID) => fetch(`${base}/api/files/preview?session=${session}&path=${encodeURIComponent(rel)}`);
  const raw = (rel: string) => fetch(`${base}/api/files/raw?session=${SID}&path=${encodeURIComponent(rel)}`);
  const dl = (rel: string, session = SID, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/files/download?session=${session}&path=${encodeURIComponent(rel)}`, { headers });
  const post = (route: 'reveal' | 'terminal' | 'open', body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/files/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  beforeAll(async () => {
    const dir = path.join(tmp, 'claude', 'projects', encodeCwd(cwd));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SID}.jsonl`), JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: 'hi' } }) + '\n');
    calls = [];
    srv = await startServer({
      port: 0,
      webDist: null,
      stateFile: path.join(tmp, 'state.json'),
      spawner: (cmd, args, opts) => calls.push({ cmd, args, opts }),
      // 不真的跑 cmd /c assoc；默认按「有默认程序」处理，noHandler 单独用例覆盖
      assocProbe: () => true,
    });
    base = `http://127.0.0.1:${srv.port}`;
  });
  afterAll(async () => {
    await srv.stop();
  });

  it('preview：cwd 由会话记录解析；返回结构化结果', async () => {
    const r = await prev('src/a.ts:2');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ name: 'a.ts', path: path.join(cwd, 'src', 'a.ts'), kind: 'code', language: 'typescript', line: 2 });
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it('preview：cwd 之外 / .. 也能看；会话 id 不合法 400；未知会话 404', async () => {
    expect((await prev(path.join(outside, 'secret.txt'))).status).toBe(200);
    expect((await prev('../outside/secret.txt')).status).toBe(200);
    expect((await prev('src/a.ts', '../x')).status).toBe(400);
    expect((await prev('src/a.ts', '4f3c2b1a-0000-4000-8000-0000000000ff')).status).toBe(404);
    expect((await fetch(`${base}/api/files/preview?path=a.ts`)).status).toBe(400);
  });

  it('preview：客户端 cwd 只在是已打开的工作空间时才兜底（未知会话）', async () => {
    const other = '4f3c2b1a-0000-4000-8000-0000000000aa';
    const u = (c: string) => `${base}/api/files/preview?session=${other}&cwd=${encodeURIComponent(c)}&path=README.md`;
    expect((await fetch(u(cwd))).status).toBe(404); // 还不是工作空间
    srv.workspaces.add(cwd);
    expect((await fetch(u(cwd))).status).toBe(200);
    expect((await fetch(u(outside))).status).toBe(404); // 不是工作空间：不能借此把 cwd 指到别处
  });

  it('cwd 之外：会话里没提到过的文件 / 目录也能预览、取原图、在文件管理器中选中', async () => {
    const shots = path.join(tmp, 'shots');
    fs.mkdirSync(shots, { recursive: true });
    const shot = path.join(shots, 'shot.png');
    fs.writeFileSync(shot, PNG);

    const r = await prev(shot);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ kind: 'image', mimeType: 'image/png', path: shot });
    const img = await raw(shot);
    expect(img.status).toBe(200);
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await prev(shots)).status).toBe(200);
    calls.length = 0;
    expect((await post('reveal', { session: SID, path: shot })).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it('raw：图片带正确 content-type 与 nosniff；SVG 带沙箱 CSP；文本 404', async () => {
    const png = await raw('pic.png');
    expect(png.status).toBe(200);
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(png.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await png.arrayBuffer()).equals(PNG)).toBe(true);
    const svg = await raw('vec.svg');
    expect(svg.headers.get('content-type')).toBe('image/svg+xml');
    expect(svg.headers.get('content-security-policy')).toContain('sandbox');
    await svg.arrayBuffer();
    expect((await raw('doc.pdf')).headers.get('content-type')).toBe('application/pdf');
    expect((await raw('notes.txt')).status).toBe(404);
    expect((await raw('fake.png')).status).toBe(404);
    expect((await raw(path.join(outside, 'secret.txt'))).status).toBe(404); // cwd 外的文本同样不走 raw
  });

  it('attachmentDisposition：中文 / 引号 / 反斜杠 / 换行 / RFC5987 符号 / 孤立代理项安全编码', () => {
    const cn = attachmentDisposition('中文 文件.md');
    expect(cn).toBe(`attachment; filename="__ __.md"; filename*=UTF-8''${encodeURIComponent('中文 文件.md')}`);
    const special = attachmentDisposition(`a"b\\c%d'()*!.txt`);
    expect(special).toContain('filename="a_b_c_d\'()*!.txt"');
    expect(special).toContain("filename*=UTF-8''a%22b%5Cc%25d%27%28%29%2A!.txt");
    const crlf = attachmentDisposition('a\r\nX-Evil: 1.txt');
    expect(crlf).not.toMatch(/[\r\n]/);
    expect(crlf).toContain('filename="a__X-Evil: 1.txt"');
    // 孤立高/低代理项不抛错；合法代理对正常编码
    const loneHigh = attachmentDisposition('bad\uD800name.txt');
    const loneLow = attachmentDisposition('bad\uDC00name.txt');
    expect(loneHigh).toContain("filename*=UTF-8''bad%EF%BF%BDname.txt");
    expect(loneLow).toContain("filename*=UTF-8''bad%EF%BF%BDname.txt");
    expect(attachmentDisposition('😀.txt')).toContain("filename*=UTF-8''%F0%9F%98%80.txt");
  });

  it('download：字节一致、安全响应头、中文名、空文件、html/svg 也强制 octet-stream、支持 >20MB 与远程连接', async () => {
    // 常规二进制文件与所有安全响应头
    const png = await dl('pic.png');
    expect(png.status).toBe(200);
    expect(png.headers.get('content-type')).toBe('application/octet-stream');
    expect(png.headers.get('content-length')).toBe(String(PNG.length));
    expect(png.headers.get('content-disposition')).toBe(attachmentDisposition('pic.png'));
    expect(png.headers.get('x-content-type-options')).toBe('nosniff');
    expect(png.headers.get('cache-control')).toBe('private, no-store');
    expect(png.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
    expect(Buffer.from(await png.arrayBuffer()).equals(PNG)).toBe(true);

    // 中文文件名
    const zh = await dl('文档 目录/中文 文件.md');
    expect(zh.status).toBe(200);
    expect(zh.headers.get('content-disposition')).toBe(attachmentDisposition('中文 文件.md'));
    expect(await zh.text()).toBe('# 中文\n');

    // 空文件
    const empty = await dl('empty.bin');
    expect(empty.status).toBe(200);
    expect(empty.headers.get('content-length')).toBe('0');
    expect((await empty.arrayBuffer()).byteLength).toBe(0);

    // html / svg 绝不以可渲染类型返回
    const html = await dl('page.html');
    expect(html.status).toBe(200);
    expect(html.headers.get('content-type')).toBe('application/octet-stream');
    expect(await html.text()).toBe('<!doctype html><script>alert(1)</script>');
    const svg = await dl('vec.svg');
    expect(svg.status).toBe(200);
    expect(svg.headers.get('content-type')).toBe('application/octet-stream');
    expect(await svg.text()).toBe(SVG);

    // 超过 20MB 的文件能完整下载
    const bigPath = path.join(cwd, 'over20m.bin');
    const bigSize = 21 * 1024 * 1024 + 123;
    const bigBuf = Buffer.alloc(bigSize, 0x5a);
    bigBuf[0] = 0x11;
    bigBuf[bigSize - 1] = 0x22;
    fs.writeFileSync(bigPath, bigBuf);
    try {
      const bigRes = await dl('over20m.bin');
      expect(bigRes.status).toBe(200);
      expect(bigRes.headers.get('content-length')).toBe(String(bigSize));
      const got = Buffer.from(await bigRes.arrayBuffer());
      expect(got.length).toBe(bigSize);
      expect(got[0]).toBe(0x11);
      expect(got[bigSize - 1]).toBe(0x22);
    } finally {
      fs.rmSync(bigPath, { force: true });
    }

    // cwd 外文件可下载；带 x-forwarded-for 远程头也允许
    const shot = path.join(tmp, 'shots', 'shot.png');
    const remoteRes = await dl(shot, SID, { 'x-forwarded-for': '100.1.2.3' });
    expect(remoteRes.status).toBe(200);
    expect(remoteRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await remoteRes.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it('download：目录 400、cwd 外可下载、不存在 404、会话 id 不合法 400', async () => {
    expect((await dl('src')).status).toBe(400);
    expect(await (await dl(path.join(outside, 'secret.txt'))).text()).toBe('TOP SECRET');
    expect(await (await dl('../outside/secret.txt')).text()).toBe('TOP SECRET');
    expect((await dl('nope.txt')).status).toBe(404);
    expect((await dl('README.md', '../x')).status).toBe(400);
    expect((await fetch(`${base}/api/files/download?path=README.md`)).status).toBe(400);
  });

  it('reveal：文件 → 选中；经注入的 spawner，不启动真实进程', async () => {
    calls.length = 0;
    const abs = path.join(cwd, '文档 目录', '中文 文件.md');
    const r = await post('reveal', { session: SID, path: abs });
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(1);
    const want = revealFileCommand(abs);
    expect(calls[0]).toMatchObject({ cmd: want.cmd, args: want.args });
    if (isWin) {
      expect(calls[0]!.args).toEqual([`/select,"${abs}"`]);
      expect((calls[0]!.opts as { windowsVerbatimArguments: boolean }).windowsVerbatimArguments).toBe(true);
    }
  });

  it('terminal：文件用它所在目录，目录用自身；cwd 外也可；不存在 404 且不 spawn', async () => {
    calls.length = 0;
    expect((await post('terminal', { session: SID, path: 'src/a.ts' })).status).toBe(200);
    const want = terminalCommands(path.join(cwd, 'src'))[0]!;
    expect(calls[0]).toMatchObject({ cmd: want.cmd, args: want.args });
    calls.length = 0;
    expect((await post('terminal', { session: SID, path: 'src' })).status).toBe(200);
    expect(calls[0]!.args).toEqual(want.args);
    calls.length = 0;
    expect((await post('terminal', { session: SID, path: outside })).status).toBe(200);
    expect(calls[0]!.args).toEqual(terminalCommands(outside)[0]!.args);
    calls.length = 0;
    expect((await post('reveal', { session: SID, path: 'nope.txt' })).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('reveal / terminal / open：会话 id 不合法 400', async () => {
    expect((await post('reveal', { session: '../x', path: 'a' })).status).toBe(400);
    expect((await post('terminal', { path: 'a' })).status).toBe(400);
    expect((await post('open', { session: '../x', path: 'a' })).status).toBe(400);
    expect((await post('open', { path: 'a' })).status).toBe(400);
  });

  it('open：普通文件默认打开（revealed:false）、脚本只 reveal（revealed:true）、目录用 revealCommand', async () => {
    // 普通文件（.apk）
    calls.length = 0;
    const apk = path.join(cwd, 'app.apk');
    const r1 = await post('open', { session: SID, path: 'app.apk' });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ ok: true, revealed: false });
    expect(calls).toHaveLength(1);
    const wantApk = openFileCommand(apk);
    expect(calls[0]).toMatchObject({ cmd: wantApk.cmd, args: wantApk.args });

    // 脚本（.bat）：改为在文件管理器中选中
    calls.length = 0;
    const bat = path.join(cwd, 'run.bat');
    const r2 = await post('open', { session: SID, path: 'run.bat' });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, revealed: true });
    expect(calls).toHaveLength(1);
    const wantBat = revealFileCommand(bat);
    expect(calls[0]).toMatchObject({ cmd: wantBat.cmd, args: wantBat.args });

    // 目录：用 revealCommand 打开
    calls.length = 0;
    const srcDir = path.join(cwd, 'src');
    const r3 = await post('open', { session: SID, path: 'src' });
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({ ok: true, revealed: false });
    expect(calls).toHaveLength(1);
    const wantDir = revealCommand(srcDir);
    expect(calls[0]).toMatchObject({ cmd: wantDir.cmd, args: wantDir.args });
  });

  // 拦截只在 Windows 上生效（reveal.ts 的 openPath 按 process.platform 判断），其它系统跳过
  it.skipIf(process.platform !== 'win32')('open：Windows 没有默认程序时返回 noHandler，不 spawn', async () => {
    // 单独起一个服务，探针固定返回 false
    const srv2 = await startServer({
      port: 0,
      webDist: null,
      stateFile: path.join(tmp, 'nohandler', 'state.json'), // 账号库与 state 同目录，两个服务不能共用
      spawner: (cmd, args, opts) => calls.push({ cmd, args, opts }),
      assocProbe: () => false,
    });
    const base2 = `http://127.0.0.1:${srv2.port}`;
    calls.length = 0;
    const r = await fetch(`${base2}/api/files/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: SID, path: 'app.apk' }),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, revealed: false, noHandler: true });
    expect(calls).toEqual([]);
    await srv2.stop();
  });

  it('open：不存在 404 且不 spawn；cwd 外文件可打开；远程连接 403', async () => {
    calls.length = 0;
    expect((await post('open', { session: SID, path: 'nope.txt' })).status).toBe(404);
    expect((await post('open', { session: SID, path: 'app.apk' }, { 'x-forwarded-for': '100.1.2.3' })).status).toBe(403);
    expect((await post('open', { session: SID, path: 'app.apk' }, { 'tailscale-user-login': 'alice@example.com' })).status).toBe(403);
    expect(calls).toEqual([]);

    // cwd 外文件（shots/shot.png 由前面的测试创建）
    const shot = path.join(tmp, 'shots', 'shot.png');
    const r = await post('open', { session: SID, path: shot });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, revealed: false });
    expect(calls).toHaveLength(1);
    const wantShot = openFileCommand(shot);
    expect(calls[0]).toMatchObject({ cmd: wantShot.cmd, args: wantShot.args });
  });

  it('bootstrap：本机回环连接 remote=false', async () => {
    expect(await (await fetch(`${base}/api/bootstrap`)).json()).toMatchObject({ remote: false });
  });

  // 网页版选择窗口（远程连接时代替系统对话框）
  const browse = (p?: string) => fetch(`${base}/api/browse${p === undefined ? '' : `?path=${encodeURIComponent(p)}`}`);
  const postJson = (route: string, body: unknown) =>
    fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('workspaces/open：打开现存文件夹并设为当前；文件 / 不存在 / 相对路径被拒绝', async () => {
    const r = await postJson('/api/workspaces/open', { path: cwd });
    expect(r.status).toBe(200);
    expect((await r.json()).workspace.path).toBe(cwd);
    expect(srv.workspaces.list().current).toBe(cwd);
    expect((await postJson('/api/workspaces/open', { path: path.join(cwd, 'README.md') })).status).toBe(400);
    expect((await postJson('/api/workspaces/open', { path: path.join(cwd, 'nope') })).status).toBe(404);
    expect((await postJson('/api/workspaces/open', { path: 'src' })).status).toBe(400);
  });

  it('browse：默认从当前工作空间开始；目录在前；带上一级与根', async () => {
    const r = await browse();
    expect(r.status).toBe(200);
    const d = await r.json();
    expect(d.path).toBe(cwd);
    expect(d.parent).toBe(path.dirname(cwd));
    expect(d.roots.length).toBeGreaterThan(0);
    const firstFile = d.entries.findIndex((e: { isDir: boolean }) => !e.isDir);
    expect(d.entries.slice(0, firstFile).every((e: { isDir: boolean }) => e.isDir)).toBe(true);
    expect(d.entries.slice(firstFile).every((e: { isDir: boolean }) => !e.isDir)).toBe(true);
    expect(d.entries).toContainEqual({ name: '文档 目录', isDir: true });
    expect(d.entries).toContainEqual({ name: 'README.md', isDir: false });
    if (!junctionSkipped) expect(d.entries).toContainEqual({ name: 'jump', isDir: true }); // 跟随联接
  });

  it('browse：可浏览工作空间之外；根上 parent 为 null；文件 / 不存在 404，相对路径 400', async () => {
    const o = await (await browse(outside)).json();
    expect(o.entries).toEqual([{ name: 'secret.txt', isDir: false }]);
    const root = await (await browse(path.parse(cwd).root)).json();
    expect(root.parent).toBeNull();
    expect((await browse(path.join(cwd, 'README.md'))).status).toBe(404);
    expect((await browse(path.join(cwd, 'nope'))).status).toBe(404);
    expect((await browse('src')).status).toBe(400);
  });

  it('pick/paths：判断文件 / 文件夹、去重并发预览令牌；不存在 404，相对路径 400', async () => {
    const md = path.join(cwd, 'README.md');
    const r = await postJson('/api/pick/paths', { paths: [md, path.join(cwd, 'src'), md, path.join(cwd, 'pic.png')] });
    expect(r.status).toBe(200);
    const { items, supportsMixed } = await r.json();
    expect(supportsMixed).toBe(true);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ path: md, kind: 'file', isImage: false });
    expect(items[0].previewToken).toEqual(expect.any(String));
    expect(items[1]).toMatchObject({ path: path.join(cwd, 'src'), kind: 'folder' });
    expect(items[2]).toMatchObject({ kind: 'file', isImage: true });
    expect((await postJson('/api/pick/paths', { paths: [path.join(cwd, 'nope')] })).status).toBe(404);
    expect((await postJson('/api/pick/paths', { paths: ['a.txt'] })).status).toBe(400);
    expect((await postJson('/api/pick/paths', { paths: 'x' })).status).toBe(400);
  });
});
