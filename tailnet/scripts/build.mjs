#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TAILNET_DIR = path.resolve(__dirname, '..');
const SYSTEM_DIR = path.join(TAILNET_DIR, 'system');
const VERSION_PKG = 'github.com/cosyeezz/cosyee/tailnet/internal/version.Version';
// wintun 固定版本，与 tailscale.com/tsconst/wintun 一致（v1.106.1）
const WINTUN = {
  version: '0.14.1',
  url: 'https://www.wintun.net/builds/wintun-0.14.1.zip',
  sha256: '07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51',
};

function parseArgs(argv) {
  const opts = {
    target: '',
    outDir: path.join(TAILNET_DIR, 'dist'),
    version: '',
    androidApi: '24',
    goBin: process.env.GO_BIN || 'go',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' || arg === '-t') opts.target = argv[++i];
    else if (arg === '--out-dir' || arg === '-o') opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--version') opts.version = argv[++i];
    else if (arg === '--android-api') opts.androidApi = argv[++i];
    else if (arg === '--go') opts.goBin = argv[++i];
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  return opts;
}

function readVersion() {
  return fs.readFileSync(path.join(TAILNET_DIR, 'VERSION'), 'utf8').trim();
}

function run(cmd, args, extraEnv = {}, cwd = TAILNET_DIR) {
  console.log(`> ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
}

function ldflags(version) {
  return `-s -w -X ${VERSION_PKG}=${version}`;
}

function findAndroidCC(apiLevel) {
  if (process.env.ANDROID_CC) return process.env.ANDROID_CC;
  const ndkRoot =
    process.env.ANDROID_NDK_HOME ||
    process.env.ANDROID_NDK_LATEST_HOME ||
    process.env.ANDROID_NDK_ROOT ||
    process.env.NDK_HOME;
  if (!ndkRoot) {
    throw new Error(
      'Android NDK not found. Set ANDROID_NDK_HOME (or ANDROID_NDK_LATEST_HOME / NDK_HOME / ANDROID_CC).',
    );
  }
  const prebuiltDir = path.join(ndkRoot, 'toolchains', 'llvm', 'prebuilt');
  if (!fs.existsSync(prebuiltDir)) {
    throw new Error(`NDK prebuilt toolchain dir not found: ${prebuiltDir}`);
  }
  const hosts = fs.readdirSync(prebuiltDir).filter((d) => !d.startsWith('.'));
  const ext = process.platform === 'win32' ? '.cmd' : '';
  for (const host of hosts) {
    const candidate = path.join(
      prebuiltDir,
      host,
      'bin',
      `aarch64-linux-android${apiLevel}-clang${ext}`,
    );
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate aarch64-linux-android${apiLevel}-clang${ext} under ${prebuiltDir}`,
  );
}

function buildWindowsX64(opts, version) {
  const out = path.join(opts.outDir, `cosyee-tailnet_${version}_windows_x64.exe`);
  run(
    opts.goBin,
    ['build', '-trimpath', '-ldflags', ldflags(version), '-o', out, './cmd/cosyee-tailnet'],
    { GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' },
  );
  return out;
}

function buildMacosArch(opts, version, arch, outPath) {
  run(
    opts.goBin,
    ['build', '-trimpath', '-ldflags', ldflags(version), '-o', outPath, './cmd/cosyee-tailnet'],
    { GOOS: 'darwin', GOARCH: arch, CGO_ENABLED: '0' },
  );
  return outPath;
}

function buildMacosUniversal(opts, version) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tailnet-macos-'));
  try {
    const amd64Bin = path.join(tmpDir, 'cosyee-tailnet-amd64');
    const arm64Bin = path.join(tmpDir, 'cosyee-tailnet-arm64');
    buildMacosArch(opts, version, 'amd64', amd64Bin);
    buildMacosArch(opts, version, 'arm64', arm64Bin);

    const out = path.join(opts.outDir, `cosyee-tailnet_${version}_macos_universal`);
    run('lipo', ['-create', '-output', out, amd64Bin, arm64Bin]);
    run('codesign', ['-s', '-', '-f', out]);
    fs.chmodSync(out, 0o755);
    return out;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function buildAndroidArm64(opts, version) {
  const cc = findAndroidCC(opts.androidApi);
  const out = path.join(opts.outDir, `libcosyee_tailnet_${version}_android_arm64.so`);
  const androidLdflags = `${ldflags(version)} -extldflags '-Wl,-soname,libcosyee_tailnet.so -Wl,-z,max-page-size=16384 -Wl,-z,common-page-size=16384'`;
  run(
    opts.goBin,
    [
      'build',
      '-buildmode=c-shared',
      '-trimpath',
      '-ldflags',
      androidLdflags,
      '-o',
      out,
      './cmd/cosyee-tailnet-android',
    ],
    {
      GOOS: 'android',
      GOARCH: 'arm64',
      CGO_ENABLED: '1',
      CC: cc,
    },
  );
  // Remove auto-generated .h header next to .so so outDir only contains release assets
  const headerPath = out.replace(/\.so$/, '.h');
  if (fs.existsSync(headerPath)) {
    fs.rmSync(headerPath);
  }
  return out;
}

// ───── 系统级 tailscaled（宿主机内置，替代官方客户端） ─────

function systemTailscaleVersion() {
  const goMod = fs.readFileSync(path.join(SYSTEM_DIR, 'go.mod'), 'utf8');
  const m = goMod.match(/^\s*tailscale\.com\s+v([^\s]+)/m);
  if (!m) throw new Error('Could not find tailscale.com version in tailnet/system/go.mod');
  return m[1];
}

function systemLdflags(version) {
  const ts = systemTailscaleVersion();
  return `-s -w -X tailscale.com/version.longStamp=${ts}-cosyee${version} -X tailscale.com/version.shortStamp=${ts}`;
}

function buildSystem(opts, version, pkg, goos, goarch, out, withCli, extraArgs = []) {
  const args = ['build', '-trimpath', ...extraArgs];
  if (withCli) args.push('-tags', 'ts_include_cli');
  args.push('-ldflags', systemLdflags(version), '-o', out, pkg);
  run(opts.goBin, args, { GOOS: goos, GOARCH: goarch, CGO_ENABLED: '0' }, SYSTEM_DIR);
  return out;
}

async function fetchWintunDll(outPath) {
  const res = await fetch(WINTUN.url);
  if (!res.ok) throw new Error(`下载 wintun 失败：HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha !== WINTUN.sha256) throw new Error(`wintun zip sha256 不匹配：${sha}`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-wintun-'));
  try {
    const zip = path.join(tmpDir, 'wintun.zip');
    fs.writeFileSync(zip, buf);
    // Windows / macOS 自带 bsdtar 能解 zip；Linux 用 unzip
    if (process.platform === 'linux') run('unzip', ['-q', zip, '-d', tmpDir]);
    else run('tar', ['-xf', zip, '-C', tmpDir]);
    fs.copyFileSync(path.join(tmpDir, 'wintun', 'bin', 'amd64', 'wintun.dll'), outPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return outPath;
}

// Windows：tailscaled.exe（服务）+ tailscale.exe（CLI，Windows 上按 argv0 切 CLI 不可靠，单独编）+ wintun.dll
async function buildSystemWindowsX64(opts, version) {
  const overlayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tailscale-overlay-'));
  try {
    const overlayFile = path.join(overlayDir, 'overlay.json');
    run(
      opts.goBin,
      ['run', './patch', '-out', overlayDir, '-overlay', overlayFile, '-go', opts.goBin],
      {},
      SYSTEM_DIR,
    );
    const overlayArgs = ['-modfile', path.join(overlayDir, 'cosyee-build.mod'), '-overlay', overlayFile];
    buildSystem(opts, version, 'tailscale.com/cmd/tailscaled', 'windows', 'amd64',
      path.join(opts.outDir, `cosyee-tailscaled_${version}_windows_x64.exe`), false, overlayArgs);
    buildSystem(opts, version, 'tailscale.com/cmd/tailscale', 'windows', 'amd64',
      path.join(opts.outDir, `cosyee-tailscale_${version}_windows_x64.exe`), false, overlayArgs);
  } finally {
    fs.rmSync(overlayDir, { recursive: true, force: true });
  }
  await fetchWintunDll(path.join(opts.outDir, `wintun_${version}_windows_x64.dll`));
}

// macOS：单个通用二进制，含 CLI（软链名为 tailscale 时按 argv0 进入 CLI）
function buildSystemMacosUniversal(opts, version) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tailscaled-macos-'));
  try {
    const bins = ['amd64', 'arm64'].map((arch) =>
      buildSystem(opts, version, 'tailscale.com/cmd/tailscaled', 'darwin', arch,
        path.join(tmpDir, `tailscaled-${arch}`), true));
    const out = path.join(opts.outDir, `cosyee-tailscaled_${version}_macos_universal`);
    run('lipo', ['-create', '-output', out, ...bins]);
    run('codesign', ['-s', '-', '-f', out]);
    fs.chmodSync(out, 0o755);
    return out;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.target) {
    console.error(
      [
        'Usage: node build.mjs --target <target> [--out-dir <dir>] [--version <ver>] [--android-api 24] [--go <go-bin>]',
        'Targets: windows-x64 | macos-amd64 | macos-arm64 | macos-universal | android-arm64 | system-windows-x64 | system-macos-universal',
      ].join('\n'),
    );
    process.exit(opts.help ? 0 : 1);
  }

  const version = opts.version || readVersion();
  fs.mkdirSync(opts.outDir, { recursive: true });

  switch (opts.target) {
    case 'windows-x64':
      buildWindowsX64(opts, version);
      break;
    case 'macos-amd64':
      buildMacosArch(
        opts,
        version,
        'amd64',
        path.join(opts.outDir, `cosyee-tailnet_${version}_macos_amd64`),
      );
      break;
    case 'macos-arm64':
      buildMacosArch(
        opts,
        version,
        'arm64',
        path.join(opts.outDir, `cosyee-tailnet_${version}_macos_arm64`),
      );
      break;
    case 'macos-universal':
      buildMacosUniversal(opts, version);
      break;
    case 'android-arm64':
      buildAndroidArm64(opts, version);
      break;
    case 'system-windows-x64':
      await buildSystemWindowsX64(opts, version);
      break;
    case 'system-macos-universal':
      buildSystemMacosUniversal(opts, version);
      break;
    default:
      console.error(`Unsupported target: ${opts.target}`);
      process.exit(1);
  }
}

main().catch((e) => {
  console.error(e?.message || e);
  process.exit(1);
});
