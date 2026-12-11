import { createHash } from 'node:crypto';
import type { ScheduleJudge, ScheduleTaskRun } from '@cosyee/shared';

export type ExecutionResult = Pick<ScheduleTaskRun, 'status' | 'summary' | 'output' | 'sessionId'> & {
  exitCode?: number;
  accountId?: string;
};

export type AgentReport = { status: 'ok' | 'fail' | 'attention'; summary?: string };

export function outputFingerprint(text: string): string {
  const normal = text
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi, '')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '')
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, '')
    .replace(/\d{6,}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha1').update(normal).digest('hex');
}

export function judgeResult(
  judge: ScheduleJudge, result: ExecutionResult, previous?: string,
): ExecutionResult & { changed?: boolean; fingerprint?: string } {
  if (judge.type === 'match' && (result.exitCode !== undefined || result.status === 'ok')) {
    const matched = new RegExp(judge.pattern, judge.flags).test(result.output ?? result.summary ?? '');
    return { ...result, status: matched ? 'ok' : 'fail', summary: matched ? '输出匹配' : '输出未匹配正则表达式' };
  }
  if (judge.type === 'change' && result.status === 'ok') {
    const fingerprint = outputFingerprint(result.output ?? result.summary ?? '');
    const changed = fingerprint !== previous;
    return { ...result, fingerprint, changed, status: changed ? 'attention' : 'ok' };
  }
  return result;
}
