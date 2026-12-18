"""Last step after bubblewrap. Never accept a command or policy from the workload."""
import ctypes
import errno
import json
import os
import seccomp
import sys

with open("/start.json", encoding="utf8") as f:
    launch = json.load(f)
uid, gid = launch.get("uid"), launch.get("gid")
if (not isinstance(uid, int) or isinstance(uid, bool)
        or not isinstance(gid, int) or isinstance(gid, bool)
        or uid != gid or os.getuid() != uid or os.getgid() != gid
        or ctypes.CDLL(None).prctl(38, 1, 0, 0, 0)):
    sys.exit(1)
policy = seccomp.SyscallFilter(defaction=seccomp.ALLOW)
deny = seccomp.ERRNO(errno.EPERM)
for op in ("socket", "socketpair"):
    policy.add_rule(deny, op, seccomp.Arg(0, seccomp.GT, 2))
for op in ("io_uring_setup", "setns", "unshare", "mount", "umount2", "bpf", "ptrace",
           "open_tree", "move_mount", "mount_setattr", "fsopen", "fspick", "fsmount",
           "open_by_handle_at", "pidfd_getfd", "process_vm_writev", "process_vm_readv"):
    policy.add_rule(deny, op)
for flag in (0x80, 0x20000, 0x2000000, 0x4000000, 0x8000000, 0x10000000, 0x20000000, 0x40000000):
    policy.add_rule(deny, "clone", seccomp.Arg(0, seccomp.MASKED_EQ, flag, flag))
# libc retries clone() on ENOSYS, preserving normal process and thread creation.
policy.add_rule(seccomp.ERRNO(errno.ENOSYS), "clone3")
policy.load()
os.environ.update(launch["env"])
for key in launch.get("unset", []):
    os.environ.pop(key, None)
os.environ["PATH"] = ("/engine/bin:" if launch["accelerate"] else "") + "/cli/bin:/usr/local/bin:/usr/bin:/bin"
os.environ["USE_BUILTIN_RIPGREP"] = "0"
config = os.getenv("CLAUDE_CONFIG_DIR")
if config and config.startswith("/home/self/") and os.getenv("CLAUDE_SECURESTORAGE_CONFIG_DIR"):
    os.makedirs(config, mode=0o700, exist_ok=True)
    try:
        with open(os.path.join(config, ".claude.json"), "x") as f:
            json.dump({"hasCompletedOnboarding": True}, f)
    except FileExistsError:
        pass
os.execv("/usr/local/bin/node", ["node", "/engine/host.mjs"])
