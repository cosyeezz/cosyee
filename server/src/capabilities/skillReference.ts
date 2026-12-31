import path from 'node:path';
import { checked, descendant, requireSafe, safeSegment } from './files.js';
import type { SkillRef } from './catalog.js';

// Undo source binding only at the model boundary. Do not expose an execution root.
export function relativeSkillBody(doc: SkillRef) {
  return doc.body.split(doc.root).join('.');
}

/** Private preflight for Read, not an authorization or a file opener. The execution
 * side must enforce its sandbox, no-follow and byte limit again at actual open. */
export function referenceTarget(doc: SkillRef, relative: string) {
  const match = /^(?:\.\/)?references\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,119}\.md)$/.exec(relative);
  requireSafe(match && match[0] === relative && safeSegment(match[1]));
  const file = match[1];
  const expected = 'references/' + file;
  // Only literal, standalone references in the original instructions. Never scan children.
  const tokens = relativeSkillBody(doc).matchAll(/(?:^|[\s`"'(（])(?:\.\/)?(references\/[a-zA-Z0-9_.-]{1,123}\.md)(?=$|[\s`"')），。；])/g);
  let found = false;
  for (const token of tokens) if (token[1] === expected) { found = true; break; }
  requireSafe(found && path.isAbsolute(doc.root));
  const directory = descendant(path.normalize(doc.root), ['references']);
  requireSafe(directory);
  const target = path.join(directory, file);
  const maxBytes = 16 * 1024;
  const stat = checked(target, 'file');
  requireSafe(stat && stat.size <= maxBytes);
  return {target, maxBytes};
}
