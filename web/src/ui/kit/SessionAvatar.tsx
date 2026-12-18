import type { CSSProperties } from 'react'
import type { SessionSummary } from '@cosyee/shared'
import claude from './portraits/claude.svg'
import agy from './portraits/agy.svg'
import pi from './portraits/pi.svg'
import codex from './portraits/codex.svg'
import './SessionAvatar.css'

const portraits = { claude, agy, pi, codex }
const names = { claude: 'Claude', agy: 'Agy', pi: 'Pi', codex: 'Codex' }
const labels = {
  idle: '空闲', running: '执行中', waiting: '等待后台', attention: '需要你处理',
  error: '出错停下，待处理', retry: '等待自动重试', unread: '有新回复',
}

const gaze = <path d="M12 15.7v2.5m8-2.5v2.5" strokeWidth="2.65" />
const expressions = {
  retry: <><path d="M10.5 15.5 13 17l-2.5 1.5M20 15.7v2.5" strokeWidth="2.1" /><path d="M15 20.8q1-1.1 2 0" /></>,
  idle: <>{gaze}<path d="M14.3 20.2q1.7 1.9 3.4 0" /></>,
  running: <path d="M15 20.7h2" />,
  attention: <><g transform="translate(0.65 -0.7)">{gaze}</g><path d="M17.1 20.7a1.1 1.1 0 1 1-2.2 0 1.1 1.1 0 0 1 2.2 0" fill="currentColor" stroke="none" /></>,
  error: <><path d="m10 14.8 3 1.5m9-1.5-3 1.5M12.2 16.5v1.2m7.6-1.2v1.2" strokeWidth="2.15" /><path d="M14.3 21q1.7-2 3.4 0" /></>,
  unread: <path d="M10 17q2-4 4 0m4 0q2-4 4 0m-8 3q2 2.6 4 0" />,
  waiting: <path d="M10 17q2 2 4 0m4 0q2 2 4 0m-7 3.5h2" />,
}

// Each symbol keeps a different silhouette even when motion and color are unavailable.
const marks = {
  idle: null,
  running: (
    <rect x="18.8" y="20" width="13" height="11.5" rx="4.5" fill="color-mix(in srgb, var(--dot-running) 66%, black)" />
  ),
  waiting: (
    <g>
      <rect x="20" y="18.8" width="11.5" height="12.8" rx="3.6" fill="color-mix(in srgb, var(--text-2) 65%, black)" />
      <path d="M23.3 21.7h5q0 2.2-2.5 3.5 2.5 1.3 2.5 3.5h-5q0-2.2 2.5-3.5-2.5-1.3-2.5-3.5Z" stroke="white" fill="none" strokeWidth="1.5" />
    </g>
  ),
  attention: (
    <g>
      <path d="M25 0.5q6.5 0 6.5 6.1t-6.5 6h-1l-3.6 2 .5-3.3Q18.6 9.7 18.6 6.6 18.6.5 25 .5Z" fill="color-mix(in srgb, var(--warn) 77%, white)" />
      <path d="M22.9 4.7C23.3 2 27.6 2.2 27.3 4.8c-.1 1.4-2.2 1.5-2.2 3M25.1 10v.1" fill="none" stroke="black" strokeWidth="1.95" />
    </g>
  ),
  error: (
    <g>
      <path fill="color-mix(in srgb, var(--danger, var(--warn)) 82%, black)" d="M22.8 1h5.4l3.3 3.3v5.4L28.2 13h-5.4l-3.3-3.3V4.3Z" />
      <path d="M25.5 3.8v3.6m0 2.6v.1" stroke="white" strokeWidth="2.25" />
    </g>
  ),
  retry: (
    <g>
      <circle cx="25.2" cy="25.2" r="6.4" fill="color-mix(in srgb, var(--warn) 84%, white)" />
      <path d="M28.6 25.9a3.5 3.5 0 1 1-.5-2.6m.3-2.5.1 2.9-2.9-.2" fill="none" stroke="black" strokeWidth="1.65" />
    </g>
  ),
  unread: (
    <g>
      <rect x="18.2" y="20.7" width="13.4" height="10" rx="2.6" fill="color-mix(in srgb, var(--dot-unread, var(--accent)) 56%, black)" />
      <path d="m20.4 23.4 4.5 3.4 4.5-3.4" fill="none" stroke="white" strokeWidth="1.7" />
    </g>
  ),
}

type Props = {
  engine?: SessionSummary['engine']
  dot: SessionSummary['dot']
  compact?: boolean
  seed?: string
}

export function SessionAvatar({ engine, dot, compact, seed = '' }: Props) {
  const kind = engine === 'agy' || engine === 'pi' || engine === 'codex' ? engine : 'claude'
  const state = dot ?? 'idle'
  // Keep the motion out of phase across rows without timers or random values on render.
  let hash = 0
  for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) & 255
  const phase = { '--phase': `-${hash * 17}ms` } as CSSProperties
  const size = compact ? 22 : 28
  const canvas = {
    viewBox: '0 0 32 32', width: size, height: size, 'aria-hidden': true, focusable: false,
    strokeLinecap: 'round', strokeLinejoin: 'round',
  } as const
  const ink = {
    color: kind === 'codex' ? 'lightcyan' : 'midnightblue',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.75,
    transform: kind === 'codex' ? 'translate(0 0.6)' : undefined,
  }
  return (
    <span className={compact ? 'ui-avatar ui-session-avatar is-compact' : 'ui-avatar ui-session-avatar'}
      data-engine={kind} data-state={state} style={phase} role="img"
      aria-label={`${names[kind]}，${labels[state]}`}>
      <svg {...canvas} className="portrait">
        <image href={portraits[kind]} width="32" height="32" />
        <g {...ink}>{expressions[state]}</g>
      </svg>
      {state === 'running' && <svg {...canvas} className="avatar-look"><g {...ink}>{gaze}</g></svg>}
      {marks[state] && <svg {...canvas} className="signal">{marks[state]}</svg>}
      {state === 'running' && (
        <>
          <svg {...canvas} className="beat sides">
            <path d="M22.2 24.8v3M28.4 24.1v3.6" stroke="white" strokeWidth="1.85" />
          </svg>
          <svg {...canvas} className="beat">
            <path d="M25.3 22.8v6" stroke="white" strokeWidth="1.85" />
          </svg>
        </>
      )}
    </span>
  )
}
