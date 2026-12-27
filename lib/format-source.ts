/**
 * Formats generated source with Prettier. Models tend to answer with whole components on one line to
 * save tokens; that runs, but nobody can read or maintain it. Formatting here is free and exact, where
 * asking the model for it costs output tokens on every generation and edit. Server only.
 */
import { format } from 'prettier'

type SourceFile = { file_path: string; file_content: string }
const PARSERS: Record<string, string> = { ts: 'typescript', tsx: 'typescript', js: 'babel', jsx: 'babel', css: 'css', vue: 'vue' }

/** Source Prettier cannot parse is returned as it is; the preview checks report the actual error. */
export async function formatSource(path: string, source: string): Promise<string> {
  const parser = PARSERS[/\.(\w+)$/.exec(path)?.[1] ?? '']
  if (!parser || !source.trim()) return source
  try {
    return await format(source, { parser, singleQuote: true, printWidth: 100, plugins: [] })
  } catch {
    return source
  }
}

export async function formatFiles<T extends SourceFile>(files: T[]): Promise<T[]> {
  return Promise.all(files.map(async (file) => ({ ...file, file_content: await formatSource(file.file_path, file.file_content) })))
}
