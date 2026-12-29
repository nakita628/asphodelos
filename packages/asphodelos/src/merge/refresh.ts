import type { NewExpression } from 'oxc-parser'

import type { Place } from './app.js'
import { mountedBy, withParents } from './app.js'
import { wantedOf } from './call.js'
import type { Merge } from './call.js'
import { routeOf } from './chain.js'
import type { Link } from './chain.js'
import type { Answer } from './match.js'
import { goneFrom, missingFor, writtenIn } from './models.js'
import { isFunction, propertiesOf, stringOf } from './node.js'
import { segmentsOf } from './path.js'
import { BOUND, checkedBy, hasSpread, kept, updateRoute } from './route.js'
import type { Checked, Updated } from './route.js'
import { moduleOf, targetOf } from './scope.js'
import type { Roots } from './scope.js'
import type { Source } from './syntax.js'

/** What tells the checks of both files of a merge from those of the user, and what is gone. */
export type Checks = {
  readonly mine: Checked
  readonly theirs: Checked
  readonly gone: ReadonlySet<string>
}

/** What tells the checks in a file of the user, which may be another one than that of the merge. */
function checksIn(
  source: Source,
  path: string,
  { file, surroundings }: { readonly file: string; readonly surroundings: Roots },
  gone: ReadonlySet<string>,
) {
  const model = targetOf('./model', file, surroundings) ?? ''
  const { names } = surroundings.components
  const isComponent = (name: string) => names.has(`${name}Schema`) || gone.has(name)
  return checkedBy(source, { file: path, model, isComponent }, surroundings)
}

export function checksOf(
  files: Pick<Merge, 'file' | 'existing' | 'generated'> & { readonly surroundings: Roots },
): Checks {
  const { file, existing, generated } = files
  const gone = new Set(goneFrom(files).map(({ name }) => name))
  return {
    mine: checksIn(existing, file, files, gone),
    theirs: checksIn(generated, file, files, gone),
    gone,
  }
}

/** A route that both files have, by its calls in them, with what becomes of it. */
export type Refreshed = {
  readonly own: Link
  readonly link: Link
  readonly root: NewExpression | undefined
  readonly updated: Updated
}

/** Whether a guard around a route, or one in front of it, may check the parameters by their names. */
function isBound(place: Place, places: readonly Place[]) {
  const around = new Set(withParents(place))
  return places.some((one) => {
    const { name, args, start } = one.link
    const isGuard = name === 'guard' || name === 'group'
    const isNear = one.root === place.root && (!one.parent || around.has(one.parent))
    if (!isGuard || !isNear || start > place.link.start) return false
    if (args.some(isFunction) && !around.has(one)) return false
    return args.some((arg) => {
      if (isFunction(arg) || stringOf(arg) !== undefined) return false
      if (arg.type !== 'ObjectExpression') return true
      return hasSpread(arg) || propertiesOf(arg).some((property) => property.name === 'params')
    })
  })
}

/** Whether a call is one that the generator writes, so no hook that may read a parameter. */
function isGenerated(link: Link) {
  const isMount = link.name === 'use' && mountedBy(link).length === link.args.length
  return routeOf(link) !== undefined || link.name === 'model' || isMount
}

/** The routes of the existing file as the document has them. `taken` are names of something else. */
export function refresh(
  files: Pick<Merge, 'found' | 'calls' | 'places' | 'app' | 'other' | 'generated'>,
  { mine, theirs, gone }: Checks,
  taken: ReadonlySet<string>,
): readonly Refreshed[] {
  const { found, calls, places, app, generated } = files
  const isPlain = places.every(({ link }) => isGenerated(link))

  /** What becomes of a route at its place in the file. */
  const updatedAt = (place: Place, link: Link, wanted: readonly string[]): Updated => {
    const front = segmentsOf(place.front ?? '')
    const segments = wanted.slice(front.length)
    const updated = updateRoute([place.link, link], segments, [mine, theirs], gone)
    if (front.some((segment, at) => segment !== wanted[at])) {
      return kept({ ...updated, naming: 'other' }, 'its path is written elsewhere')
    }
    if (updated.naming === 'new' && isBound(place, places)) return kept(updated, BOUND)
    const root = place.root ?? app?.root
    const models = root ? writtenIn(generated, missingFor(files, root, updated.texts)).names : []
    const others = [...new Set([...updated.names, ...models])].filter((name) => taken.has(name))
    if (others.length > 0) return kept(updated, `it has ${others.join(', ')} for something else`)
    return { ...updated, isStub: updated.isStub && isPlain }
  }

  const routes = [...calls].flatMap(([key, { link }]) => {
    const place = found.get(key)
    const wanted = wantedOf(link)
    if (!place || !wanted) return []
    const { link: own, root } = place
    return [{ own, link, root, updated: updatedAt(place, link, wanted.segments) }]
  })
  // What is mounted at two places is one call for two routes.
  const shared = Map.groupBy(routes, ({ own }) => own.start)
  return routes.map((route) => {
    const { own, link, root } = route
    const [first = route, ...others] = shared.get(own.start) ?? []
    const isSame = others.every(
      ({ updated }) => JSON.stringify(updated) === JSON.stringify(first.updated),
    )
    if (route === first && isSame) return route
    const done = { ...first.updated, edits: [], names: [], texts: [] }
    const other = kept(route.updated, 'its call is the one of another route too')
    return { own, link, root, updated: isSame ? done : other }
  })
}

/** Whether a route that another file has checks something else than the document says. */
export function isOutdated(
  { method, path, link: own, file: at }: Answer,
  link: Link,
  { file, surroundings }: Pick<Merge, 'file' | 'surroundings'>,
  { theirs, gone }: Checks,
) {
  const source = at === file ? undefined : surroundings.files.get(moduleOf(at))?.source
  if (!source || method === undefined) return false
  const mine = checksIn(source, at, { file, surroundings }, gone)
  const { edits, why } = updateRoute([own, link], segmentsOf(path ?? ''), [mine, theirs], gone)
  return edits.length > 0 || why !== undefined
}
