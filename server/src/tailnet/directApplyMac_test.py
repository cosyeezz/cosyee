from contextlib import ExitStack
import plistlib
import runpy
import stat
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, mock_open, patch

m = runpy.run_path(str(Path(__file__).with_name('directApplyMac.py')))['transaction'].__globals__
real_checked = m['checked']
real_verify = m['verify']
value = '8.8.8.8:45001'
original = dict(Label=m['LABEL'], ProgramArguments=[str(m['BIN']), '--port', '41641'],
                KeepAlive=True, RunAtLoad=True)
raw = plistlib.dumps(original)


class Simulator(unittest.TestCase):
    def setUp(self):
        self.disk = raw
        self.backup = Mock()
        self.backup.open = mock_open()
        self.backup.open.return_value.fileno.return_value = 123
        self.restart = Mock()
        self.read = Mock(return_value='ROLLBACK')
        self.verify = Mock()
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.dict(m, BACKUP=self.backup, checked=Mock(), verify=self.verify,
                                     current=lambda: self.disk, running=lambda: True,
                                     replace=lambda data: setattr(self, 'disk', data), restart=self.restart,
                                     read_line=self.read, print=Mock()))
        stack.enter_context(patch('os.fsync'))
        stack.enter_context(patch('subprocess.run', side_effect=AssertionError('no real commands')))

    def test_exact_component_daemon_pairs_and_pin(self):
        pin, component = Mock(), Mock()
        pin.read_text.return_value = 'a' * 64
        m['checked'].side_effect = lambda path: Mock(st_size=64 if path is pin else 6)
        with patch.dict(m, PIN=pin, VERSION=component, digest=lambda: 'a' * 64), \
                patch('subprocess.check_output') as output:
            for package, daemon in [('1.3.2', b'1.106.5'), ('1.3.4', b'1.106.8-cosyee1.3.4')]:
                component.read_text.return_value = package + '\n'
                output.return_value = daemon + b'\n  go version: go1.26\n'
                real_verify()
            for package, daemon in [('1.3.2', b'1.106.8-cosyee1.3.4'), ('1.3.4', b'1.106.5'),
                                    ('1.3.2', b'1.106.50'), ('1.3.3', b'1.106.5')]:
                component.read_text.return_value = package
                output.return_value = daemon
                with self.assertRaises(ValueError):
                    real_verify()
            pin.read_text.return_value = 'b' * 64
            output.reset_mock()
            with self.assertRaises(ValueError):
                real_verify()
            output.assert_not_called()

    def test_untrusted_parent_blocks_even_a_safe_file(self):
        for uid, mode in [(501, 0o755), (0, 0o775), (0, 0o757)]:
            root = Mock(st_uid=0, st_mode=stat.S_IFDIR | 0o755)
            parent = Mock(st_uid=uid, st_mode=stat.S_IFDIR | mode)
            file = Mock(st_uid=0, st_mode=stat.S_IFREG | 0o755, st_nlink=1)
            with patch.object(Path, 'lstat', side_effect=[root, parent, file]), self.assertRaises(ValueError):
                real_checked(Path('/bin/test'))

    def test_commit_and_reapply(self):
        self.read.return_value = 'COMMIT'
        for port in ('10240', '65535'):
            target = '8.8.8.8:' + port
            self.assertEqual(m['transaction'](target), 'COMMITTED')
            data = plistlib.loads(self.disk)
            self.assertEqual(data['ProgramArguments'][-1], port)
            self.assertEqual(data['EnvironmentVariables'], {m['KEY']: target})

    def test_timeout_eof_cancel(self):
        for response in ('', 'ROLLBACK', 'other'):
            self.read.return_value = response
            self.assertEqual(m['transaction'](value), 'RESTORED')
            self.assertEqual(self.disk, raw)
            self.restart.assert_called_with(restoring=True)

    def test_late_commit(self):
        self.read.return_value = 'COMMIT'
        with patch('time.monotonic', side_effect=[1, 2, 32]):
            self.assertEqual(m['transaction'](value), 'RESTORED')
        self.assertEqual(self.disk, raw)

    def test_restart_failure(self):
        self.restart.side_effect = [RuntimeError(), None]
        self.assertEqual(m['transaction'](value), 'RESTORED')
        self.assertEqual(self.disk, raw)

    def test_failed_restore_keeps_lock(self):
        self.restart.side_effect = RuntimeError()
        with self.assertRaises(RuntimeError):
            m['transaction'](value)
        self.backup.unlink.assert_not_called()

    def test_foreign_change(self):
        self.read.side_effect = lambda _: setattr(self, 'disk', b'foreign')
        with self.assertRaises(ValueError):
            m['transaction'](value)
        self.assertEqual(self.disk, b'foreign')
        self.backup.unlink.assert_not_called()

    def test_rejects_insecure_paths(self):
        path = Path('/test')
        for mode, uid, links in [(stat.S_IFLNK, 0, 1), (stat.S_IFREG | 0o022, 0, 1),
                                 (stat.S_IFREG, 1, 1), (stat.S_IFREG, 0, 2)]:
            parent = Mock(st_uid=0, st_mode=stat.S_IFDIR)
            file = Mock(st_uid=uid, st_mode=mode, st_nlink=links)
            with patch.object(Path, 'lstat', side_effect=[parent, file]), self.assertRaises(ValueError):
                real_checked(path)

    def test_install_rule_is_argument_free_and_account_scoped(self):
        installer = runpy.run_path(str(Path(__file__).with_name('directApplyInstall.py')))
        install = installer['install']
        scope = install.__globals__
        sha = 'a' * 64
        mock_pwd = Mock()
        mock_pwd.getpwnam.return_value.pw_uid = 501
        exclusive = Mock()
        with patch.dict(sys.modules, pwd=mock_pwd), patch.dict(scope, exclusive=exclusive, helper=scope['helper'].as_posix(),
                mac={'digest': lambda: sha, 'running': lambda: True, 'verify': Mock()}), \
                patch('subprocess.run'), patch('os.link'), patch.object(Path, 'unlink'):
            for user, pin in [('ALL', sha), ('user ALL', sha), ('local', 'b' * 64)]:
                with self.assertRaises(ValueError):
                    install(user, pin)
            exclusive.assert_not_called()
            install('local', sha)
            self.assertEqual(exclusive.call_args.args[1],
                             b'local ALL=(root) NOPASSWD: NOSETENV: /Library/PrivilegedHelperTools/com.cosyee.direct-apply ""\n')

    def test_no_write(self):
        for bad in ['8.8.8.8:10239', '100.64.0.1:45001', '127.0.0.1:65535', '224.1.1.1:45000']:
            with self.assertRaises(ValueError):
                m['transaction'](bad)
        for change in [dict(Program='/tmp/other'), dict(EnvironmentVariables={'X': 'bad'}),
                       dict(ProgramArguments=['/tmp/other', '--port', '45001'])]:
            with self.assertRaises(ValueError):
                m['update'](plistlib.dumps(dict(original, **change)), value)
        self.verify.side_effect = ValueError()
        with self.assertRaises(ValueError):
            m['transaction'](value)
        self.backup.open.side_effect = FileExistsError()
        with self.assertRaises(FileExistsError):
            m['transaction'](value)
        self.restart.assert_not_called()
        self.assertEqual(self.disk, raw)


if __name__ == '__main__':
    unittest.main()
