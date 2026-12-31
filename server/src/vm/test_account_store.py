"""Run as root in an isolated Linux guest, never against the real store."""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0, 'Linux guest root only')
class StoreTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('store', Path(__file__).resolve().parents[3] / 'engine-host/account_store.py')
        self.s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.s)
        tmp = tempfile.TemporaryDirectory(prefix='cosyee-account-')
        self.addCleanup(tmp.cleanup)
        self.s.ROOT = Path(tmp.name) / 'data'
        self.ref = dict(engine='codex', accountId='test-1')
        self.store = self.s.Account(**self.ref)
        self.live = self.store.live
        self.stage = self.store.staging / 't1'
        self.old_mask = os.umask(0o077)
        self.addCleanup(os.umask, self.old_mask)

    def call(self, op, tid='t1', body=b'', **kw):
        req = dict(self.ref, op=op, **kw)
        if tid:
            req['txId'] = tid
        return self.s.execute(req, io.BytesIO(body))

    def item(self, name, data):
        return dict(name=name, size=len(data), sha256=hashlib.sha256(data).hexdigest())

    def create(self):
        self.call('begin')
        self.call('put', file=self.item('auth.json', b'old'), body=b'old')
        (self.stage / 'sessions').mkdir()
        (self.stage / 'sessions/chat').write_bytes(b'abc')
        self.call('commit')

    def test_commit_relogin_inspect(self):
        self.create()
        self.assertEqual(self.call('commit')['generation'], 1)
        self.call('begin', 'next', relogin=True)
        self.call('put', 'next', file=self.item('auth.json', b'new'), body=b'new')
        self.assertEqual((self.live / 'auth.json').read_bytes(), b'old')
        self.assertEqual(self.call('commit', 'next')['generation'], 2)
        self.assertEqual(self.call('commit')['generation'], 1)
        self.assertEqual(self.call('inspect', 'next')['state'], 'committed')
        self.assertEqual((self.live / 'auth.json').read_bytes(), b'new')
        self.assertCountEqual(self.call('inspect', None, files=True)['files'], [dict(name='auth.json', size=3), dict(name='sessions/chat', size=3)])
        self.assertEqual(self.call('inspect', None)['files'], [])
        for p in [self.live, *self.live.rglob('*')]:
            info = p.stat()
            self.assertEqual((info.st_uid, info.st_gid, info.st_mode & 0o777), (self.s.OWNER, self.s.OWNER, 0o700 if p.is_dir() else 0o600))

    def mounted(self, ref, uid, engine='codex'):
        target = self.s.ROOT.parent / f'mount-{uid}'
        target.mkdir(exist_ok=True)

        @contextlib.contextmanager
        def use():
            with self.s.bind(ref, target, uid, engine):
                try:
                    yield target
                finally:
                    subprocess.run(['umount', target], check=True)
        return use()

    def test_shared_mounts(self):
        self.create()
        with self.mounted(self.ref, 1188) as a, self.mounted(self.ref, 1002) as b:
            for path, uid in ((a, 1188), (b, 1002)):
                self.assertEqual((path / 'auth.json').stat().st_uid, uid)
            # Unreachable for other users, writable for the mapped one.
            self.s.ROOT.parent.chmod(0o755)
            run = lambda uid, script, path: subprocess.run(['sh', '-c', script, 'x', path], user=uid, group=uid, extra_groups=[], stderr=subprocess.DEVNULL).returncode
            self.assertEqual(run(1188, 'echo hi > "$1/made" && ln -s made "$1/latest"', a), 0)
            self.assertEqual(run(1002, 'test "$(cat "$1/latest")" = hi && echo two >> "$1/made"', b), 0)
            self.assertNotEqual(run(1002, 'cat "$1/auth.json"', a), 0)
            self.assertEqual((self.live / 'made').stat().st_uid, self.s.OWNER)
            # The same way sandbox.py hands it to a workload.
            script = 'test "$(id -u)" = 1002 && cat /home/self/auth.json && touch /home/self/boxed'
            box = subprocess.run(['setpriv', '--reuid=1002', '--regid=1002', '--clear-groups', '--no-new-privs',
                                  'bwrap', '--unshare-user', '--unshare-pid', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr',
                                  '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
                                  '--bind', b, '/home/self', 'sh', '-c', script], capture_output=True)
            self.assertEqual((box.returncode, box.stdout), (0, b'old'), box.stderr)
            self.assertEqual((self.live / 'boxed').stat().st_uid, self.s.OWNER)
            # A new login can be prepared meanwhile, but not published.
            self.call('begin', 'next', relogin=True)
            with self.mounted({'txId': 'next'}, 1003):
                pass
            self.assertEqual(self.call('inspect')['state'], 'committed')
            for op, tid in (('commit', 'next'), ('purge', 'gone')):
                with self.assertRaises(BlockingIOError):
                    self.call(op, tid)
            with self.assertRaises(BlockingIOError):
                self.call('inspect', None, files=True)
        inode = (self.live / 'sessions/chat').stat().st_ino
        self.call('commit', 'next')
        self.assertEqual((self.live / 'latest').readlink(), Path('made'))
        self.assertEqual((self.live / 'made').read_text(), 'hi\ntwo\n')
        self.assertEqual(((self.live / 'sessions/chat').stat().st_ino, (self.live / 'sessions/chat').stat().st_nlink), (inode, 1))

    def test_claude_field_merge(self):
        self.ref['engine'] = 'claude'
        self.call('begin')
        (self.stage / '.claude.json').write_text('{"projects":[1],"oauthAccount":1}')
        self.call('commit')
        self.call('begin', 'next', relogin=True)
        (self.stage.parent / 'next/.claude.json').write_text('{"oauthAccount":2}')
        self.call('commit', 'next')
        path = self.s.Account(**self.ref).live / '.claude.json'
        self.assertEqual(json.loads(path.read_text()), {'projects': [1], 'oauthAccount': 2})

    def test_rollback_purge(self):
        self.create()
        self.call('begin', 'later', relogin=True)
        self.call('rollback', 'later')
        self.assertTrue(self.live.exists())
        self.call('begin', 'last', relogin=True)
        receipt = self.call('purge', 'delete')
        self.assertFalse(self.live.exists())
        self.assertFalse(list(self.stage.parent.iterdir()))
        self.assertEqual(self.call('inspect')['state'], 'unknown')
        self.call('begin', 'another')
        self.call('commit', 'another')
        self.assertEqual(self.call('purge', 'delete'), receipt)
        self.assertTrue(self.live.exists())

    def test_import(self):
        data = b'abc' * 100000
        item = self.item('sessions/file', data)
        for i, bad in enumerate([data[:-1], data + b'1', data[::-1]]):
            with self.assertRaises(ValueError):
                self.call('import', 'bad' + str(i), files=[item], body=bad)
            self.assertFalse(list(self.stage.parent.iterdir()))
        self.assertEqual(self.call('import', files=[item], body=data)['state'], 'verified')
        self.assertFalse(self.live.exists())
        with self.assertRaises(ValueError):
            self.call('put', file=self.item('auth.json', data), body=data)
        self.call('commit')
        self.assertEqual((self.live / 'sessions/file').read_bytes(), data)

    def test_paths_and_links(self):
        for i, name in enumerate(['../escape', '/escape', 'a/../b', 'a\\b', 'a//b']):
            with self.assertRaises(ValueError):
                self.call('import', 'bad' + str(i), files=[self.item(name, b'')])
        for key in ('engine', 'accountId', 'txId'):
            req = dict(self.ref, op='begin', txId='x')
            req[key] = '../x'
            with self.assertRaises(ValueError):
                self.s.execute(req, io.BytesIO())
        self.call('begin')
        with self.assertRaises(ValueError):
            self.call('put', file=self.item('sessions', b''))
        external = self.s.ROOT / 'outside'
        external.write_bytes(b'unchanged')
        self.call('commit')
        (self.live / 'auth.json').symlink_to(external)
        with self.assertRaises(OSError):
            self.call('begin', 'seed', relogin=True)
        self.assertFalse(list(self.stage.parent.iterdir()))
        (self.live / 'auth.json').unlink()
        self.call('begin', 'link', relogin=True)
        (self.stage.parent / 'link/auth.json').symlink_to(external)
        with self.assertRaises(OSError):
            self.call('commit', 'link')
        self.assertFalse((self.live / 'auth.json').exists())
        self.assertEqual((external.read_bytes(), external.stat().st_uid), (b'unchanged', 0))
        self.assertEqual(self.call('recover')['transactions'][0]['state'], 'rolled_back')

    def test_nested_links(self):
        self.ref['engine'] = 'codebuddy'
        outside = self.s.ROOT / 'outside'
        name = self.s.AUTH['codebuddy']['files'][0].removeprefix('.local/')
        (outside / name).parent.mkdir(parents=True)
        marker = outside / (name + '.logged-out')
        for p in (outside / name, marker):
            p.write_text('unchanged')
        self.call('begin')
        (self.stage / '.local').symlink_to(outside)
        self.call('commit')
        # Re-login starts empty, so the link is only met, and must be refused, when publishing.
        self.call('begin', 'next', relogin=True)
        stage = self.store.staging / 'next'
        self.assertEqual(list(stage.iterdir()), [])
        fresh = stage / '.local' / name
        fresh.parent.mkdir(parents=True)
        fresh.write_text('new')
        with self.assertRaises(OSError):
            self.call('commit', 'next')
        for p in (outside / name, marker):
            self.assertEqual(p.read_text(), 'unchanged')
        self.assertTrue((self.s.Account(**self.ref).live / '.local').is_symlink())
        self.assertEqual(self.call('inspect')['generation'], 1)

    def test_mount_boundary(self):
        self.call('begin')
        sub = self.stage / 'sub'
        sub.mkdir()
        external = self.s.ROOT / 'outside'
        external.mkdir()
        (external / 'keep').touch()
        subprocess.run(['mount', '--bind', external, sub], check=True)
        try:
            with self.assertRaises(ValueError):
                self.call('rollback')
            self.assertTrue((external / 'keep').exists())
        finally:
            subprocess.run(['umount', sub], check=True)
        self.s.ROOT = Path('/dev/shm')
        with self.assertRaises(ValueError):
            self.s.local_disk()

    def test_concurrency(self):
        self.call('begin')
        with self.mounted({'txId': 't1'}, 1002):
            with self.assertRaises(BlockingIOError):
                self.call('commit')
            self.assertEqual(self.call('recover')['transactions'][0]['state'], 'ready')
        with self.assertRaises(ValueError):
            self.call('begin', 'other')
        self.call('commit')

    def kill_at(self, obj, name, match, action):
        original = getattr(obj, name)

        def crash(*a, **kw):
            result = original(*a, **kw)
            if match(*a, **kw):
                os.kill(os.getpid(), signal.SIGKILL)
            return result

        pid = os.fork()
        if pid == 0:
            try:
                with patch.object(obj, name, crash):
                    action()
            finally:
                os._exit(2)
        self.assertEqual(os.waitpid(pid, 0)[1], signal.SIGKILL)

    def test_kill_commit(self):
        self.create()
        for i, point in enumerate(('building', 'copy', 'publishing', 'exchange', 'generation', 'delete', 'receipt')):
            with self.subTest(point=point):
                tid = 'r' + str(i)
                self.call('begin', tid, relogin=True)
                (self.stage.parent / tid / 'auth.json').write_text(point)
                before = (self.live / 'auth.json').read_text()
                hooks = {
                    'copy': ('copy_auth', lambda *_: True),
                    'exchange': ('exchange', lambda *_: True),
                    'generation': ('journal', lambda p, _: p == self.store.generation),
                    'delete': ('delete', lambda *_: True),
                    'receipt': ('journal', lambda p, _: p.name.startswith('receipt-')),
                }
                name, match = hooks.get(point, ('journal', lambda p, v: p == self.store.pending and v['state'] == point))
                self.kill_at(self.s, name, match, lambda: self.call('commit', tid))
                self.assertIn((self.live / 'auth.json').read_text(), [before, point])
                self.assertEqual((self.live / 'sessions/chat').read_bytes(), b'abc')
                self.assertEqual(len(self.call('recover')['transactions']), 1)
                self.assertFalse(self.call('recover')['transactions'])
                self.assertEqual((self.live / 'auth.json').read_text(), before if i < 2 else point)

    def test_kill_prepare_and_purge(self):
        self.kill_at(self.s, 'journal', lambda p, v: p.name.startswith('owner-'), lambda: self.call('begin'))
        self.assertEqual(self.call('recover')['transactions'][0]['state'], 'rolled_back')
        self.call('begin', 'two')
        self.call('commit', 'two')
        self.kill_at(self.s, 'delete', lambda p, _: p == self.live, lambda: self.call('purge', 'remove'))
        self.assertEqual(self.call('recover')['transactions'][0]['state'], 'purged')
        self.assertEqual(self.call('purge', 'remove')['state'], 'purged')


if __name__ == '__main__':
    unittest.main()
