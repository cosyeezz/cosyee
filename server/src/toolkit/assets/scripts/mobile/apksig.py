#!/usr/bin/env python3
"""打印 APK 的签名证书 SHA-256（v1 / v2 / v3 都认）。

用途：侧载系统应用（Chrome / WebView / GMS 系）前，确认下载来的包和机上已装的那份
同签名。Android 要求更新包与已装包签名一致，不一致会 INSTALL_FAILED_UPDATE_INCOMPATIBLE，
所以签名一致 == 包没被动过。platform-tools 不带 apksigner，故自己解。

    python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/apksig.py" some.apk
    adb pull /system/app/Chrome/Chrome.apk /tmp/x/ && python3 -I "{{TOOLKIT_DIR}}/scripts/mobile/apksig.py" /tmp/x/Chrome.apk
"""
import hashlib
import re
import struct
import subprocess
import sys
import zipfile

V2_ID = 0x7109871A
V3_ID = 0xF05368C0
MAGIC = b'APK Sig Block 42'


def fp(der):
    h = hashlib.sha256(der).hexdigest().upper()
    return ':'.join(h[i:i + 2] for i in range(0, 64, 2))


def subject(der):
    try:
        out = subprocess.run(
            ['openssl', 'x509', '-inform', 'DER', '-noout', '-subject'],
            input=der, capture_output=True, timeout=20)
        return out.stdout.decode().strip()
    except Exception:
        return ''


def lenpref(b, off):
    n = struct.unpack_from('<I', b, off)[0]
    return b[off + 4:off + 4 + n], off + 4 + n


def seq(b):
    off = 0
    while off < len(b):
        item, off = lenpref(b, off)
        yield item


def v1_certs(path):
    with zipfile.ZipFile(path) as z:
        for name in z.namelist():
            if name.upper().startswith('META-INF/') and name.upper().endswith(('.RSA', '.DSA', '.EC')):
                out = subprocess.run(
                    ['openssl', 'pkcs7', '-inform', 'DER', '-print_certs'],
                    input=z.read(name), capture_output=True, timeout=30)
                if out.returncode != 0:
                    continue
                # pkcs7 里可能是整条证书链：必须逐张 PEM 拆开各自算哈希，
                # 把多张证书的 DER 拼起来哈希会得出一个谁都不是的假指纹（踩过）
                for pem in re.findall(
                        r'-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----',
                        out.stdout.decode('utf-8', 'replace'), re.S):
                    der = subprocess.run(
                        ['openssl', 'x509', '-outform', 'DER'],
                        input=pem.encode(), capture_output=True, timeout=20).stdout
                    if der:
                        yield 'v1', der


def block_certs(path):
    data = open(path, 'rb').read()
    i = data.rfind(b'PK\x05\x06')
    if i < 0:
        print('  不是有效 zip（下载截断？先验 zipfile 能否打开）')
        return
    cd_off = struct.unpack_from('<I', data, i + 16)[0]
    if data[cd_off - 16:cd_off] != MAGIC:
        return
    size = struct.unpack_from('<Q', data, cd_off - 24)[0]
    p, end = cd_off - size - 8 + 8, cd_off - 24
    blocks = {}
    while p < end:
        ln = struct.unpack_from('<Q', data, p)[0]
        pid = struct.unpack_from('<I', data, p + 8)[0]
        blocks[pid] = data[p + 12:p + 8 + ln]
        p += 8 + ln
    for pid, label in ((V3_ID, 'v3'), (V2_ID, 'v2')):
        if pid not in blocks:
            continue
        signers, _ = lenpref(blocks[pid], 0)
        for s in seq(signers):
            signed_data, _ = lenpref(s, 0)
            _digests, off = lenpref(signed_data, 0)
            certs, _ = lenpref(signed_data, off)
            for der in seq(certs):
                yield label, der


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    path = sys.argv[1]
    try:
        with zipfile.ZipFile(path) as z:
            n = len(z.namelist())
        print(f'  zip 完整，{n} 个条目')
    except Exception as e:
        print(f'  zip 打不开：{e}')
        return 1
    found = False
    for label, der in list(block_certs(path)) + list(v1_certs(path)):
        found = True
        print(f'  {label} 签名证书 sha256 = {fp(der)}')
        s = subject(der)
        if s:
            print(f'       {s}')
    if not found:
        print('  没找到任何签名')
        return 1
    return 0


sys.exit(main())
