import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, normalize } from 'node:path/posix';

const agent = '/usr/local/lib/cosyee/macGuest.py';
const check = '/usr/local/lib/cosyee/check-root';
const unit = 'cosyee-mac-guest.service';
const cmdline = 'root=LABEL=cloudimg-rootfs rootfstype=ext4 rootwait rw console=hvc0 ds=nocloud ' +
  'systemd.mask=ssh.socket systemd.mask=ssh.service';

// Noble unpacked 的根是整盘文件系统，不是分区。每次启动都复核，不能只看设备大小。
const preflight = `#!/bin/sh
set -eu
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
tr ' ' '\\n' < /proc/cmdline | grep -Fxq "cosyee.seed=$1"
printf '%s  %s\\n' "$2" '${agent}' | sha256sum -c -
for module in vsock vmw_vsock_virtio_transport virtiofs nf_tables; do
  modprobe "$module"
done
[ "$(findmnt -nro FSTYPE /)" = ext4 ]
dev=$(readlink -e "/dev/block/$(findmnt -nro MAJ:MIN /)")
[ -b "$dev" ]
[ "$(lsblk -dnro TYPE "$dev")" = disk ]
[ "$(blkid -s LABEL -o value "$dev")" = cloudimg-rootfs ]
target=17179869184
[ "$(blockdev --getsize64 "$dev")" = "$target" ]
filesystem_bytes() {
  info=$(tune2fs -l "$dev")
  count=$(printf '%s\\n' "$info" | awk '/^Block count:/ {print $3}')
  size=$(printf '%s\\n' "$info" | awk '/^Block size:/ {print $3}')
  [ "$count" -gt 0 ] && [ "$size" -gt 0 ] || return 1
  echo $((count * size))
}
bytes=$(filesystem_bytes)
if [ "$bytes" -lt "$target" ]; then
  resize2fs "$dev"
  bytes=$(filesystem_bytes)
fi
[ "$bytes" = "$target" ]
`;

function service(port: number, revision: string, sourceHash: string) {
  return `[Unit]
Description=Cosyee guest vsock transport
After=local-fs.target cloud-init.service

[Service]
Type=exec
ExecStartPre=${check} ${revision} ${sourceHash}
ExecStart=/usr/bin/python3 -I ${agent} ${port}
KillMode=control-group

[Install]
WantedBy=multi-user.target
`;
}

function file(path: string, permissions: string, content: string) {
  return { path, owner: 'root:root', permissions, encoding: 'b64', content: Buffer.from(content).toString('base64') };
}

async function publish(dir: string, name: string, content: string) {
  const path = join(dir, name);
  const tmp = join(dir, `.${name}-${randomUUID()}`);
  try {
    await writeFile(tmp, content, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path); // 不跟随旧文件的符号链接，也不原地改写硬链接。
    return path;
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

/** 调用方独占目录。instanceId 与持久盘绑定；更换引导配置时须重建盘或显式迁移实例。 */
export async function prepareMacCloud(privateDir: string, instanceId: string, port: number, guestSource: string) {
  if (!privateDir.startsWith('/') || privateDir === '/' || normalize(privateDir) !== privateDir ||
      privateDir.endsWith('/') || /[,\x00-\x1f]/.test(privateDir) || privateDir === homedir())
    throw new Error('NoCloud 私有目录无效');
  if (typeof instanceId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(instanceId) ||
      !Number.isInteger(port) || port < 1 || port >= 0xffffffff)
    throw new Error('NoCloud 实例或端口无效');
  if (typeof guestSource !== 'string' || !guestSource.trim() || guestSource.includes('\0') ||
      Buffer.byteLength(guestSource) > 1024 * 1024) throw new Error('缺少有效的虚拟机传输脚本');
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('无法确认 NoCloud 目录归属');
  await mkdir(privateDir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const dir = await lstat(privateDir);
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o777) !== 0o700 ||
      await realpath(privateDir) === await realpath(homedir()))
    throw new Error('NoCloud 目录必须由当前用户独占');

  // JSON 是 YAML 子集。只写入传入的客体源码，不插值宿主环境或读取登录态。
  const sourceHash = createHash('sha256').update(guestSource).digest('hex');
  const revision = createHash('sha256').update(JSON.stringify([
    'nocloud-v1', instanceId, sourceHash, preflight, service(port, '', ''), cmdline,
  ])).digest('hex');
  const config = {
    users: [], disable_root: true, ssh_pwauth: false, ssh_deletekeys: true, ssh_genkeytypes: [],
    ssh_publish_hostkeys: { enabled: false }, apt: { preserve_sources_list: true },
    allow_public_ssh_keys: false, package_update: false, package_upgrade: false,
    growpart: { mode: 'off' }, resize_rootfs: false,
    write_files: [file(agent, '0600', guestSource), file(check, '0700', preflight),
      file(`/etc/systemd/system/${unit}`, '0644', service(port, revision, sourceHash))],
    // 首次引导写入并启用；后续由 systemd 执行同一检查。就绪只认 V2 probe。
    runcmd: [['/bin/sh', '-ec', `systemctl daemon-reload && systemctl enable --now ${unit}`]],
  };
  const metaData = await publish(privateDir, 'meta-data', JSON.stringify({ 'instance-id': instanceId }) + '\n');
  const userData = await publish(privateDir, 'user-data', '#cloud-config\n' + JSON.stringify(config) + '\n');
  return { userData, metaData, cmdline: `${cmdline} cosyee.seed=${revision}` };
}
