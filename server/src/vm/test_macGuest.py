import importlib.util
from pathlib import Path
import struct
import unittest
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location('guest', Path(__file__).with_name('macGuest.py'))
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)
PORT = 7001


def connection(request):
    conn = MagicMock()
    parts = iter(guest.packet(b'Q', request))
    conn.recv.side_effect = lambda _: bytes([next(parts)])
    return conn


class GuestTest(unittest.TestCase):
    def test_probe(self):
        with patch.object(guest.subprocess, 'Popen') as launch:
            conn = connection(b'{"port":7001,"argv":null}')
            guest.serve(conn, PORT)
            conn.sendall.assert_called_once_with(b'A\0\0\0\4' + struct.pack('!I', PORT))
            launch.assert_not_called()

    def test_port_and_argv(self):
        with patch.object(guest.subprocess, 'Popen') as launch:
            for body in (b'{"port":1,"argv":["x"]}', b'{"port":7001,"argv":"x"}',
                         b'{"port":7001,"argv":["x",null]}', b'{"port":7001}'):
                conn = connection(body)
                guest.serve(conn, PORT)
                conn.sendall.assert_not_called()
            launch.assert_not_called()

    def test_disconnect_reaps_group(self):
        conn = connection(b'{"port":7001,"argv":["x","a b"]}')
        with patch.object(guest.subprocess, 'Popen') as launch, \
                patch.object(guest.os, 'pidfd_open', create=True, return_value=123), \
                patch.object(guest.os, 'close') as close, \
                patch.object(guest.os, 'killpg', create=True) as kill, \
                patch.object(guest.signal, 'SIGKILL', 9, create=True), \
                patch.object(guest, 'pump', side_effect=ConnectionResetError):
            proc = launch.return_value.__enter__.return_value
            proc.pid, proc.returncode = 42, None
            with self.assertRaises(ConnectionResetError):
                guest.serve(conn, PORT)
            self.assertEqual(launch.call_args.args, (['x', 'a b'],))
            self.assertTrue(launch.call_args.kwargs['start_new_session'])
            kill.assert_called_once_with(42, 9)
            close.assert_called_once_with(123)
            proc.wait.assert_called_once()

    def test_blocked_input_still_reads_control_and_eof(self):
        conn, proc, poll = MagicMock(), MagicMock(), MagicMock()
        conn.fileno.return_value = 10
        proc.stdin.closed = False
        conn.recv.side_effect = [guest.packet(b'I', b'x'), guest.packet(b'T', b''),
                                 guest.packet(b'K', b''), b'']
        poll.poll.return_value = [(10, 1)]
        with patch.object(guest, 'select', poll=lambda: poll, POLLIN=1, POLLOUT=4,
                          POLLHUP=16, POLLRDHUP=8192, POLLERR=8), \
                patch.object(guest, 'signal', SIGKILL=9, SIGTERM=15), \
                patch.object(guest, 'terminate') as terminate, patch.object(guest.os, 'set_blocking'):
            guest.pump(conn, proc, 14)
            self.assertEqual([c.args[1] for c in terminate.call_args_list], [15, 9])
            self.assertTrue(all(c.args[1] & 1 for c in poll.register.call_args_list if c.args[0] is conn))
            conn.sendall.assert_not_called()

    def test_pump(self):
        conn, proc, poll = MagicMock(), MagicMock(), MagicMock()
        conn.fileno.return_value = 10
        proc.stdin.fileno.return_value = 11
        proc.stdout.fileno.return_value = 12
        proc.stderr.fileno.return_value = 13
        proc.stdin.closed = False
        proc.wait.return_value = 23
        conn.recv.side_effect = [guest.packet(b'I', b'\xff'), guest.packet(b'F', b'')]
        poll.poll.side_effect = [[(10, 1)], [(11, 4)], [(10, 1)], [(12, 1), (13, 1)],
                                 [(12, 1), (13, 1), (14, 1)], [(10, 4)]]
        sent = []
        conn.send.side_effect = lambda data: sent.append(bytes(data)) or len(data)
        with patch.object(guest, 'select', poll=lambda: poll, POLLIN=1, POLLOUT=4,
                          POLLHUP=16, POLLRDHUP=8192, POLLERR=8), \
                patch.object(guest, 'signal', SIGKILL=9), patch.object(guest, 'terminate'), \
                patch.object(guest.os, 'set_blocking'), \
                patch.object(guest.os, 'write', return_value=1) as write, \
                patch.object(guest.os, 'read', side_effect=[b'out', b'err', b'', b'']):
            guest.pump(conn, proc, 14)
            write.assert_called_once_with(11, b'\xff')
            proc.stdin.close.assert_called_once()
            self.assertEqual(sent, [guest.packet(b'W', b'\x01') + guest.packet(b'O', b'out') + guest.packet(b'E', b'err')])
            conn.sendall.assert_called_once_with(guest.packet(b'X', struct.pack('!i', 23)))


if __name__ == '__main__':
    unittest.main()
