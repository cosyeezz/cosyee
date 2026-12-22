// 会话头像：立绘按「引擎 / 状态」取图，外侧叠共用的状态角标。SVG 含渐变与裁剪 id 和小尺寸规则，必须用 <img>，不能内联。
import type { CSSProperties } from 'react'
import type { DelegateBackendId, SessionSummary } from '@cosyee/shared'
import './SessionAvatar.css'

const art = import.meta.glob<string>('./portraits/**/*.svg', { eager: true, query: '?url', import: 'default' })
export const ENGINE_LABEL: Record<DelegateBackendId, string> = {
  claude: 'Claude', agy: 'Agy', pi: 'Pi', codex: 'Codex', kirocli: 'Kiro', codebuddy: 'CodeBuddy', dsh: 'DSH',
}
const labels = {
  idle: '空闲', running: '执行中', waiting: '等待后台', attention: '需要你处理',
  error: '出错停下，待处理', retry: '等待自动重试', unread: '有新回复',
}

const src = (name: string) => {
  const url = art[`./portraits/${name}.svg`]
  if (!url) throw new Error(`缺少会话头像素材：${name}`)
  return url
}

export const avatarEngine = (engine?: DelegateBackendId) =>
  typeof engine === 'string' && Object.hasOwn(ENGINE_LABEL, engine) ? engine : 'claude'

/** 只标识引擎，状态由所在区域的文字表达。 */
export function SessionPortrait({ engine, size }: { engine?: DelegateBackendId; size: number }) {
  const kind = avatarEngine(engine)
  return (
    <img className="ui-avatar ui-session-portrait" data-engine={kind} src={src(`${kind}/idle`)}
      width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  )
}

type Props = {
  engine?: DelegateBackendId
  dot: SessionSummary['dot']
  compact?: boolean
  seed?: string
}

export function SessionAvatar({ engine, dot, compact, seed = '' }: Props) {
  const kind = avatarEngine(engine)
  const state = dot ?? 'idle'
  // Keep the motion out of phase across rows without timers or random values on render.
  let hash = 0
  for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) & 255
  const phase = { '--phase': `-${hash * 17}ms` } as CSSProperties
  const size = compact ? 22 : 28
  return (
    <span className={compact ? 'ui-avatar ui-session-avatar is-compact' : 'ui-avatar ui-session-avatar'}
      data-engine={kind} data-state={state} style={phase} role="img"
      aria-label={`${ENGINE_LABEL[kind]}，${labels[state]}`}>
      <img className="portrait" src={src(`${kind}/${state}`)} width={size} height={size} alt="" draggable={false} />
      {state !== 'idle' && (
        <span className="corner">
          <img className="signal" src={src(`mark/${state}`)} alt="" draggable={false} />
          {state === 'running' && <>
            <img className="beat sides" src={src('mark/running-sides')} alt="" draggable={false} />
            <img className="beat" src={src('mark/running-mid')} alt="" draggable={false} />
          </>}
        </span>
      )}
    </span>
  )
}
