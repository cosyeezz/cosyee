/** Only model names may carry the host's literal long-context suffix. */
export function modelName(value:unknown):value is string {
 return typeof value==='string'&&value.length<=160&&!/^(sk-|bearer)/i.test(value)&&/^[\w.:/@+-]+(?:\[1m\])?$/.test(value)
}
/** Agent names are user-chosen: any script, spaces allowed, no control characters. */
export function labelText(value:unknown):value is string {
 return typeof value==='string'&&value.length<=160&&!/^(sk-|bearer)/i.test(value)&&/^[\p{L}\p{N}_][\p{L}\p{M}\p{N} _.:/@+()\[\]-]*$/u.test(value)
}
