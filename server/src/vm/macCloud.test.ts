import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { prepareMacCloud } from './macCloud.ts';

const fs = vi.hoisted(() => ({
  files: new Map<string, string>(), mode: 0o700, uid: 501, directory: true, fail: false,
}));
vi.mock('node:os', () => ({ homedir: () => '/Users/example' }));
vi.mock('node:fs/promises', () => ({
  mkdir: async (_: string, o: { mode: number }) => { assert.equal(o.mode, 0o700); },
  lstat: async () => ({ uid: fs.uid, mode: fs.mode, isDirectory: () => fs.directory }),
  realpath: async (path: string) => path,
  writeFile: async (path: string, data: string, options: unknown) => {
    assert.deepEqual(options, { mode: 0o600, flag: 'wx' });
    assert(!fs.files.has(path));
    fs.files.set(path, data);
  },
  rename: async (tmp: string, path: string) => {
    if (fs.fail) throw new Error('rename');
    fs.files.set(path, fs.files.get(tmp)!);
    fs.files.delete(tmp);
  },
  unlink: async (path: string) => { fs.files.delete(path); },
}));

const dir = '/private/vm data', source = '# guest\nprint("你好")\n';
function seed(id = 'vm-1', port = 7010, guest = source, path = dir) {
  vi.stubGlobal('process', Object.assign(Object.create(process), { getuid: () => 501 }));
  return prepareMacCloud(path, id, port, guest);
}
afterEach(() => {
  vi.unstubAllGlobals();
  fs.files.clear();
  Object.assign(fs, { mode: 0o700, uid: 501, directory: true, fail: false });
});

it('私有 NoCloud 文件仅部署传入脚本及本地检查，无登录凭据或下载', async () => {
  const { userData, metaData, cmdline } = await seed();
  assert.equal(userData, dir + '/user-data');
  assert.equal(metaData, dir + '/meta-data');
  assert.equal(fs.files.size, 2);
  assert.deepEqual(JSON.parse(fs.files.get(metaData)!), { 'instance-id': 'vm-1' });
  const text = fs.files.get(userData)!;
  assert(text.startsWith('#cloud-config\n'));
  const config = JSON.parse(text.slice(text.indexOf('\n')));
  assert.deepEqual(config.users, []);
  assert.equal(config.ssh_pwauth, false);
  assert.equal(config.allow_public_ssh_keys, false);
  assert.equal(config.growpart.mode, 'off');
  assert.equal(config.resize_rootfs, false);
  assert.match(cmdline, /^root=LABEL=cloudimg-rootfs rootfstype=ext4 .*ds=nocloud /);
  assert.match(cmdline, /systemd.mask=ssh.socket systemd.mask=ssh.service/);
  const [agent, check, unit] = config.write_files.map((item: { content: string; encoding: string }) => {
    assert.equal(item.encoding, 'b64');
    return Buffer.from(item.content, 'base64').toString();
  });
  assert.equal(agent, source);
  assert.match(unit, /ExecStartPre=.*check-root/);
  assert.match(unit, /ExecStart=\/usr\/bin\/python3 -I .*macGuest.py 7010\n/);
  assert(unit.includes(cmdline.split('cosyee.seed=')[1]));
  assert.match(check, /vsock vmw_vsock_virtio_transport virtiofs nf_tables/);
  assert.match(check, /findmnt -nro MAJ:MIN \//);
  assert.match(check, /lsblk .* = disk/);
  assert.match(check, /target=17179869184/);
  assert.match(check, /resize2fs "\$dev"\s+bytes=\$\(filesystem_bytes\)/);
  assert(check.endsWith('[ "$bytes" = "$target" ]\n'));
  assert.doesNotMatch(check + unit, /growpart|\/dev\/vda|curl|wget|apt-get/);
  assert.match(JSON.stringify(config.runcmd), /systemctl enable --now cosyee-mac-guest.service/);
});

it('重复生成内容稳定；变更端口或源码修订引导摘要而不替换实例 ID', async () => {
  const first = await seed();
  const bytes = [...fs.files.entries()];
  assert.deepEqual(await seed(), first);
  assert.deepEqual([...fs.files.entries()], bytes);
  assert.notEqual((await seed('vm-1', 7011)).cmdline, first.cmdline);
  assert.notEqual((await seed('vm-1', 7010, source + '# v2')).cmdline, first.cmdline);
  assert.equal(fs.files.get(first.metaData), bytes[0][1]);
  assert.notEqual((await seed('vm-2')).cmdline, first.cmdline);
});

it('拒绝非私有目录、链接、异常实例参数及 vfkit 逗号分隔歧义', async () => {
  for (const path of ['/', '/Users/example', '/vm,other', '/vm/../vm', 'relative'])
    await assert.rejects(seed('vm', 1, source, path));
  await assert.rejects(seed('vm\nkey: a'));
  await assert.rejects(seed('vm', 0));
  await assert.rejects(seed('vm', 0xffffffff));
  await assert.rejects(seed('vm', 1, ''));
  fs.mode = 0o755;
  await assert.rejects(seed());
  fs.mode = 0o700;
  fs.uid = 502;
  await assert.rejects(seed());
  fs.uid = 501;
  fs.directory = false;
  await assert.rejects(seed());
  assert.equal(fs.files.size, 0);
});

it('写入失败不返回启动计划并清除临时文件', async () => {
  fs.fail = true;
  await assert.rejects(seed(), /rename/);
  assert.equal(fs.files.size, 0);
});
