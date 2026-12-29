import { isElysia, prefixOf, rootOf } from './app.js'
import type { App } from './app.js'
import { callsIn, declaredIn, importsOf, routeOf, segmentsOf, unnamed } from './chain.js'
import type { Link } from './chain.js'
import { namesIn, stringOf } from './node.js'
import { textOf } from './syntax.js'
import type { Source } from './syntax.js'

/** A file that the existing one reaches by its imports, `undefined` where it could not be read. */
export type Neighbor = { readonly from: string; readonly source: Source | undefined }

type Route = { readonly method: string | undefined; readonly path: readonly string[] }

/** A call that may answer a route. */
type Answer = {
  /** `undefined` for any. */
  readonly method: string | undefined
  /** The segments of its path, `undefined` where it stands for several or cannot be read. */
  readonly path: readonly string[] | undefined
  /** Whether its path ends with a slash, but for `/` itself. */
  readonly isSlashed: boolean
  /** Whether it is a call of the app itself, of another `Elysia`, or of what may be one. */
  readonly of: 'app' | 'elysia' | 'unknown'
  readonly text: string
}

/**
 * Whether a call is for the path of a route, `undefined` where that cannot be told: what is not a call
 * of the app itself may be mounted below a prefix, so that its path is the end of the whole one.
 */
function isAt(answer: Answer, path: readonly string[]) {
  if (!answer.path) return undefined
  const skipped = path.length - answer.path.length
  const isEnd =
    skipped >= 0 &&
    answer.path.every((segment, index) => unnamed(segment) === unnamed(path[skipped + index]))
  if (!isEnd) return false
  if (skipped === 0) return answer.of === 'unknown' ? undefined : true
  return answer.of === 'app' ? false : undefined
}

function depthOf({ path }: Answer) {
  return path?.length ?? 0
}

/** Whether two routes call the parameter at one place by two names, which Elysia throws at. */
function isClashing({ of, path }: Answer, other: readonly string[]) {
  const depths = of === 'app' ? [0] : other.map((_, index) => index)
  return depths.some((depth) => {
    const index = path?.findIndex((segment, at) => segment !== other[depth + at]) ?? -1
    return [path?.[index], other[depth + index]].every((segment) => segment?.startsWith(':'))
  })
}

/** The calls of a file that may answer a route, as far as they are made when it is loaded. */
function answersIn(source: Source, app?: App, where = ''): readonly Answer[] {
  const places = new Map(app?.places.map((place) => [place.link.end, place]))
  const known = new Set([...importsOf(source).keys(), ...declaredIn(source)])
  const textFor = ({ name, args: [first] }: Link) =>
    `${name === undefined ? '[…]' : `.${name}`}(${first ? textOf(source.code, first) : ''}, …)`
  return callsIn(source.program.body).flatMap(({ link, root: start }): readonly Answer[] => {
    const route = routeOf(link)
    if (!route) return []
    const place = places.get(link.end)
    const root = rootOf(source, start)
    const prefix = place?.prefix ?? (isElysia(source, root) ? prefixOf(root) : undefined)
    const path = segmentsOf(stringOf(route.path))
    // A client is called in the same way, `http.get(url, options)`.
    const isClient = root.type !== 'Identifier' || known.has(root.name)
    if (prefix === undefined && !path && isClient) return []
    return [
      {
        method: route.method,
        path: path && [...(segmentsOf(prefix) ?? []), ...path],
        isSlashed:
          /[^/]\/$|^\/$/u.test(stringOf(route.path) ?? '') &&
          !(place?.prefix === '' && path?.length === 0),
        of: place ? 'app' : prefix === undefined ? 'unknown' : 'elysia',
        text: `${textFor(link)}${where}`,
      },
    ]
  })
}

/** Whether an app has no route, but mounts what was not read. */
function isHollow(existing: Source, { places }: App, neighbors: readonly Neighbor[]) {
  if (places.some(({ link }) => routeOf(link) !== undefined)) return false
  const imported = importsOf(existing)
  const declared = new Set(declaredIn(existing))
  const unread = new Set(neighbors.flatMap(({ from, source }) => (source ? [] : [from])))
  const isKnown = (name: string) => {
    const from = imported.get(name)?.from
    return from === undefined ? declared.has(name) : !unread.has(from)
  }
  return places.some(({ link: { name, args } }) => name === 'use' && !namesIn(args).every(isKnown))
}

/** What a file, with those that it imports, tells of a route that only the generated file has. */
type Answers = {
  /** `true` where the route is there, or why a stub of it could take the place of a handler. */
  readonly answerOf: (route: Route) => string | true | undefined
  /** Whether its path is written with a slash at the end, as that of another method. */
  readonly isSlashed: (route: Route) => boolean
}

export function answersOf(
  existing: Source,
  app: App | undefined,
  neighbors: readonly Neighbor[],
): Answers {
  const inPlugins = neighbors.flatMap(({ from, source }) => {
    const isPlugin = source && [...importsOf(source).values()].some((one) => one.from === 'elysia')
    return isPlugin ? answersIn(source, undefined, ` of ${from}`) : []
  })
  const answers = [...answersIn(existing, app), ...inPlugins]
  const isUnclear = app !== undefined && isHollow(existing, app, neighbors)
  return {
    answerOf: ({ method, path }) => {
      const own = answers.filter((one) => one.method === undefined || one.method === method)
      if (own.some((answer) => isAt(answer, path))) return true
      const possible = own.find((answer) => isAt(answer, path) === undefined)
      if (possible) return `${possible.text} may answer already`
      const clashing = own.find((answer) => isClashing(answer, path))
      if (clashing) return `${clashing.text} calls a parameter by another name`
      return isUnclear ? 'its routes may be in what it mounts' : undefined
    },
    isSlashed: ({ path }) => {
      const others = answers.filter((one) => one.path !== undefined && isAt(one, path) !== false)
      const [nearest] = others.toSorted((one, other) => depthOf(other) - depthOf(one))
      return nearest?.isSlashed === true
    },
  }
}
