"""Offline source() checks; no mounts, devices or host account data required."""
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

source = runpy.run_path(str(Path(__file__).resolve().parents[3] / 'engine-host/sandbox.py'))['source']


class MacSourceTest(unittest.TestCase):
    @patch('os.chmod')
    @patch('tempfile.mkdtemp', return_value='scratch')
    @patch('subprocess.run')
    def test_source(self, run, _temp, _chmod):
        item = dict(tag='cy-' + 'a' * 28, guest='/Volumes/Work/project', file=False, mode='ro')
        run.return_value.returncode = 0
        source(item, 'private', 1001, 1001)
        self.assertEqual(run.call_args_list[0].args[0], ['mount', '-t', 'virtiofs', '-o', 'nosuid,nodev,ro',
                                                 item['tag'], Path('scratch')])
        for change in [dict(tag='bad'), dict(file=True), dict(mode='other'), dict(guest='/etc')]:
            with self.assertRaises(ValueError):
                source({**item, **change}, 'private', 1001, 1001)
        self.assertEqual(run.call_count, 2)
        self.assertEqual(run.call_args.kwargs['user'], 1001)
        self.assertEqual(run.call_args.kwargs['group'], 1001)
        self.assertEqual(run.call_args.kwargs['extra_groups'], [])
        self.assertEqual(run.call_args.args[0][-1], '5')
        run.return_value.returncode = 1
        with self.assertRaises(PermissionError):
            source({**item, 'mode': 'rw'}, 'private', 1002, 1002)
        self.assertEqual(run.call_args.args[0][-1], '7')
        run.return_value.returncode = 0
        source(dict(host='C:\\work', guest='/mnt/c/work', file=False, mode='rw'), 'private', 1001, 1001)
        self.assertEqual(run.call_args.args[0][2:4], ['drvfs', 'C:\\work'])


if __name__ == '__main__':
    unittest.main()
