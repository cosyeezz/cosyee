import type { DelegateJobs } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';

/** 执行层测试单独等待受理回执对应的代次，不把异步受理当作成功。 */
export async function runTask(jobs: DelegateJobs, ctx: DelegateCtx, toolUseId: string,
  args: { type: string; prompt: string; description: string } | { session_id: string; message: string }) {
  const receipt = await jobs.callTool('type' in args ? 'AgentStart' : 'AgentAppend', args, ctx, toolUseId, new AbortController().signal);
  if (receipt.isError) return { isError: true, error: receipt.content[0].text };
  const { session_id, task_id } = JSON.parse(receipt.content[0].text);
  const job = jobs['table'].find(session_id);
  if (!job || job.taskId !== task_id) throw new Error('找不到已受理的任务');
  const outcome = await job.gen.done;
  return { isError: outcome.state === 'error' ? true : undefined, outcome };
}
