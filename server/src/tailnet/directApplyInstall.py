"""Manual administrator installation/removal only; never invoked by the server."""
import os
import re
import runpy
import subprocess
import sys
from pathlib import Path

source = Path(__file__).resolve().with_name('directApplyMac.py')
mac = runpy.run_path(str(source))
checked, require = mac['checked'], mac['require']
helper, pin, backup = mac['HELPER'], mac['PIN'], mac['BACKUP']
rule = Path('/private/etc/sudoers.d/cosyee-direct-apply')


def exclusive(path, data, mode):
    with path.open('xb') as out:
        try:
            out.write(data)
            out.flush()
            os.fchown(out.fileno(), 0, 0)
            os.fchmod(out.fileno(), mode)
        except BaseException:
            path.unlink()
            raise


def install(user, sha):
    import pwd
    require(re.fullmatch('[a-z_][a-z0-9_-]{0,30}', user) and pwd.getpwnam(user).pw_uid >= 501)
    require(re.fullmatch('[a-f0-9]{64}', sha) and sha == mac['digest']())
    require(mac['running']())
    # No wildcard, no arguments, no shell, one local account. Validate before activation.
    data = f'{user} ALL=(root) NOPASSWD: NOSETENV: {helper} ""\n'.encode()
    staging = rule.with_suffix('.tmp')  # ignored by sudoers @includedir
    created = []
    try:
        for path, body, mode in [(pin, sha.encode(), 0o600), (helper, source.read_bytes(), 0o755),
                                 (staging, data, 0o440)]:
            exclusive(path, body, mode)
            created.append(path)
        mac['verify']()
        subprocess.run(['/usr/sbin/visudo', '-cf', str(staging)], check=True)
        os.link(staging, rule)
        created.append(rule)
        staging.unlink()
        subprocess.run(['/usr/sbin/visudo', '-c'], check=True)
    except BaseException:
        for path in reversed(created):
            path.unlink(missing_ok=True)
        raise


if __name__ == '__main__':
    require(sys.platform == 'darwin' and os.geteuid() == 0 and sys.flags.isolated and sys.flags.no_site)
    os.umask(0o077)
    for directory in (helper.parent, rule.parent, backup.parent):
        if sys.argv[1:2] == ['install'] and directory == helper.parent and not directory.exists():
            checked(directory.parent, directory=True)
            directory.mkdir(mode=0o755)
            directory.chmod(0o755)
        checked(directory, directory=True)
    with backup.open('xb'):
        try:
            if sys.argv[1:] == ['uninstall']:
                for file in (rule, helper, pin):
                    if file.exists():
                        checked(file)
                        file.unlink()
            elif len(sys.argv) == 4 and sys.argv[1] == 'install':
                install(*sys.argv[2:])
            else:
                sys.exit('install LOCAL_USER VERIFIED_SHA256 | uninstall')
        finally:
            backup.unlink()
