import { spawn } from 'node:child_process'
import { isIPv4 } from 'node:net'
import { createInterface } from 'node:readline'

const helper = '/Library/PrivilegedHelperTools/com.cosyee.direct-apply'

// 入参只能来自本轮对端实收的保端口候选。特权侧会再独立检查。
export async function applyDirectEndpoint(endpoint: string): Promise<{
  commit(): Promise<void>
  rollback(): Promise<void>
}> {
  const match = typeof endpoint === 'string' && /^([\d.]{7,15}):([1-9]\d{4})$/.exec(endpoint)
  if (!match || !isIPv4(match[1]) || +match[2] < 10240 || +match[2] > 65535) {
    throw new Error('需要公网 IPv4 和 10240–65535 端口')
  }
  const [a, b, c] = match[1].split('.').map(Number)
  if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)) throw new Error('拒绝非公网直连端点')
  if (process.platform !== 'darwin') throw new Error('当前平台没有可验证的直连修复助手')

  // 不弹授权、不传脚本或参数；仅限管理员预装并明确授权的无参数助手。
  const child = spawn('/usr/bin/sudo', ['-n', '--', helper], {
    cwd: '/', detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  })
  let ready!: () => void
  let fail!: (error: Error) => void
  const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject })
  let last = ''
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    last = line
    if (line === 'READY') ready()
  })
  // 父进程不杀助手；断管或超时由持有备份的助手自主恢复。
  child.stdin.on('error', () => child.stdin.destroy())
  const result = new Promise<string>(resolve => {
    const timer = setTimeout(() => {
      child.stdin.destroy()
      lines.close()
      child.stdout.destroy()
      child.unref()
      resolve('UNKNOWN')
    }, 60_000)
    child.once('error', () => { clearTimeout(timer); resolve('DENIED') })
    child.once('close', code => {
      clearTimeout(timer)
      resolve(code === 0 ? last : last === 'BLOCKED' ? 'BLOCKED' : 'UNKNOWN')
    })
  })
  void result.then(status => fail(new Error(status === 'BLOCKED' || status === 'DENIED'
    ? '直连助手未获授权、忙碌或配置/版本不受支持'
    : status === 'RESTORED' ? '直连修复失败，已恢复' : '直连助手未确认恢复状态，请人工核查，禁止叠加修改')))
  child.stdin.write(`${endpoint}\n`)
  await started

  let decision: string | undefined
  async function finish(action: 'COMMIT' | 'ROLLBACK') {
    if (decision && decision !== action) {
      // 验收器在 commit 超时后也会请求恢复；只认助手已完成的恢复回执。
      if (action === 'ROLLBACK' && await result === 'RESTORED') return
      throw new Error('直连修复已有相反决定，无法确认新的操作')
    }
    if (!decision) {
      decision = action
      if (!child.stdin.destroyed) child.stdin.end(`${action}\n`)
    }
    const status = await result
    if (status === 'RESTORED' && action === 'COMMIT') throw new Error('直连修复未提交，已恢复')
    if (status !== (action === 'COMMIT' ? 'COMMITTED' : 'RESTORED')) {
      throw new Error('直连修复结果未知或回滚失败，请人工核查，禁止叠加修改')
    }
  }
  return { commit: () => finish('COMMIT'), rollback: () => finish('ROLLBACK') }
}
