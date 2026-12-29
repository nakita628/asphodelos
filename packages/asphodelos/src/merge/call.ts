import { appOf } from './app.js'
import type { App, Calls, Place } from './app.js'
import { routeOf } from './chain.js'
import type { Link } from './chain.js'
import type { Answer, Wanted } from './match.js'
import { namesIn, stringOf } from './node.js'
import { segmentsOf } from './path.js'
import { declarationsIn } from './scope.js'
import type { Project } from './scope.js'
import { NOTHING } from './served.js'
import type { Served } from './served.js'
import type { Source } from './syntax.js'

/** What a merge looks into besides the two files. */
export type Surroundings = Project & {
  /** What the app entry serves. */
  readonly app: Served
}

export const NO_SURROUNDINGS: Surroundings = {
  files: new Map(),
  aliases: new Map(),
  app: NOTHING,
  modules: new Map(),
  components: { from: '', names: new Set() },
}

/** The two files of a merge, with the app that both declare as `name`. */
export type Merge = {
  readonly file: string
  readonly name: string
  readonly existing: Source
  readonly generated: Source
  /** The app of the existing file, `undefined` where that cannot be read. */
  readonly app: App | undefined
  readonly other: App
  /** The calls of both. */
  readonly found: Calls
  readonly calls: Calls
  /** What the existing file serves with all that it mounts. */
  readonly served: Served
  /** The calls of the existing file, on whichever app, that have a known place. */
  readonly places: readonly Place[]
  /** Whether this run gives the parameters of a route the names that the document has for them. */
  readonly isSettled: (one: Answer) => boolean
  readonly surroundings: Surroundings
}

/** The route that a generated call is, `undefined` for a `.use(…)`. */
export function wantedOf(link: Link): Wanted | undefined {
  const { method, path } = routeOf(link) ?? {}
  return method === undefined || path === undefined
    ? undefined
    : { method, segments: segmentsOf(path) }
}

/** A call as a message names it: `GET /items`, `.use(items)` or `.group(/items, …)`. */
export function nameOf(link: Link) {
  const { method, path } = routeOf(link) ?? {}
  if (method !== undefined) return `${method.toUpperCase()} ${path}`
  const { name, args } = link
  if (name === 'use') return `.use(${namesIn(args).join('.')})`
  return `.${name}(${[stringOf(args[0]) ?? [], '…'].flat().join(', ')})`
}

/** The app that a generated file declares, and its name. */
export function generatedApp(source: Source) {
  const names = source.program.body.flatMap(declarationsIn).map(([name]) => name)
  return names
    .flatMap((name) => {
      const app = appOf(source, name)
      return app ? [{ name, app }] : []
    })
    .at(0)
}
