import {
  callsIn,
  chainOf,
  endOfChain,
  expressionsOf,
  importsOf,
  placesOf,
  prefixOf,
  routeOf,
  startsIn,
} from './chain.js'
import type { Calls, Chain, Link } from './chain.js'
import { namesIn, propertiesOf, stringOf } from './node.js'
import { textOf } from './syntax.js'
import type { Edit, Source } from './syntax.js'

/** A call of the generated file as it is written below `prefix`, `undefined` where it cannot be. */
function writtenBelow(prefix: string, { code }: Source, { args, start, end }: Link) {
  const [first] = args
  const path = stringOf(first)
  if (prefix === '' || path === undefined || !first) return code.slice(start, end)
  const rest = path.slice(prefix.length)
  if (!path.startsWith(prefix) || !(rest === '' || rest.startsWith('/'))) return undefined
  return `${code.slice(start, first.start)}${JSON.stringify(rest || '/')}${code.slice(first.end, end)}`
}

/** The object of a `.model({…})`, which registers components by their names. */
function modelsOf({ name, args }: Link) {
  const [models] = args
  return name === 'model' && models?.type === 'ObjectExpression' ? models : undefined
}

/** The components that only the generated file registers, put into the chain of the existing one. */
function placeModels(existing: Source, generated: Source, chain: Chain): readonly Addition[] {
  const registeredIn = (source: Source) =>
    placesOf(source).flatMap(({ link }) => propertiesOf(modelsOf(link)))
  const known = new Set(registeredIn(existing).map(({ name }) => name))
  const missing = registeredIn(generated).filter(({ name }) => !known.has(name))
  if (missing.length === 0) return []
  const text = missing.map(({ property }) => textOf(generated.code, property)).join(',')
  const names = missing.flatMap(({ property }) => namesIn(property.value))
  const own = chain.links.map(modelsOf).find((models) => models !== undefined)
  const before = own?.properties.at(-1)
  if (before) return [{ at: before.end, text: `,${text}`, names }]
  if (own) return [{ at: own.start + 1, text, names }]
  return [{ at: chain.root.end, text: `.model({${text}})`, names }]
}

/** Text to put into the existing file, and the names it reads. */
type Addition = { readonly at: number; readonly text: string; readonly names: readonly string[] }

/** Where a call can go, and what is in front of its path there. */
type Spot = { readonly at: number; readonly prefix: string }

/**
 * A call that only the generated file has, put in front of the one that follows it there, so that a
 * guard which the user wrote in between holds for it too. Where none follows, it goes to the end of
 * the chain with the one before it, which can be the chain in a `.guard(…)`, or to `last`.
 */
function placeCall(source: Source, calls: Calls, key: string, found: Calls, last: Spot) {
  const keys = [...calls.keys()]
  const index = keys.indexOf(key)
  const next = found.get(keys.slice(index + 1).find((one) => found.has(one)) ?? '')
  const previous = found.get(keys.slice(0, index).findLast((one) => found.has(one)) ?? '')
  const spots: readonly Spot[] = [
    ...(next ? [{ at: next.link.start, prefix: next.prefix }] : []),
    ...(previous ? [{ at: previous.chainEnd, prefix: previous.prefix }] : []),
    last,
  ]
  const link = calls.get(key)?.link
  return spots
    .map(({ at, prefix }): Addition | undefined => {
      const text = link && writtenBelow(prefix, source, link)
      return text === undefined ? undefined : { at, text, names: namesIn(link?.args) }
    })
    .find((addition) => addition !== undefined)
}

/**
 * The names that `generated` imports and the existing file has for something else: one that it
 * declares itself, or that a module to mount shares with another import, `status` of `elysia`.
 */
function takenNames(existing: Source, generated: Source, calls: Calls): ReadonlySet<string> {
  const imported = importsOf(existing)
  const declared = new Set(expressionsOf(existing).map(({ name }) => name))
  const mounted = new Set(
    [...calls.values()].flatMap(({ link }) => (link.name === 'use' ? namesIn(link.args) : [])),
  )
  const names = [...importsOf(generated)].filter(([name, { from }]) => {
    const other = imported.get(name)
    return declared.has(name) || (mounted.has(name) && other !== undefined && other.from !== from)
  })
  return new Set(names.map(([name]) => name))
}

/** A call as a warning names it: `GET /items`, or `.use(items)`. */
function nameOf(link: Link | undefined) {
  const route = routeOf(link)
  if (route) return `${route.method.toUpperCase()} ${route.text}`
  return `.use(${namesIn(link?.args).join('.')})`
}

/**
 * The calls that only the generated file has, as changes of the existing one: a new route, a new
 * module, and the components they name. `read` are the names that these calls read, and `taken` those
 * that the file has for something else, for which nothing is added.
 *
 * Elysia answers with the last registration of a route, so a stub would take the place of a handler
 * that the file has where it cannot be told. No route is added then, with a warning: to a file that
 * writes a path as anything but a text, and to one that has a chain but no route any more.
 */
export function editChains(existing: Source, generated: Source, file: string) {
  const [found, calls] = [callsIn(existing), callsIn(generated)]
  const taken = takenNames(existing, generated, calls)
  const names = new Set(expressionsOf(generated).map(({ name }) => name))
  const own = expressionsOf(existing).find(({ name }) => name !== undefined && names.has(name))
  const [start] = own ? startsIn(own.node) : []
  if (!start) return { edits: [], read: new Set<string>(), taken }
  const chain = chainOf(start)
  const routes = placesOf(existing).flatMap(({ link }) => routeOf(link) ?? [])
  const isEmpty = chain.root.type === 'NewExpression' && chain.links.length === 0
  const isUnclear =
    [...calls.values()].some(({ link }) => routeOf(link) !== undefined) &&
    (routes.length === 0 ? !isEmpty : routes.some(({ text }) => text === undefined))
  const last = { at: endOfChain(chain), prefix: prefixOf(chain.root) }
  const models = isUnclear ? [] : placeModels(existing, generated, chain)
  const takenIn = (list: readonly string[]) => list.filter((name) => taken.has(name))
  const outcomes = [...calls.keys()]
    .filter((key) => !found.has(key))
    .map((key) => {
      const link = calls.get(key)?.link
      const others = takenIn([...namesIn(link?.args), ...models.flatMap((model) => model.names)])
      const addition =
        isUnclear || others.length > 0 ? undefined : placeCall(generated, calls, key, found, last)
      const reason =
        others.length > 0
          ? `has ${[...new Set(others)].join(', ')} for something else`
          : 'does not show where its routes are'
      return { name: nameOf(link), addition, reason }
    })
  const left = outcomes.filter(({ addition }) => addition === undefined)
  for (const [reason, those] of Map.groupBy(left, (outcome) => outcome.reason)) {
    const list = those.map(({ name }) => name).join(', ')
    console.warn(`[asphodelos] ${list} cannot be added to ${file}, as it ${reason}`)
  }
  const additions = [
    ...models.filter((model) => takenIn(model.names).length === 0),
    ...outcomes.flatMap(({ addition }) => addition ?? []),
  ]
  return {
    edits: additions.map(({ at, text }): Edit => ({ start: at, end: at, text })),
    read: new Set(additions.flatMap((addition) => addition.names)),
    taken,
  }
}
