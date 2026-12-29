import type { NewExpression } from 'oxc-parser'

import { wantedOf } from './call.js'
import type { Merge } from './call.js'
import type { Link } from './chain.js'
import type { Answer } from './match.js'
import { segmentsOf } from './path.js'
import { checkedBy, kept, partsIn, updateRoute } from './route.js'
import type { Checked, Stale, Updated } from './route.js'
import { moduleOf, targetOf } from './scope.js'
import type { Roots } from './scope.js'

/** What tells the checks of both files of a merge from those of the user, and those that are gone. */
export type Checks = { readonly mine: Checked; readonly theirs: Checked; readonly stale: Stale }

export function checksOf(
  {
    file,
    existing,
    generated,
    calls,
    surroundings,
  }: Pick<Merge, 'file' | 'existing' | 'generated' | 'calls'> & { readonly surroundings: Roots },
  components: ReadonlySet<string>,
): Checks {
  const model = targetOf('./model', file, surroundings) ?? ''
  const theirs = checkedBy(generated, file, model, surroundings)
  const links = [...calls.values()].map(({ link }) => link)
  return {
    mine: checkedBy(existing, file, model, surroundings),
    theirs,
    stale: { parts: partsIn(theirs, links), components },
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
  { found, calls }: Pick<Merge, 'found' | 'calls'>,
  { mine, theirs, stale }: Checks,
  taken: ReadonlySet<string>,
): readonly Refreshed[] {
  return [...calls].flatMap(([key, { link }]) => {
    const place = found.get(key)
    const wanted = wantedOf(link)
    if (!place || !wanted) return []
    const { link: own, root } = place
    const front = segmentsOf(place.front ?? '')
    const segments = wanted.segments.slice(front.length)
    const updated = updateRoute([own, link], segments, [mine, theirs], stale)
    if (front.some((segment, at) => segment !== wanted.segments[at])) {
      const why = 'its path is written elsewhere'
      return [{ own, link, root, updated: kept({ ...updated, naming: 'other' }, why) }]
    }
    const others = [...new Set(updated.names)].filter((name) => taken.has(name))
    const why = `it has ${others.join(', ')} for something else`
    return [{ own, link, root, updated: others.length > 0 ? kept(updated, why) : updated }]
  })
}

/** Whether a route that another file has checks something else than the document says. */
export function isOutdated(
  { method, path, link: own, file }: Answer,
  link: Link,
  { file: at, surroundings }: Pick<Merge, 'file' | 'surroundings'>,
  { theirs, stale }: Checks,
) {
  const source = file === at ? undefined : surroundings.files.get(moduleOf(file))?.source
  if (!source || method === undefined) return false
  const model = targetOf('./model', at, surroundings) ?? ''
  const mine = checkedBy(source, file, model, surroundings)
  const { edits, why } = updateRoute([own, link], segmentsOf(path ?? ''), [mine, theirs], stale)
  return edits.length > 0 || why !== undefined
}
