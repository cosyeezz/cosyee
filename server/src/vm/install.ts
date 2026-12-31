import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { satisfies, valid } from 'semver';
import { fault, type GuestInstall, type VmHost } from '../engine/contract.ts';

const FILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function checkInstall(spec: GuestInstall) {
  const invalid = () => fault('INVALID_ARGUMENT', '无效的虚拟机 CLI 安装描述');
  if (!spec || typeof spec !== 'object' || typeof spec.bin !== 'string' || typeof spec.version !== 'string'
    || !spec.version || !FILE.test(spec.bin)) throw invalid();
  if (spec.kind === 'npm') {
    if (typeof spec.package !== 'string'
      || !/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/.test(spec.package)
      || !valid(spec.version)) throw invalid();
    if (spec.node !== undefined && (typeof spec.node !== 'string' || !satisfies('24.24.0', spec.node)))
      throw fault('ENGINE_UNAVAILABLE', '虚拟机 Node 版本不满足 CLI 要求');
  } else if (spec.kind === 'archive') {
    if (typeof spec.url !== 'string') throw invalid();
    if (spec.member !== undefined && (typeof spec.member !== 'string' || !FILE.test(spec.member))) throw invalid();
    if (spec.preunpack !== undefined && spec.preunpack !== 'kiro-runtime') throw invalid();
    const url = URL.parse(spec.url);
    if (!url || url.protocol !== 'https:' || url.username || url.password) throw invalid();
    const has256 = spec.sha256 !== undefined;
    const has512 = spec.sha512 !== undefined;
    if (has256 === has512) throw invalid();
    if (has256) {
      if (typeof spec.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(spec.sha256)) throw invalid();
    } else {
      if (typeof spec.sha512 !== 'string' || !/^[a-f0-9]{128}$/.test(spec.sha512)) throw invalid();
    }
  } else throw invalid();
}

function parseNet(net: string): { mode: 'netns' | 'nsenter'; target: string } {
  if (typeof net !== 'string' || net.split('/').some(part => part === '.' || part === '..')) {
    throw fault('EGRESS_BLOCKED', '无效的虚拟机安装网络命名空间');
  }
  const named = /^\/run\/netns\/([a-zA-Z0-9_][a-zA-Z0-9_.-]*)$/.exec(net);
  if (named) return { mode: 'netns', target: named[1] };
  if (/^\/proc\/[1-9]\d*\/ns\/net$/.test(net)) return { mode: 'nsenter', target: net };
  throw fault('EGRESS_BLOCKED', '无效的虚拟机安装网络命名空间');
}

// No account mounts or login environment during installation. Never run package scripts as root.
const install = (version: string) => String.raw`
set -euo pipefail
stage=/opt/engine/stage.$0
mkdir -m 700 "$stage"
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 130' TERM INT HUP
echo $$ > "$stage/pid"
prefix=$1
bin=$2
kind=$3
net_mode=$4
net_target=$5
exec 9>/opt/engine/install.lock
flock 9
test ! -x "$prefix/bin/$bin" || exit 0
mkdir "$stage/cli" "$stage/home"
chown 65534:65534 "$stage/cli" "$stage/home"
chmod 711 "$stage"
as_user() {
  setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs env -i HOME="$stage/home" PATH=/usr/local/bin:/usr/bin:/bin "$@"
}
as_net_user() {
  if test "$net_mode" = vm; then
    as_user "$@"
  elif test "$net_mode" = netns; then
    ip netns exec "$net_target" setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs env -i HOME="$stage/home" PATH=/usr/local/bin:/usr/bin:/bin "$@"
  elif test "$net_mode" = nsenter; then
    nsenter --net="$net_target" -- setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs env -i HOME="$stage/home" PATH=/usr/local/bin:/usr/bin:/bin "$@"
  else
    exit 1
  fi
}
if test "$kind" = npm; then
  preunpack=""
  as_net_user npm install --prefix "$stage/cli" --global --ignore-scripts --no-audit --no-fund -- "$6" || exit 41
else
  as_net_user curl -qfsSL --proto '=https' --proto-redir '=https' --max-filesize 536870912 --speed-limit 1024 --speed-time 60 --max-time 720 -o "$stage/home/archive" -- "$6" || exit 41
  if test "$7" = sha512; then
    echo "$8  $stage/home/archive" | sha512sum -c --status || exit 42
  elif test "$7" = sha256; then
    echo "$8  $stage/home/archive" | sha256sum -c --status || exit 42
  else
    exit 1
  fi
  shift 8
  member=""
  preunpack=""
  test $# -lt 1 || member=$1
  test $# -lt 2 || preunpack=$2
  as_user python3 -I - "$stage/home/archive" "$stage/cli" "$bin" "$member" <<'PY'
import pathlib, sys, tarfile, shutil
src, dest, name, member = sys.argv[1:5]
member = member or name
out = pathlib.Path(dest) / "bin" / name
out.parent.mkdir()
with tarfile.open(src, "r:*") as tar:
    items = [m for m in tar if m.isfile() and pathlib.PurePosixPath(m.name).name == member]
    if len(items) != 1 or items[0].size > 1024**3:
        raise ValueError()
    with out.open("xb") as f:
        shutil.copyfileobj(tar.extractfile(items[0]), f)
out.chmod(0o755)
PY
fi
test -x "$stage/cli/bin/$bin"
case "$(realpath -e "$stage/cli/bin/$bin")" in "$stage/cli/"*) ;; *) exit 1 ;; esac
if test "$preunpack" = kiro-runtime; then
  mkdir "$stage/cli/runtime"
  chown 65534:65534 "$stage/cli/runtime"
  # 离线预解包 KAS 运行时到只读 /cli/runtime，避免沙箱 256m tmpfs 溢出并跨账号复用。
  unshare -n -- setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs env -i HOME="$stage/home" PATH=/usr/local/bin:/usr/bin:/bin KIRO_RUNTIME_DIR="$stage/cli/runtime" python3 -I - "$stage/cli/bin/$bin" "$stage/cli/runtime" <<'PY'
import json, os, pathlib, select, subprocess, sys, time
bin_path, runtime_dir = sys.argv[1], sys.argv[2]
p = subprocess.Popen(
    [bin_path, "acp", "--agent-engine", "v3", "--auth-method", "client"],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
)
req = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                  "params": {"protocolVersion": 1, "clientCapabilities": {}}}) + "\n"
p.stdin.write(req.encode())
p.stdin.flush()
deadline = time.monotonic() + 180
buf = b""
ok = False
while time.monotonic() < deadline:
    r, _, _ = select.select([p.stdout], [], [], 1.0)
    if r:
        chunk = os.read(p.stdout.fileno(), 65536)
        if not chunk:
            break
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            try:
                msg = json.loads(line)
                if msg.get("id") == 1 and "result" in msg:
                    ok = True
                    break
            except Exception:
                pass
        if ok:
            break
    elif p.poll() is not None:
        break
p.terminate()
try:
    p.wait(timeout=5)
except subprocess.TimeoutExpired:
    p.kill()
    p.wait()
if not ok or not any(pathlib.Path(runtime_dir).iterdir()):
    sys.stderr.write(p.stderr.read().decode(errors="replace")[:2000])
    sys.exit(1)
PY
  chmod -R a+rX,go-w "$stage/cli/runtime"
fi
# 不跟随安装包里可能存在的同名链接。
printf '%s' '${Buffer.from(version).toString('base64')}' | base64 -d > "$stage/version"
mv -T "$stage/version" "$stage/cli/.cosyee-version"
mv -T "$stage/cli" "$prefix"
`;

export function cliRoot(spec: GuestInstall) {
  checkInstall(spec);
  return '/opt/engine/cli-' + digest(JSON.stringify(spec));
}

export async function checkCli(vm: VmHost, spec: GuestInstall, signal?: AbortSignal) {
  const target = cliRoot(spec);
  const result = await vm.exec(['bash', '-ec', `
if test -x "$1/bin/$2"; then echo "$1"; exit; fi
best=''
for dir in /opt/engine/cli-*; do
  [[ $dir =~ ^/opt/engine/cli-[a-f0-9]{64}$ ]] || continue
  if test -x "$dir/bin/$2" && { test -z "$best" || test "$dir" -nt "$best"; }; then best=$dir; fi
done
echo "$best"
if test -n "$best"; then
  file="$best/.cosyee-version"
  if test -f "$file" && ! test -L "$file"; then head -c 128 "$file"
  elif test -n "$3"; then
    python3 -I -c 'import json,sys; print(json.loads(open(sys.argv[1]).read(262144))["version"])' "$best/lib/node_modules/$3/package.json" 2>/dev/null || :
  fi
fi`, 'check-cli', target, spec.bin, spec.kind === 'npm' ? spec.package : ''], { signal, timeoutMs: 10000 });
  const [root = '', installed = ''] = result.stdout.trim().split(/\r?\n/);
  if (result.code || (root && !/^\/opt\/engine\/cli-[a-f0-9]{64}$/.test(root))) throw fault('ENGINE_UNAVAILABLE', '检查命令行失败');
  const version = root === target ? spec.version : /^[\w.+-]{1,128}$/.test(installed) ? installed : '未知版本';
  return { state: !root ? 'missing' : root === target ? 'current' : 'old', root, version } as const;
}

export class CliInstallError extends Error {
  constructor(readonly phase: 'download' | 'verify') {
    super(phase === 'download' ? '命令行下载失败，请检查网络后重试' : '安装包校验失败，请重试');
  }
}

export async function installCli(vm: VmHost, spec: GuestInstall, net: string | null, signal?: AbortSignal) {
  const root = cliRoot(spec);
  const parsedNet = net === null ? { mode: 'vm', target: '-' } : parseNet(net);
  const args = spec.kind === 'npm'
    ? [spec.package + '@' + spec.version]
    : [spec.url, spec.sha512 ? 'sha512' : 'sha256', spec.sha512 ?? spec.sha256!,
      ...(spec.preunpack ? [spec.member ?? '', spec.preunpack] : spec.member ? [spec.member] : [])];
  const id = randomUUID();
  signal?.throwIfAborted();
  try {
    const result = await vm.exec(
      ['setsid', '--wait', 'bash', '-c', install(spec.version), id, root, spec.bin, spec.kind, parsedNet.mode, parsedNet.target, ...args],
      { signal, timeoutMs: spec.kind === 'archive' ? 840_000 : 600_000 },
    );
    if (result.code === 41) throw new CliInstallError('download');
    if (result.code === 42) throw new CliInstallError('verify');
    if (result.code) throw fault('ENGINE_UNAVAILABLE', '虚拟机 CLI 安装或校验失败');
  } catch (err) {
    // wsl.exe 退出不保证客体进程退出；只收掉本次独立进程组和暂存目录。
    await vm.exec(['bash', '-c', `
if read -r pid < "$1/pid" && [[ $pid =~ ^[0-9]+$ ]] && grep -Fq -- "$2" /proc/"$pid"/cmdline; then
  kill -TERM -- -"$pid" || :
  sleep .2
  kill -KILL -- -"$pid" || :
fi
rm -rf -- "$1"`, 'cleanup-cli', '/opt/engine/stage.' + id, id], { timeoutMs: 5000 }).catch(() => {});
    throw err;
  }
  return { root, command: '/cli/bin/' + spec.bin, version: spec.version };
}

export async function deployHost(vm: VmHost, directory: string, options: { browser?: boolean } | boolean = {}) {
  const browser = typeof options === 'boolean' ? options : !!options.browser;
  const files = ['host.mjs', 'sandbox.py', 'guard.py', 'wrapper.py', 'account_store.py', 'account-auth.json', ...(browser ? ['browser-guest.mjs'] : [])];
  const contents = await Promise.all(files.map(file => readFile(join(directory, file))));
  const root = '/opt/engine/host-' + digest(contents.map(digest).join(':'));
  if ((await vm.exec(['test', '-x', root + '/bin/rg'])).code === 0) return root;
  const stage = await vm.exec(['mktemp', '-d', '/opt/engine/host.XXXXXXXX']);
  const dir = stage.stdout.trim();
  if (stage.code || !/^\/opt\/engine\/host\.[a-zA-Z0-9]{8}$/.test(dir)) throw fault('ENGINE_UNAVAILABLE', '无法建立引擎宿主目录');
  try {
    for (const [i, file] of files.entries()) {
      const result = await vm.exec(['bash', '-ec', 'cat > "$1"; echo "$2  $1" | sha256sum --status -c',
        'write', dir + '/' + file, digest(contents[i])], { input: contents[i] });
      if (result.code) throw fault('ENGINE_UNAVAILABLE', '引擎宿主文件传输失败');
    }
    const result = await vm.exec(['bash', '-ec', `
chmod 755 "$1" "$1/wrapper.py"
mkdir "$1/bin"
ln -s ../wrapper.py "$1/bin/git"
ln -s ../wrapper.py "$1/bin/rg"
mv -T "$1" "$2" || test -x "$2/bin/rg"`, 'deploy', dir, root]);
    if (result.code) throw fault('ENGINE_UNAVAILABLE', '部署引擎宿主失败');
    return root;
  } finally {
    await vm.exec(['rm', '-rf', '--', dir]);
  }
}
