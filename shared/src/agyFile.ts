type Args = Record<string, unknown>;

const fileTools = new Set(['Read', 'Write', 'Edit', 'MultiEdit']);

export function agyFilePath(name: string, input: Args): string | undefined {
  if (!fileTools.has(name)) return undefined;
  return [input.file_path, input.path, input.AbsolutePath, input.TargetFile, input.FilePath, input.Path]
    .find((v): v is string => typeof v === 'string' && !!v.trim());
}

export function normalizeAgyFile(name: string, input: Args): Args;
export function normalizeAgyFile(name: string, input: unknown): unknown;
export function normalizeAgyFile(name: string, input: unknown): unknown {
  if (!fileTools.has(name) || !input || typeof input !== 'object' || Array.isArray(input)) return input;
  const args = input as Args;
  const aliases = ['path', 'AbsolutePath', 'TargetFile', 'FilePath', 'Path'];
  if (!aliases.some(key => key in args)) return input;
  const file_path = agyFilePath(name, args);
  if (!file_path) return input;
  const out: Args = { ...args, file_path };
  for (const key of aliases) delete out[key];
  return out;
}
