import type { Surroundings } from './call.js'
import { compare, isTelling } from './compare.js'
import { droppedFrom, goneFrom, registering, unusedIn } from './models.js'
import { namesIn, textsIn } from './node.js'
import { outcomeOfNew, outcomesOf, warnOf } from './outcome.js'
import type { Addition } from './place.js'
import { checksOf, refresh } from './refresh.js'
import type { Roots } from './scope.js'
import { lookedInto, settle } from './settle.js'
import { behind } from './syntax.js'
import type { Edit, Source } from './syntax.js'

/** Text at the places it is for. `new Elysia` that is written without `()` takes them first. */
function editsFor({ code }: Source, additions: readonly Addition[]) {
  const bare = additions.filter(({ at, root }) => at === root.end && code[at - 1] !== ')')
  return [...[...new Set(bare.map(({ at }) => at))].map((at) => ({ at, text: '()' })), ...additions]
}

/** Whether the other files of the user tell of a merge. */
export function isWide(existing: Source, generated: Source, file: string, project: Roots) {
  const both = compare(existing, generated, file, project)
  return both !== undefined && isTelling(both, project)
}

/**
 * What the chains of the existing file take from the generated ones, as changes: a new route, a new
 * module, what the document says of a route that is there now, and the components that those name.
 * `read` are the names that the changes read, `unwanted` those that are not to be imported, as the
 * file has them for something else or has no use for them, and `dropped` those of components that the
 * document has no more.
 *
 * Elysia answers with the last registration of a route, so a stub would take the place of a handler
 * that is there, and a module that is mounted once more is open where the user has it behind a guard.
 * What may be there is left out, and a warning says so.
 */
export function editChains(
  existing: Source,
  generated: Source,
  file: string,
  surroundings: Surroundings,
): {
  readonly edits: readonly Edit[]
  readonly read: ReadonlySet<string>
  readonly unwanted: ReadonlySet<string>
  readonly dropped: ReadonlySet<string>
  readonly gone: readonly string[]
} {
  const both = compare(existing, generated, file, surroundings)
  const none = new Set<string>()
  if (!both || both.isNew) {
    return { edits: [], read: none, unwanted: both?.taken ?? none, dropped: none, gone: [] }
  }
  const { app, calls, lacking, taken, lost } = both
  const files = { ...both, ...lookedInto(both, surroundings), surroundings }
  const gone = goneFrom(files)
  const checks = checksOf(files)
  const { merge, updates } = settle(both, refresh(files, checks, taken), files)
  const outcomes = lacking.map(([key, { link }]) => ({
    link,
    outcome: outcomeOfNew([key, link], merge, checks, taken),
  }))
  warnOf(file, [...outcomes, ...updates.flatMap(outcomesOf)])

  const added = outcomes.flatMap(({ link, outcome }) =>
    outcome.is === 'added' ? [{ link, addition: outcome.addition }] : [],
  )
  const changed = updates.filter(({ updated }) => updated.edits.length > 0)
  const named = [
    added.map(({ link, addition: { root } }) => ({ root, texts: textsIn(link.args) })),
    changed.flatMap(({ root = app?.root, updated: { texts } }) => (root ? [{ root, texts }] : [])),
  ].flat()
  const models = registering(merge, named, gone)
  const additions = [...models.additions, ...added.map(({ addition }) => addition)]
  const read = new Set([
    ...additions.flatMap(({ names }) => names),
    ...models.names,
    ...changed.flatMap(({ updated }) => updated.names),
  ])
  const mounts = [...calls.values()].flatMap(({ link }) =>
    link.name === 'use' ? namesIn(link.args).filter((one) => !lost.has(one)) : [],
  )
  const unused = [...mounts, ...unusedIn(merge)].filter((one) => !read.has(one))
  return {
    edits: [
      editsFor(existing, additions).map(({ at, text }) => behind(existing, at, text)),
      models.edits,
      changed.flatMap(({ updated }) => updated.edits),
    ].flat(),
    read,
    unwanted: new Set([...taken, ...unused]),
    dropped: droppedFrom(existing, gone),
    gone: gone.map(({ name }) => name),
  }
}
