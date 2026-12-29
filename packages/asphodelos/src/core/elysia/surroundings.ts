import path from 'node:path'

import { Effect } from 'effect'

import { readFile } from '../../fsp/index.js'
import { fileOf, importedBy, isData, moduleOf, servedBy } from '../../merge/index.js'
import type { File, Roots, Surroundings } from '../../merge/index.js'

// A declaration file comes last, as it is for the code of another one.
const ENDINGS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts']

/** Reads what an import leads to, a file or the index of a directory, `undefined` for data. */
function readModule(target: string) {
  return Effect.gen(function* () {
    for (const file of [target, path.join(target, 'index')]) {
      for (const ending of ENDINGS) {
        const code = yield* readFile(`${file}${ending}`).pipe(Effect.orElseSucceed(() => null))
        if (code !== null) return fileOf(`${file}${ending}`, code)
      }
    }
    return isData(target) ? undefined : { path: target }
  })
}

/**
 * What the user has around the generated files: what the app `entry` serves, over every file that it
 * is made of. `controllers` are the paths of those that this run writes.
 */
export function readSurroundings(entry: string, controllers: readonly string[], roots: Roots) {
  return Effect.gen(function* () {
    const files = new Map<string, File>()
    const queue: string[] = []
    for (const start of [entry, ...controllers]) {
      const code = yield* readFile(start)
      if (code === null) continue
      const file = fileOf(start, code)
      files.set(moduleOf(start), file)
      queue.push(...importedBy(file, roots))
    }
    for (const target of queue) {
      // A module that is not there yet is written by this run.
      if (files.has(target) || roots.modules.has(target)) continue
      const file = yield* readModule(target)
      if (!file) continue
      files.set(target, file)
      queue.push(...importedBy(file, roots))
    }
    const project = { ...roots, files }
    const app = servedBy(project, files.get(moduleOf(entry)) ?? { path: entry }, 'app')
    return { ...project, app } satisfies Surroundings
  })
}
