import type { NewExpression } from 'oxc-parser'

import { slashOf, standOf } from './answer.js'
import type { Place } from './app.js'
import { wantedOf } from './call.js'
import type { Merge } from './call.js'
import type { Link } from './chain.js'
import { namesIn } from './node.js'
import { segmentsOf } from './path.js'

/** Text to put into the existing file, and the names it reads. */
export type Addition = {
  readonly at: number
  readonly text: string
  readonly names: readonly string[]
  /** The `new Elysia()` that it is a call of. */
  readonly root: NewExpression
  /** The call next to it that is in another file, or in what is not read. */
  readonly beside?: string
}

/**
 * A generated call as it is written below `front`, `undefined` where it cannot be. Of two methods at
 * `/items` and `/items/` Elysia answers one, so a path has the `slash` that the others have.
 */
function writtenBelow(
  front: string | undefined,
  link: Link,
  { code, slash }: { code: string; slash: string },
) {
  const { args, start, end } = link
  const [first] = args
  const { segments } = wantedOf(link) ?? {}
  if (!first || !segments || `${front}${slash}` === '') return code.slice(start, end)
  if (front === undefined) return undefined
  const outer = segmentsOf(front)
  if (outer.some((segment, index) => segment !== segments[index])) return undefined
  const rest = segments.slice(outer.length).map((segment) => `/${segment}`)
  return `${code.slice(start, first.start)}${JSON.stringify(`${rest.join('')}${slash}`)}${code.slice(first.end, end)}`
}

/** A call with those that it is written in, from the inside out. */
function withParents(place: Place | undefined): readonly Place[] {
  return place ? [place, ...withParents(place.parent)] : []
}

/**
 * Where a call goes that the document has between `previous` and `next`: in front of the one that
 * follows it, so that a hook which the user wrote in between holds for it too, or else behind the one
 * before it. Where one of them is in a `.guard(…)` it goes there. What is mounted goes below a path
 * only with both of them.
 */
function spotsFor(next: Place | undefined, previous: Place | undefined, isRoute: boolean) {
  const near = [next, previous].filter((one) => one !== undefined).map(withParents)
  const isShared = ({ front }: Place) =>
    near.every((places) => places.some((place) => place.front === front))
  return [
    withParents(next).map((place) => ({ place, at: place.link.start })),
    withParents(previous).map((place) => ({ place, at: place.chainEnd })),
  ]
    .flat()
    .filter(({ place }) => isRoute || isShared(place))
    .toSorted((one, other) => withParents(other.place).length - withParents(one.place).length)
    .map(({ place: { front, root }, at }) => ({ at, front, root }))
}

/** Where the first of some calls stands that the user has. */
function firstOf(calls: readonly (readonly [string, Place])[], merge: Merge) {
  for (const [key, { link }] of calls) {
    const stand = standOf(key, link, merge)
    if (stand !== undefined) return stand
  }
  return undefined
}

/** How a call of the generated file is written into the existing one, or why it cannot be. */
export function placeCall(key: string, link: Link, merge: Merge): Addition | string {
  const { name, app, calls, generated } = merge
  if (!app) return `${name} is no chain of a new Elysia() that can be read`
  const all = [...calls]
  const index = all.findIndex(([other]) => other === key)
  const next = firstOf(all.slice(index + 1), merge)
  const previous = firstOf(all.slice(0, index).toReversed(), merge)
  const isRoute = wantedOf(link) !== undefined
  // A guard that the other one is behind may be meant for this one too. The handler of a route is
  // written where it is seen that there is none, that of a module in another file.
  const beside = [next, previous].find((one) => typeof one === 'string')
  if (beside !== undefined && !isRoute) {
    return `${beside}, which is next to it, is mounted in another way`
  }
  const spots = spotsFor(
    typeof next === 'string' ? undefined : next,
    typeof previous === 'string' ? undefined : previous,
    isRoute,
  )
  const slash = slashOf(link, merge)
  const end = { at: app.end.chainEnd, front: app.end.front, root: app.root }
  for (const { at, front, root = app.root } of [...spots, end]) {
    const text = writtenBelow(front, link, { code: generated.code, slash })
    if (text === undefined) continue
    return { at, text, names: namesIn(link.args), root, ...(beside ? { beside } : {}) }
  }
  return 'its routes are below another path'
}
