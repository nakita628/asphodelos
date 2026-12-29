import type { App } from './app.js'
import type { Surroundings } from './call.js'
import { compare, isTelling, refreshedIn } from './compare.js'
import type { Both } from './compare.js'
import type { Answer } from './match.js'
import { droppedFrom, goneFrom, registering } from './models.js'
import { namesIn } from './node.js'
import { outcomeOfNew, outcomeOfOwn, warnOf } from './outcome.js'
import type { Addition } from './place.js'
import { checksOf, refresh } from './refresh.js'
import type { Refreshed } from './refresh.js'
import { lookUp, moduleOf } from './scope.js'
import type { Roots } from './scope.js'
import { idOf, NOTHING, servedBy } from './served.js'
import { behind, parseSource } from './syntax.js'
import type { Edit, Source } from './syntax.js'

/** Text at the places it is for. `new Elysia` that is written without `()` takes them first. */
function editsFor({ code }: Source, { root }: App, additions: readonly Addition[]) {
  const isBare = code[root.end - 1] !== ')' && additions.some(({ at }) => at === root.end)
  return [...(isBare ? [{ at: root.end, text: '()' }] : []), ...additions]
}

/** Whether the other files of the user tell of a merge. */
export function isWide(existing: Source, generated: Source, file: string, project: Roots) {
  const both = compare(existing, generated, file, project)
  return both !== undefined && isTelling(both, project)
}

/** The ids of the routes of a file whose parameters have the names of the document after this run. */
function settledIn(file: string, routes: readonly Refreshed[]): ReadonlySet<string> {
  return new Set(
    routes.flatMap(({ own, isSettled }) => (isSettled ? [idOf({ path: file }, own)] : [])),
  )
}

/** Tells of a call whether it is one of those, in the file itself or in that of another module. */
function settledBy({ file }: Both, routes: readonly Refreshed[], surroundings: Surroundings) {
  const known = new Map([[moduleOf(file), settledIn(file, routes)]])
  const idsOf = (key: string): ReadonlySet<string> => {
    const other = surroundings.files.get(key)
    const generated = parseSource(surroundings.modules.get(key) ?? '')
    const both = other?.source && compare(other.source, generated, other.path, surroundings)
    return both ? settledIn(both.file, refreshedIn(both, surroundings)) : new Set()
  }
  return ({ file: at, link }: Answer) => {
    const key = moduleOf(at)
    const ids = known.get(key) ?? idsOf(key)
    known.set(key, ids)
    return ids.has(idOf({ path: at }, link))
  }
}

/** The calls of the existing file with all that it mounts, looked up where a merge has to know them. */
function lookedInto(both: Both, surroundings: Surroundings) {
  const { file, name, existing, app, found, foundIn } = both
  if (!isTelling(both, surroundings)) {
    return { served: NOTHING, places: app?.places ?? [], found }
  }
  const self = { path: file, source: existing }
  const files = new Map(surroundings.files).set(moduleOf(file), self)
  const project = { ...surroundings, files }
  const served = servedBy(project, self, name)
  const look = { ...project, reached: new Set<string>() }
  const fileOf = (one: string) => {
    const code = lookUp(look, self, one)
    return code && 'file' in code && code.file !== self ? moduleOf(code.file.path) : undefined
  }
  return { served, places: served.places, found: foundIn(served.places, fileOf) }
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
} {
  const both = compare(existing, generated, file, surroundings)
  const none = new Set<string>()
  if (!both || both.isNew) {
    return { edits: [], read: none, unwanted: both?.taken ?? none, dropped: none }
  }
  const { app, calls, lacking, taken, lost } = both
  const files = { ...both, ...lookedInto(both, surroundings), surroundings }
  const gone = goneFrom(files)
  const checks = checksOf(files, new Set(gone.map((one) => one.name)))
  const refreshed = refresh(files, checks, taken)
  const merge = { ...files, isSettled: settledBy(both, refreshed, surroundings) }
  const outcomes = lacking.map(([key, { link }]) => ({
    link,
    outcome: outcomeOfNew([key, link], merge, checks, taken),
  }))
  const updates = refreshed.map((route) => ({
    link: route.link,
    route,
    outcome: outcomeOfOwn(route, merge),
  }))
  warnOf(file, [...outcomes, ...updates])

  const added = outcomes.flatMap(({ link, outcome }) =>
    outcome.is === 'added' ? [{ link, addition: outcome.addition }] : [],
  )
  const changed = updates.flatMap(({ link, route: { root = app?.root, updated }, outcome }) =>
    updated.is === 'changed' && outcome.is !== 'kept' && updated.edits.length > 0
      ? [{ link, root, updated }]
      : [],
  )
  const named = [
    added.map(({ link, addition: { root } }) => ({ link, root })),
    changed.flatMap(({ link, root }) => (root ? [{ link, root }] : [])),
  ].flat()
  const models = registering(merge, named, gone)
  const additions = [...models.additions, ...added.map(({ addition }) => addition)]
  const read = new Set([
    ...additions.flatMap(({ names }) => names),
    ...models.names,
    ...changed.flatMap(({ updated }) => updated.names),
  ])
  const mounts = [...calls.values()].flatMap(({ link }) =>
    link.name === 'use' ? namesIn(link.args) : [],
  )
  const texts = app ? editsFor(existing, app, additions) : []
  return {
    edits: [
      texts.map(({ at, text }) => behind(existing, at, text)),
      models.edits,
      changed.flatMap(({ updated }) => updated.edits),
    ].flat(),
    read,
    unwanted: new Set([...taken, ...mounts.filter((one) => !read.has(one) && !lost.has(one))]),
    dropped: droppedFrom(existing, gone),
  }
}
