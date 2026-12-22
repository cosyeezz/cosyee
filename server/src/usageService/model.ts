/** Only model names may carry the host's literal long-context suffix. */
export function modelName(value:unknown):value is string {
 return typeof value==='string'&&value.length<=160&&!/^(sk-|bearer)/i.test(value)&&/^[\w.:/@+-]+(?:\[1m\])?$/.test(value)
}
