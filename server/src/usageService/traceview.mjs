// Synthetic harness output only. Used when an optional `trace` argument is passed.
// Never imported by service code; disabled runs get no callback and no extra reads.
export function sliceReporter(label,enabled){
 if(!enabled)return undefined
 let slices=0,moved=0,processed=0,failed=0
 return {
  onSlice(sample){
   slices++;moved+=sample.moved;processed+=sample.processed;if(sample.failed)failed++
   console.log('USAGE_SLICE '+JSON.stringify({label,at:Date.now(),...sample}))
  },
  finish(){
   console.log('USAGE_TRACE_END '+JSON.stringify({label,at:Date.now(),slices,moved,processed,failed}))
  }
 }
}
