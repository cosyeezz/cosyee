#!/usr/bin/env python3
"""电脑 上的 TCP 中转，配合 adb reverse 让手机借 电脑 的网络去连它自己到不了的地址（如 SOCKS5 代理）。

用法:
    python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/usb-relay.py" 11337=1.2.3.4:1337 11338=5.6.7.8:1337
    adb reverse tcp:11337 tcp:11337        # 手机访问 127.0.0.1:11337 == 电脑 连 1.2.3.4:1337

前台跑，Ctrl+C 结束（别放后台任务里，会被运行时限杀掉）。拔掉 USB 即失效，只适合临时验证。
"""
import socket
import sys
import threading


def pipe(a, b):
    try:
        while True:
            d = a.recv(65536)
            if not d:
                break
            b.sendall(d)
    except OSError:
        pass
    finally:
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            s.close()


def handle(c, dst):
    try:
        u = socket.create_connection(dst, timeout=15)
    except OSError as e:
        print("上游连不上 %s:%d: %s" % (dst[0], dst[1], e), flush=True)
        c.close()
        return
    threading.Thread(target=pipe, args=(c, u), daemon=True).start()
    threading.Thread(target=pipe, args=(u, c), daemon=True).start()


def serve(port, dst):
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", port))
    s.listen(64)
    print("监听 127.0.0.1:%d -> %s:%d" % (port, dst[0], dst[1]), flush=True)
    while True:
        c, _ = s.accept()
        handle(c, dst)


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    for spec in argv:
        try:
            lport, dest = spec.split("=", 1)
            host, dport = dest.rsplit(":", 1)
            threading.Thread(target=serve, args=(int(lport), (host, int(dport))), daemon=True).start()
        except ValueError:
            print("参数格式应为 本地端口=目标主机:目标端口，收到: %s" % spec)
            return 2
    print("别忘了: adb reverse tcp:<本地端口> tcp:<本地端口>", flush=True)
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        print("\n已停止")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
