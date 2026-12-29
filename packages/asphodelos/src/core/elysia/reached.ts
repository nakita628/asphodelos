import path from 'node:path'

import { Effect } from 'effect'
import type { FileSystem } from 'effect'

import { readFile } from '../../fsp/index.js'
import { importedFiles } from '../../merge/index.js'

/** A file by the specifier that it is imported with. The code of one that is not found is `null`. */
type Reached = { readonly from: string; readonly code: string | null }

type Context = {
  /** What `@/` stands for: the directory of the app entry. */
  readonly baseDir: string
  /** The imports of files that the generator writes on every run, which are not looked into. */
  readonly written: ReadonlySet<string>
  readonly seen: Set<string>
}

const ENDINGS = ['', '.ts', '.tsx', '.js', '/index.ts', '/index.tsx', '/index.js']

function readImport(from: string, file: string, context: Context) {
  return Effect.gen(function* () {
    const directory = from.startsWith('.') ? path.dirname(file) : context.baseDir
    const target = path.resolve(directory, from.replace(/^[@~#]\//u, './'))
    const targets = [target, target.replace(/\.[cm]?[jt]s$/u, '')]
    for (const found of targets.flatMap((one) => ENDINGS.map((ending) => `${one}${ending}`))) {
      if (context.seen.has(found)) return []
      const code = yield* readFile(found).pipe(Effect.orElseSucceed(() => null))
      if (code === null) continue
      context.seen.add(found)
      return [{ from, code }, ...(yield* reachedFrom(code, found, context))]
    }
    return [{ from, code: null }]
  })
}

/**
 * The files of the user that `file` reaches by its imports. A route or a module that is to be added to
 * it may be in one of them.
 */
export function reachedFrom(
  code: string,
  file: string,
  context: Context,
): Effect.Effect<readonly Reached[], never, FileSystem.FileSystem> {
  const files = importedFiles(code).filter((from) => !context.written.has(from))
  return Effect.forEach(files, (from) => readImport(from, file, context)).pipe(
    Effect.map((reached) => reached.flat()),
  )
}
