import fs from 'node:fs';
import path from 'node:path';
import { DESC_TOTAL_BUDGET, SKILL_TYPE_LIMITS, type SkillConflictJob, type SkillConflictReport } from '@cosyee/shared';
import { writeJsonAtomicSync } from '../state.js';
import { countChars } from './budget.js';
import { parsePickedSkill, routingPrompt, runWithConcurrency, SYSTEM_PROMPT, TRIGGER_EVAL_CONCURRENCY,
  type OneShotModelFn, type VisibleSkills } from './triggerEval.js';

type Pair = SkillConflictReport['pairs'][number];
const scanPrompt = '根据 skill 名称和描述寻找最多 10 对疑似触发重叠。只输出 JSON 数组，每项含 a、b（不同的清单名）、reason、queries。每对写 2–3 条双方都可能响应的用户请求，每条含 query、owner（应归属的一方名称，不明确用 null）。';

function parsePairs(raw: string, visible: VisibleSkills): Pair[] {
  const pairs = JSON.parse(raw.trim());
  const names = new Map(visible.catalog.map(s => [s.name, s.target]));
  if (!Array.isArray(pairs) || pairs.length > 10) throw new Error('疑似重叠必须是最多 10 对的数组');
  return pairs.map(p => {
    if (!p || !names.has(p.a) || !names.has(p.b) || p.a === p.b || typeof p.reason !== 'string' ||
        !Array.isArray(p.queries) || p.queries.length < 2 || p.queries.length > 3) throw new Error('重叠项格式错误');
    const queries = p.queries.map((q: { query: string; owner: string | null }) => {
      if (!q || typeof q.query !== 'string' || !q.query.trim() || ![null, p.a, p.b].includes(q.owner)) throw new Error('重叠请求格式错误');
      return { query: q.query, owner: q.owner, picks: Object.create(null), runs: 3 };
    });
    return { a: p.a, b: p.b, aTarget: names.get(p.a), bTarget: names.get(p.b), reason: p.reason, confirmed: false, queries };
  });
}

export class TriggerConflicts {
  private job: SkillConflictJob = { status: 'idle', done: 0, total: 0 };
  private controller?: AbortController;
  private readonly file: string;
  constructor(dataHome: string, private visible: () => Promise<VisibleSkills>, private scan: OneShotModelFn, private route: OneShotModelFn) {
    this.file = path.join(dataHome, 'evolve', 'trigger-conflicts', 'last.json');
    if (fs.existsSync(this.file)) {
      try { this.job.last = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
      catch (e) { this.job = { ...this.job, status: 'failed', error: String(e) }; }
    }
  }

  status(): SkillConflictJob { return { ...this.job }; }
  close(): void { this.controller?.abort(); }
  start(): SkillConflictJob {
    if (this.controller) return this.status();
    this.controller = new AbortController();
    this.job = { status: 'running', phase: 'scan', done: 0, total: 0, startedAt: Date.now(), last: this.job.last };
    void this.run(this.controller.signal).catch(e => {
      this.controller?.abort();
      Object.assign(this.job, { status: 'failed', error: String(e) });
    }).finally(() => { this.controller = undefined; });
    return this.status();
  }

  private async run(signal: AbortSignal): Promise<void> {
    const { catalog, ...source } = await this.visible();
    const skills = catalog.map<SkillConflictReport['skills'][number]>(({ name, target, description }) => {
      const descChars = countChars(description);
      const { descWarn, descReject } = SKILL_TYPE_LIMITS.single;
      const level = descChars > descReject ? 'reject' : descChars > descWarn ? 'warn' : 'ok';
      return { name, target, descChars, level };
    });
    const prompt = JSON.stringify(catalog.map(({ name, description }) => ({ name, description })));
    let pairs: Pair[];
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const raw = await this.scan(scanPrompt, prompt, signal);
      try { pairs = parsePairs(raw, { catalog, ...source }); break; }
      catch (e) { if (attempt) throw e; }
    }
    this.job.phase = 'confirm';
    const tasks = pairs.flatMap(p => p.queries.flatMap(q => Array.from({ length: q.runs }, () => async () => {
      signal.throwIfAborted();
      const picked = parsePickedSkill(await this.route(SYSTEM_PROMPT, routingPrompt(catalog, q.query), signal)) ?? '(无)';
      signal.throwIfAborted();
      q.picks[picked] = (q.picks[picked] ?? 0) + 1;
      this.job.done++;
    })));
    this.job.total = tasks.length;
    await runWithConcurrency(tasks, TRIGGER_EVAL_CONCURRENCY);
    signal.throwIfAborted();
    for (const p of pairs) p.confirmed = p.queries.some(q =>
      (!!q.picks[p.a] && !!q.picks[p.b]) || (q.owner !== null && (q.picks[q.owner] ?? 0) < 2));
    const totalDescChars = skills.reduce((n, s) => n + s.descChars, 0);
    const last: SkillConflictReport = { ...source, at: Date.now(), skills, pairs, descBudget: DESC_TOTAL_BUDGET,
      totalDescChars, totalDescLevel: totalDescChars > DESC_TOTAL_BUDGET ? 'warn' : 'ok' };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeJsonAtomicSync(this.file, last, 'trigger-conflicts');
    this.job = { status: 'idle', done: tasks.length, total: tasks.length, last };
  }
}
