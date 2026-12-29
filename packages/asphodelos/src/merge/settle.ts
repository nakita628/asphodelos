import { clashingFor } from './answer.js'
import type { Merge, Surroundings } from './call.js'
import { compare, isTelling } from './compare.js'
import type { Both } from './compare.js'
import type { Answer } from './match.js'
import { refresh } from './refresh.js'
import type { Refreshed } from './refresh.js'
import { kept } from './route.js'
import { lookUp, moduleOf } from './scope.js'
import { idOf, NOTHING, servedBy } from './served.js'
import { parseSource } from './syntax.js'

/** The ids of the routes of a file whose parameters have the names of the document after this run. */
function settledIn(file: string, routes: readonly Refreshed[]): ReadonlySet<string> {
  return new Set(
    routes.flatMap(({ own, updated: { naming } }) =>
      naming === 'other' ? [] : [idOf({ path: file }, own)],
    ),
  )
}

/** The routes that both files have, with all that the other files of the user tell of them. */
export function refreshedWith(files: Both & Pick<Merge, 'places' | 'surroundings'>) {
  return refresh(files, files.taken, files.surroundings)
}

/** Tells of a call whether it is one of those, in the file itself or in that of another module. */
function settledBy({ file }: Both, routes: readonly Refreshed[], surroundings: Surroundings) {
  const known = new Map([[moduleOf(file), settledIn(file, routes)]])
  const idsOf = (key: string): ReadonlySet<string> => {
    const other = surroundings.files.get(key)
    const generated = parseSource(surroundings.modules.get(key) ?? '')
    const both = other?.source && compare(other.source, generated, other.path, surroundings)
    if (!both) return new Set()
    const files = { ...both, ...lookedInto(both, surroundings), surroundings }
    return settledIn(both.file, refreshedWith(files))
  }
  return ({ file: at, link }: Answer) => {
    const key = moduleOf(at)
    const ids = known.get(key) ?? idsOf(key)
    known.set(key, ids)
    return ids.has(idOf({ path: at }, link))
  }
}

/** The calls of the existing file with all that it mounts, looked up where a merge has to know them. */
export function lookedInto(both: Both, surroundings: Surroundings) {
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
 * The routes that both files have, with one that cannot have the names of its parameters as it is:
 * Elysia throws at two names for the parameter at one place. One that is kept may keep another.
 */
export function settle(
  both: Both,
  routes: readonly Refreshed[],
  files: Omit<Merge, 'isSettled'>,
): { readonly merge: Merge; readonly updates: readonly Refreshed[] } {
  const merge = { ...files, isSettled: settledBy(both, routes, files.surroundings) }
  // A call may be the one of two routes, which keep it together then.
  const reasons = new Map(
    routes.flatMap(({ own, link, updated }) => {
      const why = updated.naming === 'new' ? clashingFor(link, merge) : undefined
      return why === undefined ? [] : [[own.start, why] as const]
    }),
  )
  const updates = routes.map((route) => {
    const why = reasons.get(route.own.start)
    return why === undefined ? route : { ...route, updated: kept(route.updated, why) }
  })
  const isSame = updates.every((one, index) => one === routes[index])
  return isSame ? { merge, updates } : settle(both, updates, files)
}
