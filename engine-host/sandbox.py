"""Trusted WSL entry, called in a private mount namespace. stdin starts with one control line."""
from contextlib import ExitStack
import ctypes
import runpy
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time

base = Path(__file__).parent
run = Path("/run/engine")
if os.name == "posix":
    libc = ctypes.CDLL(None, use_errno=True)
    if hasattr(libc, "setfsuid"):
        libc.setfsuid.argtypes = [ctypes.c_uint]
        libc.setfsuid.restype = ctypes.c_int
    if hasattr(libc, "setfsgid"):
        libc.setfsgid.argtypes = [ctypes.c_uint]
        libc.setfsgid.restype = ctypes.c_int
else:
    libc = None
RESERVED_TOP = {"usr", "bin", "sbin", "lib", "lib64", "etc", "proc", "dev", "sys",
                "engine", "cli", "ipc", "start.json", "run"}


def check(rc):
    if rc < 0:
        raise OSError(ctypes.get_errno(), "namespace operation failed")
    return rc


def source(item, directory, uid, gid):
    # Mount a single authorized directory, never an entire drive.
    dst = Path(tempfile.mkdtemp(dir=directory))
    os.chmod(dst, 0o755)
    if "tag" in item:
        # VZ exports exactly one directory per tag. Never interpret a host path
        # as a guest source, or fall back to DrvFS on a missing device.
        tag = item["tag"]
        guest_parts(item["guest"])
        if (not isinstance(tag, str) or not re.fullmatch(r"cy-[0-9a-f]{28}", tag)
                or item["file"] or item["mode"] not in ("ro", "rw")):
            raise ValueError()
        opts = "nosuid,nodev" + (",ro" if item["mode"] == "ro" else "")
        subprocess.run(["mount", "-t", "virtiofs", "-o", opts, tag, dst], check=True,
                       stdout=subprocess.DEVNULL, timeout=15)
        # Probe with exactly the workload's credentials, not the supervisor's.
        # Never change ownership or modes on the shared host directory.
        access = os.R_OK | os.X_OK | (os.W_OK if item["mode"] == "rw" else 0)
        probe = subprocess.run(
            [sys.executable, "-I", "-c",
             "import os,sys; sys.exit(not os.access(sys.argv[1], int(sys.argv[2])))",
             dst, str(access)], user=uid, group=gid, extra_groups=[], stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, timeout=5)
        if probe.returncode:
            raise PermissionError(13, "virtiofs sandbox uid/gid access denied")
        return dst
    src = item["host"]
    if item["file"]:
        src, leaf = os.path.split(src.replace("\\", "/"))
        src = src.replace("/", "\\")
    opts = f"uid={uid},gid={gid},nosuid,nodev" + (",ro" if item["mode"] == "ro" else "")
    subprocess.run(["mount", "-t", "drvfs", src, dst, "-o", opts], check=True,
                   stdout=subprocess.DEVNULL, timeout=15)
    if item["file"]:
        dst = dst / leaf
        if dst.is_symlink() or not dst.is_file():
            raise ValueError()
    return dst


def guest_parts(guest):
    if (not isinstance(guest, str) or not guest.startswith("/")
            or any(ch in guest for ch in "\\\0\r\n")):
        raise ValueError()
    parts = guest.split("/")[1:]
    if not parts or any(not part or part in (".", "..") for part in parts):
        raise ValueError()
    if parts[0] in RESERVED_TOP:
        raise ValueError()
    return parts


def target(root, item, uid, gid):
    # Walk and create relative to pinned descriptors only. Never resolve a
    # path string: the workload shares this mount namespace and could swap a
    # component for a symlink between any two path-based operations.
    parts = guest_parts(item["guest"])
    old_fsuid = old_fsgid = None
    try:
        old_fsuid = libc.setfsuid(uid)
        old_fsgid = libc.setfsgid(gid)
        # setfsuid/setfsgid return the previous id; call again to confirm the
        # requested id is actually active before creating or mounting anything.
        if libc.setfsuid(uid) != uid:
            raise OSError(ctypes.get_errno(), "setfsuid failed")
        if libc.setfsgid(gid) != gid:
            raise OSError(ctypes.get_errno(), "setfsgid failed")
        fd = os.dup(root)
        try:
            for i, part in enumerate(parts):
                is_file = bool(item["file"]) and i == len(parts) - 1
                flags = os.O_PATH | os.O_NOFOLLOW | (0 if is_file else os.O_DIRECTORY)
                try:
                    child = os.open(part, flags, dir_fd=fd)
                except FileNotFoundError:
                    if is_file:
                        try:
                            created = os.open(
                                part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                0o644, dir_fd=fd)
                        except FileExistsError:
                            pass
                        else:
                            os.close(created)
                    else:
                        try:
                            os.mkdir(part, 0o755, dir_fd=fd)
                        except FileExistsError:
                            pass
                    child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
            if item["file"] and not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError()
            return os.dup(fd)
        finally:
            os.close(fd)
    finally:
        try:
            if old_fsgid is not None:
                libc.setfsgid(old_fsgid)
                if libc.setfsgid(old_fsgid) != old_fsgid:
                    raise OSError(ctypes.get_errno(), "restore setfsgid failed")
        finally:
            if old_fsuid is not None:
                libc.setfsuid(old_fsuid)
                if libc.setfsuid(old_fsuid) != old_fsuid:
                    raise OSError(ctypes.get_errno(), "restore setfsuid failed")


def attach(items):
    # Do not run any executable or resolve any absolute path after setns.
    pid, identity, uid, gid = json.loads((run / "owner").read_text())
    proc = os.open(f"/proc/{pid}", os.O_DIRECTORY)
    ns = os.open("ns/mnt", os.O_RDONLY, dir_fd=proc)
    root = os.open("root", os.O_DIRECTORY, dir_fd=proc)
    if os.fstat(ns).st_ino != identity or identity == os.stat("/proc/self/ns/mnt").st_ino:
        raise ValueError()
    mounts = []
    for item in items:
        path = source(item, scratch, uid, gid)
        # open_tree(OPEN_TREE_CLONE | AT_SYMLINK_NOFOLLOW)
        tree = check(libc.syscall(428, -100, os.fsencode(path), 1 | 0x100))
        attrs = (ctypes.c_uint64 * 4)(6 | int(item["mode"] == "ro"), 0, 0, 0)
        check(libc.syscall(442, tree, b"", 0x1000, ctypes.byref(attrs), 32))
        mounts.append((tree, item))
    check(libc.setns(ns, 0))
    for tree, item in mounts:
        dst = target(root, item, uid, gid)
        # move_mount on two pinned descriptors. Never re-resolve a checked path.
        check(libc.syscall(429, tree, b"", dst, b"", 0x44))
        os.close(dst)
        os.close(tree)


def run_nft(net, args, data=None):
    binary = shutil.which("nft", path="/usr/sbin:/usr/bin:/sbin:/bin")
    if not binary:
        raise RuntimeError("nft unavailable")
    return subprocess.run(
        ["nsenter", f"--net=/proc/self/fd/{net}", binary, *args],
        input=data, text=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        pass_fds=(net,), timeout=15)


def install_rules(net, uid, address, ports):
    if not ports:
        return None
    table = f"h_sb_{uid}"
    # A stale table can survive an unclean stop; overwrite it for this slot.
    run_nft(net, ["delete", "table", "inet", table])
    lines = [
        f"table inet {table} {{",
        "  chain out_nat {",
        "    type nat hook output priority dstnat; policy accept;",
    ]
    for port in ports:
        lines.append(f"    meta skuid {uid} ip daddr 127.0.0.1 tcp dport {port} dnat to {address}:{port}")
    lines += [
        "  }",
        "  chain out_filter {",
        "    type filter hook output priority filter; policy accept;",
    ]
    for port in ports:
        lines.append(f"    ip daddr {address} meta skuid != {uid} tcp dport {port} reject with tcp reset")
    lines += ["  }", "}"]
    result = run_nft(net, ["-f", "-"], "\n".join(lines) + "\n")
    if result.returncode != 0:
        raise RuntimeError("nft rule install failed")
    return table


def remove_rules(net, table):
    if table:
        run_nft(net, ["delete", "table", "inet", table])


def launch(spec):
    with ExitStack() as resources:
        launch_locked(spec, resources)


def launch_locked(spec, resources):
    net = os.open(spec["netns"], os.O_RDONLY)
    table = None
    try:
        if os.fstat(net).st_ino == os.stat("/proc/self/ns/net").st_ino:
            raise ValueError()
        start = spec["start"]
        uid, gid = start["uid"], start["gid"]
        address, ports = start["loopbackAddress"], start["ports"]
        if (not isinstance(uid, int) or isinstance(uid, bool)
                or not isinstance(gid, int) or isinstance(gid, bool)
                or uid != gid or uid < 1001 or uid > 1253
                or not isinstance(address, str) or not address.startswith("127.0.0.")
                or not 2 <= int(address.rsplit(".", 1)[1]) <= 254
                or not isinstance(ports, list)
                or any(not isinstance(port, int) or isinstance(port, bool)
                       or not 1 <= port <= 65535 for port in ports)):
            raise ValueError()
        ipc = run / "ipc"
        home = scratch / "home"
        for path in [ipc, home]:
            path.mkdir(mode=0o700)
            os.chown(path, uid, gid)
        args = ["nsenter", f"--net=/proc/self/fd/{net}", "--",
                "setpriv", f"--reuid={uid}", f"--regid={gid}", "--clear-groups", "--no-new-privs",
                "bwrap", "--unshare-user", "--unshare-pid", "--unshare-uts", "--unshare-ipc", "--new-session",
                "--die-with-parent", "--cap-drop", "ALL",
                "--clearenv", "--ro-bind", "/usr", "/usr", "--tmpfs", "/usr/lib/wsl",
                "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
                "--ro-bind", "/etc/ssl/certs", "/etc/ssl/certs",
                "--ro-bind", base, "/engine", "--ro-bind", spec["cliRoot"], "/cli",
                "--bind", ipc, "/ipc", "--bind", home, "/home/self"]
        for d in ("bin", "sbin", "lib", "lib64"):
            args.extend(["--symlink", "usr/" + d, "/" + d])
        for name, value in {
            "etc/resolv.conf": RESOLV_CONF,
            "etc/hosts": "127.0.0.1 localhost\n",
            "etc/passwd": f"self:x:{uid}:{gid}::/home/self:/bin/bash\n",
            "start.json": json.dumps(spec["start"]),
        }.items():
            f = scratch / os.path.basename(name)
            f.write_text(value)
            args.extend(["--ro-bind", f, "/" + name])
        if "guestAccount" in spec:
            target_home = spec["accountHome"]
            if (not re.fullmatch(r"/home/[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)*", target_home)
                    or any(p in (".", "..") for p in target_home.split("/"))):
                raise ValueError()
            # -I excludes the script directory. Load only the deployed sibling.
            store = runpy.run_path(str(base / "account_store.py"))
            # setpriv cannot traverse the root-only store. Expose just the leaf
            # inside this private mount namespace, in use until exit.
            local = scratch / "guest-account"
            local.mkdir(mode=0o700)
            resources.enter_context(store["bind"](spec["guestAccount"], local, uid, start["type"]))
            args.extend(["--bind", local, target_home])
        for item in spec["mounts"]:
            args.extend(["--ro-bind" if item["mode"] == "ro" else "--bind",
                         source(item, scratch, uid, gid), item["guest"]])
        for k, v in dict(HOME="/home/self", USER="self", LANG="C.UTF-8").items():
            args.extend(["--setenv", k, v])
        args.extend(["--chdir", "/home/self", "--", "/usr/bin/python3", "-I", "/engine/guard.py"])
        table = install_rules(net, uid, address, ports)
        os.setgroups([])
        child = subprocess.Popen(args, pass_fds=(net,), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        try:
            with socket.socket(socket.AF_UNIX) as conn:
                for _ in range(500):
                    if child.poll() is not None:
                        raise RuntimeError()
                    try:
                        conn.connect(str(ipc / "host"))
                        break
                    except (FileNotFoundError, ConnectionRefusedError):
                        time.sleep(.02)
                else:
                    raise TimeoutError()
                pid, peer_uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                if peer_uid != uid or os.stat(f"/proc/{pid}/ns/net").st_ino != os.fstat(net).st_ino:
                    raise ValueError()
                (run / "owner").write_text(json.dumps(
                    [pid, os.stat(f"/proc/{pid}/ns/mnt").st_ino, uid, gid]))
                # The workload must never be able to open the upgrade socket.
                # Move it out of the bind mount before initializing any driver.
                os.rename(ipc / "host", run / "host")
                os.write(1, b"OK\n")
            while child.poll() is None:
                if select.select([0], [], [], .25)[0]:
                    break  # EOF of the lifetime pipe, independent of bridge reconnects
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()
    finally:
        try:
            remove_rules(net, table)
        finally:
            os.close(net)


RESOLV_CONF = "nameserver 198.18.0.2\noptions timeout:1 attempts:1\n"


def browser_key(value):
    return (isinstance(value, str)
            and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) is not None)


def validate_browser(spec):
    if not isinstance(spec, dict):
        raise ValueError()
    key = spec.get("key")
    uid, gid = spec.get("uid"), spec.get("gid")
    if (not browser_key(key)
            or not isinstance(uid, int) or isinstance(uid, bool) or uid <= 0
            or not isinstance(gid, int) or isinstance(gid, bool) or gid <= 0
            or 1001 <= uid <= 1253
            or spec.get("netns") != f"/run/netns/browser-{key}"
            or spec.get("dataDir") != f"/var/lib/cosyee/browser/{key}"):
        raise ValueError()


def browser_node():
    for candidate in ("/usr/local/bin/node", "/opt/runtime/bin/node", "/usr/bin/node"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    raise RuntimeError()


def browser_args(spec, base_dir, ipc, start_file, resolv_file, node):
    validate_browser(spec)
    args = [
        "nsenter", f"--net={spec['netns']}",
        "runuser", "-u", "browser", "--",
        "bwrap", "--unshare-pid", "--unshare-uts", "--unshare-ipc", "--new-session",
        "--die-with-parent", "--cap-drop", "ALL", "--clearenv",
        "--ro-bind", "/usr", "/usr",
        "--ro-bind", "/etc", "/etc",
        "--ro-bind", "/opt", "/opt",
        "--proc", "/proc", "--dev", "/dev",
        "--tmpfs", "/tmp", "--tmpfs", "/run",
        "--ro-bind", str(base_dir), "/engine",
        "--bind", str(ipc), "/ipc",
        "--bind", spec["dataDir"], "/home/browser",
    ]
    for d in ("bin", "sbin", "lib", "lib64"):
        args.extend(["--symlink", "usr/" + d, "/" + d])
    args.extend(["--ro-bind", str(start_file), "/start.json"])
    # /etc/resolv.conf 通常是指向 /run 的符号链接，/run 已换成空目录，须绑定到链接的实际目标。
    args.extend(["--ro-bind", str(resolv_file), os.path.realpath("/etc/resolv.conf")])
    for key, value in {
        "HOME": "/home/browser", "USER": "browser", "LANG": "C.UTF-8",
        "PATH": "/usr/local/bin:/usr/bin:/bin",
    }.items():
        args.extend(["--setenv", key, value])
    args.extend(["--chdir", "/home/browser", "--", str(node), "/engine/browser-guest.mjs"])
    return args


def launch_browser(spec):
    validate_browser(spec)
    uid, gid = spec["uid"], spec["gid"]
    info = os.lstat(spec["dataDir"])
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or info.st_gid != gid
            or stat.S_IMODE(info.st_mode) != 0o700):
        raise ValueError()
    net = os.open(spec["netns"], os.O_RDONLY)
    try:
        if os.fstat(net).st_ino == os.stat("/proc/self/ns/net").st_ino:
            raise ValueError()
        ipc = run / "ipc"
        ipc.mkdir(mode=0o700)
        os.chown(ipc, uid, gid)
        start = scratch / "start.json"
        start.write_text(json.dumps({"type": "browser", "key": spec["key"], "uid": uid, "gid": gid}))
        os.chmod(start, 0o644)
        resolv = scratch / "resolv.conf"
        resolv.write_text(RESOLV_CONF)
        os.chmod(resolv, 0o644)
        args = browser_args(spec, base, ipc, start, resolv, browser_node())
        child = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        try:
            with socket.socket(socket.AF_UNIX) as conn:
                for _ in range(500):
                    if child.poll() is not None:
                        raise RuntimeError()
                    try:
                        conn.connect(str(ipc / "host"))
                        break
                    except (FileNotFoundError, ConnectionRefusedError):
                        time.sleep(.02)
                else:
                    raise TimeoutError()
                pid, peer_uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                if peer_uid != uid or os.stat(f"/proc/{pid}/ns/net").st_ino != os.fstat(net).st_ino:
                    raise ValueError()
                (run / "owner").write_text(json.dumps(
                    [pid, os.stat(f"/proc/{pid}/ns/mnt").st_ino, uid, gid]))
                os.rename(ipc / "host", run / "host")
                os.write(1, b"OK\n")
            while child.poll() is None:
                if select.select([0], [], [], .25)[0]:
                    break
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()
    finally:
        os.close(net)


def bridge():
    owner = json.loads((run / "owner").read_text())
    with socket.socket(socket.AF_UNIX) as conn:
        conn.connect(str(run / "host"))
        pid, uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid != owner[2] or pid != owner[0]:
            raise ValueError()

        def upload():
            try:
                while data := os.read(0, 65536):
                    conn.sendall(data)
            except OSError:
                pass
            finally:
                try:
                    conn.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

        threading.Thread(target=upload, daemon=True).start()
        while data := conn.recv(65536):
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()


def terminate(*_):
    raise SystemExit()


def prepare_run_dir(run: Path):
    # /run 是 tmpfs，虚拟机冷启动后 /run/engine 可能还不存在。客体进程以 uid 1001..1253 或 browser 用户
    # 运行，bwrap 需要穿过 /run、/run/engine 和本次运行目录才能打开 ipc/home，这几层只开放搜索权限：
    # 系统 /run 保持 755；逐级新建时最顶层新建层（通常是 /run）为 755；/run/engine 与运行目录为 711。
    # mkdir 的 mode 受 umask 影响，每一层建完都显式 chmod，不依赖当前 umask。
    parent = run.parent
    created = []
    cur = parent
    while not cur.exists() and cur != cur.parent:
        created.append(cur)
        cur = cur.parent
    for path in reversed(created):
        try:
            path.mkdir(mode=0o711)
        except FileExistsError:
            pass
        os.chmod(path, 0o755 if path.name == "run" and path.parent.exists() else 0o711)
    if parent.exists():
        os.chmod(parent, 0o711)
    run.mkdir()
    os.chmod(run, 0o711)


if __name__ == "__main__":
    run = Path("/run/engine") / sys.argv[2]
    try:
        signal.signal(signal.SIGTERM, terminate)
        if sys.argv[1] == "bridge":
            bridge()
            sys.exit(0)
        # Mounts and temporary account configuration disappear with this namespace.
        subprocess.run(["mount", "-t", "tmpfs", "-o", "mode=755,size=256m", "tmpfs", "/mnt"], check=True)
        scratch = Path("/mnt")
        if sys.argv[1] == "mount":
            attach(json.load(sys.stdin))
        else:
            prepare_run_dir(run)
            try:
                spec = json.loads(sys.stdin.buffer.readline(2**20))
                if sys.argv[1] == "browser":
                    launch_browser(spec)
                else:
                    launch(spec)
            finally:
                shutil.rmtree(run)
    except Exception as error:
        # No launch arguments or account data on the diagnostic channel.
        print(type(error).__name__, error.__traceback__.tb_next.tb_lineno if error.__traceback__.tb_next else 0,
              getattr(error, "errno", None), file=sys.stderr)
        sys.exit(1)
