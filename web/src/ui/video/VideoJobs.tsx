// 视频理解任务卡：会话流末尾显示本会话（及未带会话）的视频任务进度，可取消；完成后淡出，出错的保留到手动关闭。
// 数据来自 WS video.job 推送；挂载和断线重连时补拉一次 /api/video/status 里的进行中任务。
// 进退场动画是本组件自己的 CSS，不随「减少动态效果」关闭。
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { VideoJobView } from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { scheduleIdle } from '../../core/idle';
import { isFinished, pruneVideoJobs, upsertVideoJob, VIDEO_DONE_LINGER_MS, visibleVideoJobs, waitRemaining } from '../../core/reducer/video';
import { Icon } from '../icons/Icon';
import './VideoJobs.css';

/** 退场动画时长（与 CSS 保持一致） */
const LEAVE_MS = 280;

const PLATFORM_NAME: Record<VideoJobView['platform'], string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  douyin: '抖音',
  xiaohongshu: '小红书',
  bilibili: 'B站',
  generic: '链接',
  file: '本地文件',
};

function stageText(j: VideoJobView, now: number): string {
  const pct = j.pct != null ? ` ${Math.round(j.pct)}%` : '';
  switch (j.stage) {
    case 'queued': return '排队中';
    case 'installing': return j.detail || '安装组件';
    case 'waiting': return `等待平台间隔 ${Math.ceil(waitRemaining(j, now) / 1000)} 秒`;
    case 'opening': return '打开页面';
    case 'downloading': return `下载${pct}`;
    case 'frames': return '抽取关键帧';
    case 'transcribing': return `转写语音${pct}`;
    case 'done': return '完成';
    case 'error': return '失败';
    case 'cancelled': return '已取消';
  }
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

function titleOf(j: VideoJobView): string {
  if (j.title) return j.title;
  return j.platform === 'file' ? baseName(j.source) : j.source;
}

export function VideoJobs({ sessionKey }: { sessionKey: string | null }) {
  const [jobs, setJobs] = useState<VideoJobView[]>([]);
  const [now, setNow] = useState(() => Date.now());
  /** 用户手动关闭的任务：id → 关闭时刻（先播退场再移除） */
  const [dismissed, setDismissed] = useState<Map<string, number>>(() => new Map());

  useEffect(() => {
    let alive = true;
    const pull = () => {
      api.videoStatus()
        .then((s) => { if (alive) setJobs((l) => s.jobs.reduce(upsertVideoJob, l)); })
        .catch(() => { /* 老服务端没有这个接口 */ });
    };
    const cancelIdle = scheduleIdle(pull, { delayMs: 400, timeoutMs: 2000 });
    const off = socket.on((m) => {
      if (m.t === 'video.job') setJobs((l) => upsertVideoJob(l, m.job));
    });
    const offRe = socket.onReconnect(pull);
    return () => { alive = false; cancelIdle(); off(); offRe(); };
  }, []);

  const visible = useMemo(() => visibleVideoJobs(jobs, sessionKey), [jobs, sessionKey]);

  // 有倒计时 / 待淡出的任务时每 250ms 刷新一次
  const needTick = visible.some((j) => j.stage === 'waiting' || j.stage === 'done' || j.stage === 'cancelled') || dismissed.size > 0;
  useEffect(() => {
    if (!needTick) return;
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [needTick]);

  // 到期的从列表里真正删掉
  useEffect(() => {
    const gone = new Set<string>();
    for (const [id, at] of dismissed) if (now - at >= LEAVE_MS) gone.add(id);
    setJobs((l) => {
      const next = pruneVideoJobs(l, now, gone);
      return next.length === l.length ? l : next;
    });
    if (gone.size) setDismissed((d) => { const n = new Map(d); for (const id of gone) n.delete(id); return n; });
  }, [now]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!visible.length) return null;
  return (
    <div className="cz-vjobs" aria-live="polite">
      {visible.map((j) => {
        const dismissAt = dismissed.get(j.id);
        const leaving = dismissAt !== undefined || ((j.stage === 'done' || j.stage === 'cancelled') && now - j.updatedAt >= VIDEO_DONE_LINGER_MS - LEAVE_MS);
        return (
          <VideoJobCard
            key={j.id}
            job={j}
            now={now}
            leaving={leaving}
            onCancel={() => { void api.cancelVideoJob(j.id).catch(() => { /* 任务已结束 */ }); }}
            onDismiss={() => { setDismissed((d) => new Map(d).set(j.id, Date.now())); setNow(Date.now()); }}
          />
        );
      })}
    </div>
  );
}

const VideoJobCard = memo(function VideoJobCard({
  job: j,
  now,
  leaving,
  onCancel,
  onDismiss,
}: {
  job: VideoJobView;
  now: number;
  leaving: boolean;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const finished = isFinished(j);
  const determinate = j.pct != null && (j.stage === 'downloading' || j.stage === 'transcribing' || j.stage === 'installing');
  const pct = j.stage === 'done' ? 100 : determinate ? Math.max(2, Math.min(100, j.pct!)) : 0;
  // 阶段切换时让文字重新入场
  const stageKey = useRef(0);
  const lastStage = useRef(j.stage);
  if (lastStage.current !== j.stage) { lastStage.current = j.stage; stageKey.current += 1; }

  return (
    <div
      className={`cz-vjob cz-vjob--${j.stage}${leaving ? ' is-leaving' : ''}`}
      role="status"
      {...(leaving ? { 'aria-hidden': true } : {})}
    >
      <div className="cz-vjob__inner">
        <div className="cz-vjob__row">
          <span className="cz-vjob__icon" aria-hidden="true">
            <Icon name={j.stage === 'error' ? 'alert' : 'video'} size={15} />
          </span>
          <span className="cz-vjob__platform">{PLATFORM_NAME[j.platform]}</span>
          <span className="cz-vjob__title" title={j.source}>{titleOf(j)}</span>
          {!finished ? (
            <button type="button" className="cz-vjob__btn" onClick={onCancel} title="取消这个视频任务">取消</button>
          ) : j.stage === 'error' ? (
            <button type="button" className="cz-vjob__close" onClick={onDismiss} aria-label="关闭" title="关闭">
              <Icon name="close" size={12} />
            </button>
          ) : null}
        </div>
        <div className="cz-vjob__meta">
          <span key={stageKey.current} className="cz-vjob__stage">
            {j.stage === 'done' && <Icon name="check" size={12} />}
            {stageText(j, now)}
          </span>
          {j.detail && j.stage !== 'installing' && !finished && <span className="cz-vjob__detail">{j.detail}</span>}
        </div>
        {j.stage === 'error' && j.error && (
          <div className="cz-vjob__error">
            <p>{j.error.message}</p>
            {j.error.hint && <p className="cz-vjob__hint">{j.error.hint}</p>}
          </div>
        )}
        {j.stage !== 'error' && j.stage !== 'cancelled' && (
          <div className={`cz-vjob__bar${determinate || j.stage === 'done' ? '' : ' is-indeterminate'}`}>
            <span className="cz-vjob__fill" style={determinate || j.stage === 'done' ? { transform: `scaleX(${pct / 100})` } : undefined} />
          </div>
        )}
      </div>
    </div>
  );
});
