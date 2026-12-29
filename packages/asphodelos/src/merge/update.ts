import type { ObjectExpression } from 'oxc-parser'

import { answersOf } from './answer.js'
import type { Neighbor } from './answer.js'
import { appOf, callsOf } from './app.js'
import type { App, Calls, Place } from './app.js'
import {
  callsIn,
  declaredIn,
  expressionsOf,
  importsOf,
  moduleOf,
  routeOf,
  segmentsOf,
} from './chain.js'
import type { Link } from './chain.js'
import { namesIn, propertiesOf, stringOf, textsIn } from './node.js'
import { behind, textOf } from './syntax.js'
import type { Source } from './syntax.js'

/** Text to put into the existing file, and the names it reads. */
type Addition = { readonly at: number; readonly text: string; readonly names: readonly string[] }

/** The objects of the `.model({…})` of a file, which register components by their names. */
function modelsIn(source: Source): readonly ObjectExpression[] {
  return callsIn(source.program.body).flatMap(({ link: { name, args } }) => {
    const [models] = args
    return name === 'model' && models?.type === 'ObjectExpression' ? [models] : []
  })
}

/** The components that calls name and the existing file does not register, for its `.model({…})`. */
function placeModels(
  [existing, generated]: readonly [Source, Source],
  app: App,
  links: readonly Link[],
): readonly Addition[] {
  const texts = new Set(links.flatMap(({ args }) => textsIn(args)))
  const own = modelsIn(existing)
  const known = new Set(own.flatMap(propertiesOf).map(({ name }) => name))
  const missing = modelsIn(generated)
    .flatMap(propertiesOf)
    .filter(({ name }) => texts.has(name) && !known.has(name))
  if (missing.length === 0) return []
  const text = missing.map(({ property }) => textOf(generated.code, property)).join(',')
  const names = missing.flatMap(({ property }) => namesIn(property.value))
  // In front of what the user registers by a spread or further on, as the last one of a name counts.
  const [models] = own
  if (!models) return [{ at: app.root.end, text: `.model({${text}})`, names }]
  const last = models.properties.at(-1)
  if (!last) return [{ at: models.start + 1, text, names }]
  if (models.properties.some(({ type }) => type === 'SpreadElement')) {
    return [{ at: models.start + 1, text: `${text},`, names }]
  }
  const comma = /^\s*,/u.exec(existing.code.slice(last.end))?.[0]
  return [{ at: last.end + (comma?.length ?? 0), text: comma ? text : `,${text}`, names }]
}

/**
 * A call of the generated file as it is written below `prefix`, `undefined` where it cannot be. Of two
 * methods at `/items` and `/items/` Elysia answers one, so a path has the `end` that the others have.
 */
function writtenBelow(
  { prefix, end: slash }: { readonly prefix: string; readonly end: string },
  { code }: Source,
  { args: [first], start, end }: Link,
) {
  const outer = segmentsOf(prefix) ?? []
  const path = segmentsOf(stringOf(first))
  if (!first || !path || `${prefix}${slash}` === '') return code.slice(start, end)
  if (outer.some((segment, index) => segment !== path[index])) return undefined
  const rest = path.slice(outer.length).map((segment) => `/${segment}`)
  return `${code.slice(start, first.start)}${JSON.stringify(`${rest.join('')}${slash}`)}${code.slice(first.end, end)}`
}

/** A call with those that it is written in, from the inside out. */
function withParents(place: Place | undefined): readonly Place[] {
  return place ? [place, ...withParents(place.parent)] : []
}

/**
 * A call that only the generated file has, put in front of the one that follows it there, so that a
 * hook which the user wrote in between holds for it too, or else behind the one before it. Where one
 * of them is in a `.guard(…)` it goes there, and out of a `.group(…)` that is for another path only
 * as far as it has to. Without either it goes to the end of the app.
 */
function placeCall(
  generated: Source,
  calls: Calls,
  { key, end }: { readonly key: string; readonly end: string },
  { found, app }: { readonly found: Calls; readonly app: App },
) {
  const keys = [...calls.keys()]
  const index = keys.indexOf(key)
  const next = found.get(keys.slice(index + 1).find((one) => found.has(one)) ?? '')
  const previous = found.get(keys.slice(0, index).findLast((one) => found.has(one)) ?? '')
  const spots = [
    withParents(next).map((place) => ({ place, at: place.link.start })),
    withParents(previous).map((place) => ({ place, at: place.chainEnd })),
  ]
    .flat()
    .map(({ place, at }) => ({ at, prefix: place.prefix, depth: withParents(place).length }))
    .toSorted((one, other) => other.depth - one.depth)
  const link = calls.get(key)?.link
  return [...spots, { at: app.end.chainEnd, prefix: app.end.prefix }]
    .map(({ at, prefix }): Addition | undefined => {
      const text = link && writtenBelow({ prefix, end }, generated, link)
      return text === undefined ? undefined : { at, text, names: namesIn(link?.args) }
    })
    .find((addition) => addition !== undefined)
}

/**
 * The names that `generated` imports and the existing file has for something else: one that it
 * declares itself, or that it imports from another module, but for a component that it registers, as
 * the output of the components may have moved.
 */
function takenNames(existing: Source, generated: Source): ReadonlySet<string> {
  const imported = importsOf(existing)
  const declared = new Set(declaredIn(existing))
  const components = modelsIn(existing).flatMap(propertiesOf)
  const registered = new Set(components.flatMap(({ property }) => namesIn(property.value)))
  const names = [...importsOf(generated)].filter(([name, { from }]) => {
    const other = imported.get(name)
    const isSame = !other || moduleOf(other.from) === moduleOf(from)
    return declared.has(name) || !(isSame || registered.has(name))
  })
  return new Set(names.map(([name]) => name))
}

/** What a file does, without what it imports. */
function bodyOf({ program }: Source) {
  return program.body.filter(({ type }) => type !== 'ImportDeclaration')
}

/** Whether a file has a module: it reads what it imports of it, or names it in an `import()`. */
function isUsing(source: Source, from: string) {
  const body = bodyOf(source)
  const read = new Set(namesIn(body))
  const own = [...importsOf(source)].filter(([, one]) => moduleOf(one.from) === moduleOf(from))
  return (
    own.some(([name]) => read.has(name)) ||
    textsIn(body).some((text) => moduleOf(text) === moduleOf(from))
  )
}

/** A call as a warning names it: `GET /items`, or `.use(items)`. */
function nameOf(link: Link) {
  const { method, path } = routeOf(link) ?? {}
  return path
    ? `${method?.toUpperCase()} ${stringOf(path)}`
    : `.use(${namesIn(link.args).join('.')})`
}

/**
 * The calls that only the generated file has, as changes of the existing one: a new route, a new
 * module, and the components they name. `read` are the names that these calls read, and `unwanted`
 * those that are not to be imported, as the file has them for something else or has no use for them.
 *
 * Elysia answers with the last registration of a route, so a stub would take the place of a handler
 * that is there, and a module that is mounted once more is open where the user has it behind a guard.
 * Whatever may be there already is not added, and a warning says so.
 */
export function editChains(
  existing: Source,
  generated: Source,
  file: string,
  neighbors: readonly Neighbor[],
) {
  const name = expressionsOf(generated)
    .flatMap((one) => one.name ?? [])
    .find((one) => appOf(generated, one) !== undefined)
  const taken = name === undefined ? new Set<string>() : takenNames(existing, generated)
  if (name === undefined || !declaredIn(existing).includes(name)) {
    return { edits: [], read: new Set<string>(), unwanted: taken }
  }
  const app = appOf(existing, name)
  const [found, calls] = [callsOf(existing, app), callsOf(generated, appOf(generated, name))]
  const { answerOf, isSlashed } = answersOf(existing, app, neighbors)
  const imported = importsOf(generated)
  const sources = [existing, ...neighbors.flatMap(({ source }) => source ?? [])]
  const unread = neighbors.find(({ source }) => source === undefined)?.from
  // A module that the file reads without an import has lost that, and is mounted all the same.
  const bound = new Set([...importsOf(existing).keys(), ...declaredIn(existing)])
  const lost = new Set(namesIn(bodyOf(existing)).filter((one) => !bound.has(one)))
  const mounts = [...calls.values()].flatMap(({ link }) =>
    routeOf(link) ? [] : namesIn(link.args),
  )
  const modules = new Set(
    mounts.filter((one) => {
      const from = imported.get(one)?.from ?? one
      return lost.has(one) || sources.some((source) => isUsing(source, from))
    }),
  )

  /** `true` where the file has it, why it is not added, or what is. */
  const outcomeOf = (key: string, link: Link): true | string | Addition => {
    const { method, path } = routeOf(link) ?? {}
    const route = path && { method, path: segmentsOf(stringOf(path)) ?? [] }
    const names = namesIn(link.args)
    const answer = route ? answerOf(route) : names.some((one) => modules.has(one))
    if (found.has(key) || answer === true) return true
    if (typeof answer === 'string') return answer
    if (!route && unread) return `it may be mounted in ${unread}, which cannot be read`
    if (!app) return `its ${name} is no chain of a new Elysia() that can be read`
    const models = placeModels([existing, generated], app, [link])
    const others = [names, ...models.map((model) => model.names)].flat()
    const own = [...new Set(others.filter((one) => taken.has(one)))]
    if (own.length > 0) return `it has ${own.join(', ')} for something else`
    const end = route && isSlashed(route) ? '/' : ''
    const addition = placeCall(generated, calls, { key, end }, { found, app })
    return addition ?? 'its routes are below another path'
  }

  const outcomes = [...calls].map(([key, { link }]) => ({ link, outcome: outcomeOf(key, link) }))
  const left = outcomes.flatMap(({ link, outcome }) =>
    typeof outcome === 'string' ? [{ link, reason: outcome }] : [],
  )
  for (const [reason, those] of Map.groupBy(left, (one) => one.reason)) {
    const list = those.map(({ link }) => nameOf(link)).join(', ')
    console.warn(`[asphodelos] ${list} cannot be added to ${file}, as ${reason}`)
  }
  const added = outcomes.flatMap(({ link, outcome }) =>
    typeof outcome === 'object' ? [{ link, addition: outcome }] : [],
  )
  const links = added.map(({ link }) => link)
  const additions = [
    app ? placeModels([existing, generated], app, links) : [],
    added.map(({ addition }) => addition),
  ].flat()
  const read = new Set(additions.flatMap(({ names }) => names))
  return {
    edits: additions.map(({ at, text }) => behind(existing, at, text)),
    read,
    unwanted: new Set([...taken, ...mounts.filter((one) => !read.has(one) && !lost.has(one))]),
  }
}
