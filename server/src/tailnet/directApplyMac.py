#!/usr/bin/python3 -IS
"""Preinstalled, no-argument macOS helper. Never execute a workspace script via sudoers."""
import hashlib
import ipaddress
import os
import plistlib
import re
import select
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

LABEL = 'com.tailscale.tailscaled'
SERVICE = 'system/' + LABEL
PLIST = Path('/Library/LaunchDaemons/' + LABEL + '.plist')
BIN = Path('/usr/local/bin/tailscaled')
VERSION = Path('/usr/local/share/cosyee-tailscale/version')
HELPER = Path('/Library/PrivilegedHelperTools/com.cosyee.direct-apply')
PIN = Path(str(HELPER) + '.sha256')
BACKUP = PLIST.with_name('.cosyee-direct-backup')
KEY = 'TS_DEBUG_PRETENDPOINT'


def require(condition):
    if not condition:
        raise ValueError('unsupported')


def endpoint(value):
    host, port = value.split(':')
    ip = ipaddress.IPv4Address(host)
    require(str(ip) == host and ip.is_global and not ip.is_multicast and
            not host.startswith(('192.0.0.', '192.88.99.')) and
            re.fullmatch('[1-9][0-9]{4}', port) and 10240 <= int(port) <= 65535)
    return port


def checked(path, directory=False):
    paths = [*reversed(path.parents), path]
    for item in paths:
        s = item.lstat()
        require(s.st_uid == 0 and not s.st_mode & 0o022)
        if item != path or directory:
            require(stat.S_ISDIR(s.st_mode))
        else:
            require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1)
    # POSIX mode bits alone do not rule out write grants via macOS ACLs.
    listing = subprocess.check_output(['/bin/ls', '-lde', *map(str, paths)], timeout=2)
    entries = [line for line in listing.splitlines() if re.match(rb'^\s*\d+:', line)]
    require(len(listing.splitlines()) == len(paths) + len(entries))
    require(all(b' deny ' in entry and b' allow ' not in entry for entry in entries))
    return s


# Match the installed component and actual first line together, never a version range.
DAEMON_VERSIONS = {'1.3.2': b'1.106.5', '1.3.4': b'1.106.8-cosyee1.3.4'}


def digest():
    require(checked(BIN).st_mode & 0o111)
    with BIN.open('rb') as stream:
        h = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def verify():
    require(checked(PIN).st_size == 64 and PIN.read_text() == digest())
    require(checked(VERSION).st_size <= 32)
    component = VERSION.read_text(encoding='ascii').strip()
    require(component in DAEMON_VERSIONS)
    version = subprocess.check_output([str(BIN), '--version'], timeout=3)
    require(version.splitlines()[0].strip() == DAEMON_VERSIONS[component])


def update(raw, value):
    data = plistlib.loads(raw)
    require(isinstance(data, dict) and set(data) - {'EnvironmentVariables'} ==
            {'Label', 'ProgramArguments', 'RunAtLoad', 'KeepAlive'})
    require(data['Label'] == LABEL and data['RunAtLoad'] is True and data['KeepAlive'] is True)
    args = data['ProgramArguments']
    require(isinstance(args, list) and len(args) == 3 and args[:2] == [str(BIN), '--port'])
    require(re.fullmatch('[1-9][0-9]{4}', args[2]) and 10240 <= int(args[2]) <= 65535)
    env = data.setdefault('EnvironmentVariables', {})
    require(isinstance(env, dict) and not set(env) - {KEY})
    if KEY in env:
        require(endpoint(env[KEY]) == args[2] and env[KEY] != value)
    args[2] = endpoint(value)
    env[KEY] = value
    return plistlib.dumps(data, sort_keys=False)


def current():
    s = checked(PLIST)
    require(s.st_gid == 0 and stat.S_IMODE(s.st_mode) == 0o644 and s.st_size <= 32768)
    return PLIST.read_bytes()


def replace(data):
    with tempfile.NamedTemporaryFile(dir=PLIST.parent, delete=False) as out:
        name = out.name
        try:
            out.write(data)
            out.flush()
            os.fchown(out.fileno(), 0, 0)
            os.fchmod(out.fileno(), 0o644)
            os.fsync(out.fileno())
            os.replace(name, PLIST)
        finally:
            if os.path.exists(name):
                os.unlink(name)


def launch(*args):
    return subprocess.run(['/bin/launchctl', *args], timeout=3, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)


def running():
    result = launch('print', SERVICE)
    info = result.stdout.decode().splitlines()
    fields = {line.strip() for line in info}
    return result.returncode == 0 and {'path = ' + str(PLIST), 'program = ' + str(BIN),
                                       'state = running'} <= fields


def restart(restoring=False):
    stopped = launch('bootout', SERVICE)
    if stopped.returncode:
        require(restoring and launch('print', SERVICE).returncode != 0)
    launch('bootstrap', 'system', str(PLIST)).check_returncode()
    for _ in range(10):
        if running():
            return
        time.sleep(0.2)
    raise RuntimeError('service not running')


def read_line(deadline):
    buf = bytearray()
    while len(buf) < 32:
        left = deadline - time.monotonic()
        if left <= 0 or not select.select([0], [], [], left)[0]:
            return ''
        byte = os.read(0, 1)
        if not byte:
            return ''
        if byte == b'\n':
            return buf.decode('ascii')
        buf.extend(byte)
    return ''


def transaction(value):
    endpoint(value)
    checked(PLIST.parent, directory=True)
    # O_EXCL is the device lock. A stale backup blocks all further attempts.
    backup = BACKUP.open('xb')
    try:
        with backup:
            verify()
            require(running())
            old = current()
            new = update(old, value)
            backup.write(old)
            backup.flush()
            os.fsync(backup.fileno())
    except BaseException:
        BACKUP.unlink()
        raise
    deadline = time.monotonic() + 30
    committed = False
    installed = False
    try:
        require(current() == old)
        replace(new)
        installed = True
        restart()
        require(time.monotonic() < deadline)
        print('READY', flush=True)
        if read_line(deadline) == 'COMMIT':
            require(current() == new and running() and time.monotonic() < deadline)
            BACKUP.unlink()
            committed = True
    except Exception:
        # Send RESTORED only after both the original bytes and service are confirmed.
        pass
    finally:
        if not committed:
            actual = current()
            require(actual == (new if installed else old))
            if installed:
                replace(old)
                restart(restoring=True)
            require(current() == old and running())
            BACKUP.unlink()
    return 'COMMITTED' if committed else 'RESTORED'


if __name__ == '__main__':
    os.umask(0o077)
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, signal.SIG_IGN)
    os.environ.clear()
    os.environ.update(PATH='/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL='C')
    try:
        require(sys.platform == 'darwin' and os.geteuid() == 0 and sys.argv == [str(HELPER)])
        checked(HELPER)
        result = transaction(read_line(time.monotonic() + 5))
    except Exception:
        print('UNKNOWN' if BACKUP.exists() else 'BLOCKED', flush=True)
        sys.exit(1)
    print(result, flush=True)
