import type { NewExpression } from 'oxc-parser'

import type { Place } from './app.js'
import { doneAround, guardsAt } from './around.js'
import { wantedOf } from './call.js'
import type { Merge } from './call.js'
import type { Link } from './chain.js'
import type { Answer } from './match.js'
import { goneFrom, missingFor, unnamedFor, writtenIn } from './models.js'
import { segmentsOf } from './path.js'
import { readByRoute } from './reads.js'
import { checkedBy, kept, NOTHING_DONE, updateRoute } from './route.js'
import type { Checked, Updated } from './route.js'
import { moduleOf, targetOf } from './scope.js'
import type { Project, Roots } from './scope.js'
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

/** The routes of the existing file as the document has them. `taken` are names of something else. */
export function refresh(
  files: Pick<
    Merge,
    'file' | 'existing' | 'generated' | 'found' | 'calls' | 'places' | 'app' | 'other'
  >,
  taken: ReadonlySet<string>,
  project: Project,
): readonly Refreshed[] {
  const { file, existing, generated, found, calls, places, app } = files
  const { mine, theirs, gone } = checksOf({ file, existing, generated, surroundings: project })
  const self = { path: file, source: existing }
  const doing = doneAround(self, project)

  /** What becomes of a route at its place in the file. */
  const updatedAt = (place: Place, link: Link, wanted: readonly string[]): Updated => {
    const front = segmentsOf(place.front ?? '')
    const segments = wanted.slice(front.length)
    const done = {
      checked: new Set([...doing.checked, ...guardsAt(place, places)]),
      reads: new Set([...doing.reads, ...readByRoute(place.link, self, project)]),
    }
    const updated = updateRoute([place.link, link], segments, [mine, theirs], gone, done)
    if (front.some((segment, at) => segment !== wanted[at])) {
      return kept({ ...updated, naming: 'other' }, 'its path is written elsewhere')
    }
    const root = place.root ?? app?.root
    const models = root ? writtenIn(generated, missingFor(files, root, updated.texts)).names : []
    const others = [...new Set([...updated.names, ...models])].filter((name) => taken.has(name))
    if (others.length > 0) return kept(updated, `it has ${others.join(', ')} for something else`)
    const why = unnamedFor(files, root, updated.texts)
    return why === undefined ? updated : kept(updated, why)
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
    const done = { ...first.updated, edits: [], names: [], texts: [], adds: [] }
    const other = kept(route.updated, 'its call is the one of another route too')
    return { own, link, root, updated: isSame ? done : other }
  })
}

/** What a route in another file has that the document says otherwise, `undefined` where nothing. */
export function outdatedIn(
  { method, path, link: own, file: at }: Answer,
  link: Link,
  { file, surroundings }: Pick<Merge, 'file' | 'surroundings'>,
  { theirs, gone }: Checks,
) {
  const source = at === file ? undefined : surroundings.files.get(moduleOf(at))?.source
  if (!source || method === undefined) return undefined
  const mine = checksIn(source, at, { file, surroundings }, gone)
  // What is in front of its path cannot be told, so the end of that of the document is compared.
  const { segments = [] } = wantedOf(link) ?? {}
  const those = segmentsOf(path ?? '')
  const names = those.length > segments.length ? those : segments.slice(-those.length)
  const checked = [mine, theirs] as const
  const { edits, why, naming } = updateRoute([own, link], names, checked, gone, NOTHING_DONE)
  if (naming !== 'same') return 'names'
  return edits.length > 0 || why !== undefined ? 'checks' : undefined
}
