"""Linux guest only. The parent and journal are root-private; only a locked
leaf is ever exposed in a sandbox's private mount namespace.

Everything in an account belongs to OWNER on disk. Each sandbox sees it as its
own uid through an ID-mapped mount, so sandboxes can share one account.
"""
import contextlib
import ctypes
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import subprocess
import sys
import time

ROOT = Path('/var/lib/cosyee')
AUTH = json.loads(Path(__file__).with_name('account-auth.json').read_bytes())
MAX_HEADER = 2**20
MAX_FILES = 2_000_000
OWNER = 64000
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def require(ok):
    if not ok:
        raise ValueError()


def ident(value):
    require(isinstance(value, str) and re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}', value))
    return value


def sync(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def mount_id(path):
    fd = os.open(path, os.O_PATH | os.O_NOFOLLOW)
    try:
        return next(line.split()[1] for line in Path(f'/proc/self/fdinfo/{fd}').read_text().splitlines()
                    if line.startswith('mnt_id:'))
    finally:
        os.close(fd)


def local_disk():
    mid = mount_id(ROOT)
    line = next(line for line in Path('/proc/self/mountinfo').read_text().splitlines() if line.split()[0] == mid)
    require(line.split(' - ', 1)[1].split()[0] in ('ext4', 'xfs', 'btrfs'))
    return mid


def private(path, mid=None):
    try:
        path.mkdir(mode=0o700)
        sync(path.parent)
    except FileExistsError:
        pass
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022)
    if mid:
        require(mount_id(path) == mid and not info.st_mode & 0o077)
    return path


def journal(path, value):
    tmp = path.with_suffix('.new')
    with tmp.open('wb') as f:
        f.write(json.dumps(value).encode())
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    sync(path.parent)


def read(path, default=None):
    try:
        return json.loads(path.read_bytes())
    except FileNotFoundError:
        return default


def check_tree(path, mid, own=False, durable=False):
    # Sandboxes choose the contents: never follow links, never cross a mount.
    count = 0

    def visit(p, depth):
        nonlocal count
        count += 1
        require(depth <= 64 and count <= MAX_FILES)
        info = p.lstat()
        directory, regular = stat.S_ISDIR(info.st_mode), stat.S_ISREG(info.st_mode)
        require(directory or (depth and not stat.S_ISBLK(info.st_mode) and not stat.S_ISCHR(info.st_mode)))
        if directory:
            require(mount_id(p) == mid)
        if own:
            if (info.st_uid, info.st_gid) != (OWNER, OWNER):
                os.chown(p, OWNER, OWNER, follow_symlinks=False)
            if directory and stat.S_IMODE(info.st_mode) != 0o700:
                p.chmod(0o700)
            elif regular and info.st_mode & 0o7077:
                p.chmod(info.st_mode & 0o700)
        if directory:
            for child in p.iterdir():
                yield from visit(child, depth + 1)
        elif regular:
            yield {'name': p.relative_to(path).as_posix(), 'size': info.st_size}
        if durable and (directory or regular):
            sync(p)

    yield from visit(path, 0)


def verify(*args):
    for _ in check_tree(*args):
        pass


def delete(path, mid):
    if os.path.lexists(path):
        verify(path, mid)
        shutil.rmtree(path)
        sync(path.parent)


def exchange(src, dst):
    # RENAME_EXCHANGE: the old account remains reachable until publication.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(src), -100, os.fsencode(dst), 2):
        raise OSError(ctypes.get_errno())


@contextlib.contextmanager
def parent(root, name, create=False):
    """Walk to a fixed relative path without following any link."""
    *folders, leaf = name.split('/')
    fd = os.open(root, DIRECTORY)
    try:
        for folder in folders:
            if create:
                with contextlib.suppress(FileExistsError):
                    os.mkdir(folder, 0o700, dir_fd=fd)
            inner = os.open(folder, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = inner
        yield fd, leaf
    finally:
        os.close(fd)


def auth_open(root, name):
    try:
        with parent(root, name) as (folder, leaf):
            fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise ValueError()
    return os.fdopen(fd, 'rb')


def auth_write(root, name, source):
    # Always a new inode: a candidate shares its other inodes with the old tree.
    with parent(root, name, True) as (folder, leaf):
        tmp = '.cosyee-auth.new'
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp, dir_fd=folder)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=folder)
        with os.fdopen(fd, 'wb') as out:
            shutil.copyfileobj(source, out)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, leaf, src_dir_fd=folder, dst_dir_fd=folder)


def auth_remove(root, name):
    with contextlib.suppress(FileNotFoundError):
        with parent(root, name) as (folder, leaf):
            os.unlink(leaf, dir_fd=folder)


def auth_json(root, name):
    f = auth_open(root, name)
    if not f:
        return None
    with f:
        data = json.load(f)
    require(isinstance(data, dict))
    return data


def copy_auth(rule, source, target, seed=False):
    for name in rule.get('clear', []):
        auth_remove(target, name)
    for name in rule['files']:
        field = rule.get('fields', {}).get(name)
        if field and not seed:
            data, incoming = auth_json(target, name), auth_json(source, name) or {}
            merged = dict(data or {})
            merged.pop(field, None)
            if field in incoming:
                merged[field] = incoming[field]
            if merged or data is not None:
                auth_write(target, name, io.BytesIO(json.dumps(merged).encode()))
            continue
        f = auth_open(source, name)
        if f:
            with f:
                auth_write(target, name, f)
        elif name not in rule.get('optional', []):
            auth_remove(target, name)


def kiro_auth(stage, candidate, live=None):
    # Both mount locks are exclusive. Never let SQLite open a live inode (the
    # candidate initially has hard links), or trust a sandbox-provided SHM.
    import sqlite3
    import tempfile

    def snapshot(root, dest):
        dest.mkdir(mode=0o700)
        for name in ('data.sqlite3', 'data.sqlite3-wal', 'data.sqlite3-journal'):
            f = auth_open(root, name)
            if f is not None:
                with f:
                    auth_write(dest, name, f)
        path = dest / 'data.sqlite3'
        require(path.is_file())
        return contextlib.closing(sqlite3.connect(path))

    # Recovery removes the entire building candidate, including interrupted snapshots.
    with tempfile.TemporaryDirectory(dir=candidate) as tmp:
        root = Path(tmp)
        with snapshot(stage, root / 'login') as login:
            login.execute('PRAGMA trusted_schema=OFF')
            # Bound malformed guest data before materialising it in the store process.
            count, size = login.execute('SELECT count(*),sum(length(CAST(key AS BLOB))+length(CAST(value AS BLOB))) FROM auth_kv').fetchone()
            require(0 < count <= 1024 and size is not None and size <= 16 * 1024 * 1024)
            rows = login.execute('SELECT key,value FROM auth_kv LIMIT 1025').fetchall()
            require(len(rows) == count)
        # Preserve state, history and legacy conversations; v3 sessions are
        # separate host mounts. Only auth_kv belongs to a fresh login.
        with snapshot(live or stage, root / 'next') as db:
            db.execute('PRAGMA trusted_schema=OFF')
            require(not db.execute("SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name='auth_kv' COLLATE NOCASE").fetchone())
            if live:
                with db:
                    db.execute('DELETE FROM auth_kv')
                    db.executemany('INSERT INTO auth_kv(key,value) VALUES(?,?)', rows)
            require(db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0] == 0)
        with (root / 'next' / 'data.sqlite3').open('rb') as f:
            auth_write(candidate, 'data.sqlite3', f)
        for suffix in ('-wal', '-shm', '-journal'):
            auth_remove(candidate, 'data.sqlite3' + suffix)


def receive(stream, path, item):
    size = item['size']
    require(type(size) is int and 0 <= size <= 2**34)
    digest = hashlib.sha256()
    with path.open('xb') as out:
        while size:
            chunk = stream.read(min(size, 65536))
            require(chunk)
            size -= len(chunk)
            digest.update(chunk)
            out.write(chunk)
        require(digest.hexdigest() == item['sha256'])
        out.flush()
        os.fsync(out.fileno())


def setup():
    private(ROOT)
    mid = local_disk()
    records = private(ROOT / 'account-transactions', mid)
    return mid, records, private(records / 'pending', mid)


@contextlib.contextmanager
def lock(path, shared=False, wait=2):
    deadline = time.monotonic() + wait
    with path.open('ab') as f:
        while True:
            try:
                fcntl.flock(f, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(.05)
        yield


class Account:
    def __init__(self, engine, accountId):
        require(engine in AUTH)
        self.ref = dict(engine=engine, accountId=ident(accountId))
        self.rule = AUTH[engine]
        self.mid, records, pending = setup()
        self.live = private(private(ROOT / 'accounts', self.mid) / engine, self.mid) / accountId
        self.staging = private(ROOT / 'account-staging', self.mid)
        key = hashlib.sha256(f'{engine}/{accountId}'.encode()).hexdigest()
        self.meta = private(records / key, self.mid)
        self.pending = pending / key
        self.generation = self.meta / 'generation'
        # mutex: one operation at a time. The others are shared by every sandbox
        # that currently has the account, or its pending login, mounted.
        self.mutex = self.meta / 'lock'
        self.live_use = self.meta / 'live.lock'
        self.stage_use = self.meta / 'stage.lock'
        self.records = records

    @contextlib.contextmanager
    def unused(self, live=True):
        with lock(self.live_use) if live else contextlib.nullcontext(), lock(self.stage_use):
            yield

    def settle(self, tx):
        if tx['state'] in ('ready', 'verified'):
            return tx
        with self.unused(tx['state'] in ('building', 'publishing', 'purging')):
            return self.resume(tx)

    def save(self, tx, state):
        tx['state'] = state
        journal(self.pending, tx)

    def finish(self, tx, state):
        result = dict(txId=tx['txId'], state=state, generation=tx['generation'])
        journal(self.meta / ('receipt-' + tx['txId']), result)
        self.pending.unlink()
        sync(self.pending.parent)
        return result

    def resume(self, tx):
        tid, state = tx['txId'], tx['state']
        candidate = self.meta / 'candidate'
        if state == 'publishing':
            if not self.live.exists() or self.live.lstat().st_ino != tx['inode']:
                require(candidate.lstat().st_ino == tx['inode'])
                if self.live.exists():
                    exchange(candidate, self.live)
                else:
                    candidate.rename(self.live)
            sync(self.live.parent)
            sync(self.meta)
            journal(self.generation, tx['generation'])
        elif state == 'purging':
            delete(self.live, self.mid)
            # Lock files stay: replacing one would let two holders in.
            for p in self.meta.iterdir():
                if p == self.generation or (p.name.startswith('receipt-') and read(p)['state'] != 'purged'):
                    p.unlink()
            sync(self.meta)
        else:
            require(state in ('preparing', 'building', 'discarding'))
        delete(candidate, self.mid)
        (self.meta / 'upload').unlink(missing_ok=True)
        old = tx.get('previous', tid)
        # A reservation is created before any staging bytes. Never touch a
        # stage belonging to a different account, even after a txId collision.
        owner = self.records / ('owner-' + old)
        if read(owner) == self.ref:
            delete(self.staging / old, self.mid)
            owner.unlink()
            sync(self.records)
        return self.finish(tx, {'publishing': 'committed', 'purging': 'purged'}.get(state, 'rolled_back'))

    def run(self, req, stream):
        op = req['op']
        tid = ident(req['txId']) if op != 'inspect' or 'txId' in req else None
        with lock(self.mutex):
            tx = read(self.pending)
            if tx and tx['state'] not in ('ready', 'verified'):
                self.settle(tx)
                tx = None
            generation = read(self.generation, 0)
            receipt = read(self.meta / ('receipt-' + tid)) if tid else None
            if op == 'inspect':
                exists = os.path.lexists(self.live)
                files = []
                if exists and req.get('files') is True:
                    length = 0
                    with lock(self.live_use):
                        for item in check_tree(self.live, self.mid):
                            length += len(json.dumps(item)) + 2
                            require(length <= 8 * MAX_HEADER)
                            files.append(item)
                status = receipt or (tx if tx and tx['txId'] == tid else {})
                return dict(exists=exists, generation=generation, files=files,
                            state=status.get('state', 'unknown'), txGeneration=status.get('generation'))
            if receipt:
                require((op, receipt['state']) in (('commit', 'committed'), ('purge', 'purged'), ('rollback', 'rolled_back')))
                return receipt
            stage = self.staging / tid
            if op == 'purge':
                require(not tx or tx['txId'] != tid)
                purge = dict(**self.ref, txId=tid, generation=0, previous=tx['txId'] if tx else tid)
                with self.unused():
                    self.save(purge, 'purging')
                    return self.resume(purge)
            if op in ('begin', 'import'):
                require(not tx and (generation > 0) == os.path.lexists(self.live))
                require((generation > 0) == (req.get('relogin') is True))
                require(op != 'import' or not generation)
                tx = dict(**self.ref, txId=tid, generation=generation + 1)
                owner = self.records / ('owner-' + tid)
                with lock(self.records / 'reserve.lock'):
                    require(not owner.exists() and not os.path.lexists(stage))
                    self.save(tx, 'preparing')
                    journal(owner, self.ref)
                try:
                    stage.mkdir(mode=0o700)
                    sync(self.staging)
                    # Agy must never pair a new token with stale ACP state; Kiro must never seed from a live SQLite/WAL.
                    # CodeBuddy authenticate revokes the prior grant; re-login from an empty stage.
                    if generation and self.ref['engine'] not in ('agy', 'kiro', 'codebuddy'):
                        copy_auth(self.rule, self.live, stage, True)
                    if op == 'import':
                        require(isinstance(req['files'], list) and req['files'])
                        for item in req['files']:
                            parts = item['name'].split('/')
                            require(len(parts) <= 64 and all(p not in ('', '.', '..') and '\\' not in p for p in parts))
                            dest = stage.joinpath(*parts)
                            dest.parent.mkdir(parents=True, exist_ok=True)
                            receive(stream, dest, item)
                        require(not stream.read(1))
                    verify(stage, self.mid, True, True)
                    self.save(tx, 'verified' if op == 'import' else 'ready')
                    return tx
                except Exception:
                    self.settle(read(self.pending))
                    raise
            require(tx and tx['txId'] == tid)
            with self.unused(op == 'commit'):
                return self.change(op, req, stream, tx, stage, generation)

    def change(self, op, req, stream, tx, stage, generation):
        if op == 'rollback':
            self.save(tx, 'discarding')
            return self.resume(tx)
        if op == 'put':
            item = req['file']
            require(tx['state'] == 'ready' and item['name'] in self.rule['put'])
            tmp = self.meta / 'upload'
            tmp.unlink(missing_ok=True)
            try:
                receive(stream, tmp, item)
                require(not stream.read(1))
                os.chown(tmp, OWNER, OWNER)
                tmp.replace(stage / item['name'])
                sync(stage)
            finally:
                tmp.unlink(missing_ok=True)
            return tx
        require(op == 'commit')
        verify(stage, self.mid)
        self.save(tx, 'building')
        candidate = self.meta / 'candidate'
        if generation:
            verify(self.live, self.mid)
            # Links, not copies: only credentials get new contents.
            shutil.copytree(self.live, candidate, symlinks=True, copy_function=os.link)
            if self.ref['engine'] == 'kiro':
                kiro_auth(stage, candidate, self.live)
            else:
                copy_auth(self.rule, stage, candidate)
        else:
            stage.rename(candidate)
            if self.ref['engine'] == 'kiro':
                kiro_auth(candidate, candidate)
            sync(self.staging)
        verify(candidate, self.mid, True, True)
        sync(self.meta)
        tx['inode'] = candidate.lstat().st_ino
        self.save(tx, 'publishing')
        return self.resume(tx)


def syscall(number, *args):
    libc = ctypes.CDLL(None, use_errno=True)
    result = libc.syscall(*(ctypes.c_long(a) if isinstance(a, int) else a for a in (number, *args)))
    if result < 0:
        raise OSError(ctypes.get_errno(), 'mount')
    return result


def attach(path, target, uid):
    """Mount path on target, presenting OWNER as uid. Syscall numbers are the
    same on x86_64 and arm64; util-linux only learned this in 2.39."""
    # The namespace only carries the mapping; cat keeps it alive until stdin closes.
    holder = subprocess.Popen(['unshare', '--user', 'cat'], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        holder.stdin.write(b'1')
        holder.stdin.flush()
        require(holder.stdout.read(1) == b'1')
        for kind in ('uid_map', 'gid_map'):
            Path(f'/proc/{holder.pid}/{kind}').write_text(f'{OWNER} {uid} 1\n')
        ns = os.open(f'/proc/{holder.pid}/ns/user', os.O_RDONLY | os.O_CLOEXEC)
    finally:
        holder.communicate()
    tree = None
    try:
        tree = syscall(428, -100, os.fsencode(path), 1 | os.O_CLOEXEC)  # open_tree(CLONE)
        # nosuid | nodev | idmap
        attr = struct.pack('4Q', 0x2 | 0x4 | 0x100000, 0, 0, ns)
        syscall(442, tree, b'', 0x1000, attr, len(attr))  # mount_setattr(AT_EMPTY_PATH)
        syscall(429, tree, b'', -100, os.fsencode(target), 4)  # move_mount(F_EMPTY_PATH)
    finally:
        os.close(ns)
        if tree is not None:
            os.close(tree)


@contextlib.contextmanager
def bind(ref, target, uid, engine):
    """Keep the account mounted on target, and in use, until the context ends."""
    require(type(uid) is int and 1001 <= uid <= 1253)
    if set(ref) == {'txId'}:
        tid = ident(ref['txId'])
        account = Account(**read(setup()[1] / ('owner-' + tid)))
        path, use = account.staging / tid, account.stage_use
    else:
        require(set(ref) == {'engine', 'accountId'})
        tid, account = None, Account(**ref)
        path, use = account.live, account.live_use
    # Account manifest keys are not always CLI/runtime names.
    runtime = {'kiro': 'kirocli'}.get(account.ref['engine'], account.ref['engine'])
    require(runtime == engine)
    with contextlib.ExitStack() as held:
        # A commit is short; wait for it instead of failing a new session.
        with lock(account.mutex, wait=15):
            tx = read(account.pending)
            if tid:
                require(tx and tx['txId'] == tid and tx['state'] == 'ready')
            elif tx:
                account.settle(tx)
            held.enter_context(lock(use, shared=True))
        info = path.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == OWNER and mount_id(path) == account.mid)
        attach(path, target, uid)
        yield


def execute(req, stream):
    if req['op'] == 'recover':
        results = []
        for path in setup()[2].iterdir():
            if path.suffix:
                continue
            tx = read(path)
            if not tx:
                continue
            account = Account(tx['engine'], tx['accountId'])
            try:
                with lock(account.mutex):
                    tx = read(account.pending)
                    if tx:
                        results.append({**account.ref, **account.settle(tx)})
            except BlockingIOError:
                results.append(dict(account.ref, state='busy'))
        return dict(transactions=results)
    return Account(req['engine'], req['accountId']).run(req, stream)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        header = sys.stdin.buffer.readline(MAX_HEADER + 1)
        require(len(header) <= MAX_HEADER and header.endswith(b'\n'))
        reply = dict(ok=True, result=execute(json.loads(header), sys.stdin.buffer))
    except BlockingIOError:
        reply = dict(ok=False, error='busy')
    except Exception:
        reply = dict(ok=False, error='rejected')
    # Let the sender finish, otherwise it sees a broken pipe instead of the reply.
    while sys.stdin.buffer.read(65536):
        pass
    print(json.dumps(reply, separators=(',', ':')))
