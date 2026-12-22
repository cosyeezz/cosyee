import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, join} from 'node:path'

export function usageDirectory(onTestFinished: (cleanup: () => void) => void) {
  const root = mkdtempSync(join(tmpdir(), 'cosyee-usage-'))
  onTestFinished(() => {
    if (!basename(root).startsWith('cosyee-usage-')) throw Error('unexpected test directory')
    rmSync(root, {recursive: true, force: true})
  })
  return root
}
