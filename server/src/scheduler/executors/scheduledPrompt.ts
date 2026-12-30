export interface AgentRun {
  id: string;
  taskName: string;
  number: number;
  backendAccount?: string;
  machine?: string;
  signal: AbortSignal;
  onSession: (id: string, accountId?: string) => void;
}

export function scheduledPrompt(prompt: string, run: AgentRun, toolkitCommand: string) {
  return prompt + '\n\n这是定时任务「' + run.taskName + '」第 ' + run.number +
    ' 次运行（runId=' + run.id + '）。完成后执行 ' + toolkitCommand +
    ' schedule report --run ' + run.id + ' --status ok|fail|attention --summary "<一句话结果>" 汇报。';
}
