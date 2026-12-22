import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import assert from 'node:assert/strict'
import { createPipeline, type PipelineOptions } from './pipeline.ts'

const at = Date.now()
export const metric = (value:number, extra:Partial<Observation> = {}):Observation =>
  ({kind:'metric', name:'experience.gap', value, at, ...extra})

export async function scenario(options:PipelineOptions, run:(p:ReturnType<typeof createPipeline>)=>Promise<void>) {
  const p = createPipeline(options)
  try { await run(p) } finally { await p.close() }
  assert.equal(p.tryRecord(metric(1)), false)
  await p.close()
}
