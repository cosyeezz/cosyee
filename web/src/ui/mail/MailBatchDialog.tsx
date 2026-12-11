// 按条件批量归档确认弹窗：先调 dryRun 显示命中数量，再确认执行。
// 支持：归档发件人全部邮件、归档发件人 30 天前邮件、侧栏分类一键清理（7/30/90 天前）。
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MailBatchFilter,
  MailBatchRequest,
  MailBatchResult,
  MailCategoryFilter,
} from '@cosyee/shared';
import { Button, Dialog, SegmentedControl, type DialogHandle } from '../kit';

export type MailBatchTarget =
  | { kind: 'sender-all'; fromAddr: string; fromLabel: string; accountId?: string }
  | { kind: 'sender-old'; fromAddr: string; fromLabel: string; days: number; accountId?: string }
  | { kind: 'category-clean'; category: MailCategoryFilter; categoryName: string; accountId?: string };

export interface MailBatchDialogProps {
  target: MailBatchTarget;
  onBatch: (req: MailBatchRequest) => Promise<MailBatchResult>;
  onDone: (result: MailBatchResult, label: string) => void;
  onClose: () => void;
}

const DAY_ITEMS = [
  { value: '7', label: '7 天前' },
  { value: '30', label: '30 天前' },
  { value: '90', label: '90 天前' },
] as const;

const DAY_MS = 86_400_000;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function MailBatchDialog({ target, onBatch, onDone, onClose }: MailBatchDialogProps) {
  const dlgRef = useRef<DialogHandle>(null);
  const [days, setDays] = useState<number>(target.kind === 'sender-old' ? target.days : 30);
  const [matched, setMatched] = useState<number | null>(null);
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const seqRef = useRef(0);

  // 固定本次打开时的基准时间，避免 dryRun 与实际执行时间漂移
  const [baseNow] = useState(() => Date.now());

  const filter = useMemo<MailBatchFilter>(() => {
    const f: MailBatchFilter = {};
    if (target.accountId) f.accountId = target.accountId;
    if (target.kind === 'sender-all') {
      f.fromAddr = target.fromAddr;
    } else if (target.kind === 'sender-old') {
      f.fromAddr = target.fromAddr;
      f.before = baseNow - target.days * DAY_MS;
    } else {
      f.category = target.category;
      f.before = baseNow - days * DAY_MS;
    }
    return f;
  }, [target, days, baseNow]);

  useEffect(() => {
    const seq = ++seqRef.current;
    setChecking(true);
    setMatched(null);
    setErr(null);
    onBatch({ action: 'archive', filter, dryRun: true })
      .then((res) => {
        if (seq !== seqRef.current) return;
        setMatched(res.matched);
      })
      .catch((e) => {
        if (seq !== seqRef.current) return;
        setErr(errText(e));
      })
      .finally(() => {
        if (seq === seqRef.current) setChecking(false);
      });
  }, [filter, onBatch]);

  const title = target.kind === 'category-clean'
    ? `清理「${target.categoryName}」`
    : target.kind === 'sender-all'
      ? '归档该发件人全部邮件'
      : `归档 ${target.days} 天前的邮件`;

  const desc = target.kind === 'category-clean'
    ? `归档「${target.categoryName}」分类中 ${days} 天前的邮件`
    : target.kind === 'sender-all'
      ? `归档来自 ${target.fromLabel}（${target.fromAddr}）的全部邮件`
      : `归档来自 ${target.fromLabel}（${target.fromAddr}）在 ${target.days} 天前的邮件`;

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await onBatch({ action: 'archive', filter });
      onDone(res, title);
      dlgRef.current?.leave();
    } catch (e) {
      setErr(errText(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      ref={dlgRef}
      title={title}
      size="sm"
      dismiss="outside"
      busy={busy}
      onClose={onClose}
      footer={(d) => (
        <>
          <Button variant="ghost" disabled={busy} onClick={() => d.close()}>取消</Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={checking || matched === null || matched === 0}
            onClick={() => void submit()}
          >
            {matched && matched > 0 ? `归档 ${matched} 封` : '归档'}
          </Button>
        </>
      )}
    >
      <div className="cz-mail-batch-dlg">
        <p className="cz-mail-batch-dlg__desc">{desc}</p>
        {target.kind === 'category-clean' && (
          <div className="cz-mail-batch-dlg__seg">
            <span className="cz-mail-batch-dlg__label">时间范围</span>
            <SegmentedControl
              size="sm"
              aria-label="清理时间范围"
              items={DAY_ITEMS}
              value={String(days)}
              disabled={busy}
              onChange={(v) => setDays(Number(v))}
            />
          </div>
        )}
        <div className="cz-mail-batch-dlg__count" role="status" aria-live="polite">
          {checking ? (
            <span>正在统计符合条件的邮件…</span>
          ) : err ? (
            <span className="cz-mail-err">{err}</span>
          ) : matched === 0 ? (
            <span>没有符合条件的邮件</span>
          ) : (
            <span>预计归档 <b>{matched}</b> 封邮件</span>
          )}
        </div>
        <p className="cz-mail-batch-dlg__hint">仅本地归档，不会删除服务器邮件；可随时在「已归档」中恢复。</p>
      </div>
    </Dialog>
  );
}
