import type { Expression, NewExpression, Node } from 'oxc-parser'

import { chainOf, routeOf, withoutType } from './chain.js'
import type { Link } from './chain.js'
import { keyOf } from './match.js'
import { isFunction, propertiesOf, stringOf } from './node.js'
import { joined, segmentsOf } from './path.js'
import { declarationsIn, declaredAs, importsOf } from './scope.js'
import { textOf } from './syntax.js'
import type { Source } from './syntax.js'

/** A call of an app with where it stands. */
export type Place = {
  readonly link: Link
  /** The end of the chain that it is in. */
  readonly chainEnd: number
  /** What is in front of its path, `undefined` where that is not written as a text. */
  readonly front: string | undefined
  /** The `new Elysia()` that it is a call of, `undefined` in a function that is given one. */
  readonly root: NewExpression | undefined
  /** The `.guard(…)` or `.group(…)` that it is written in. */
  readonly parent?: Place
}

/** A call with those that it is written in, from the inside out. */
export function withParents(place: Place | undefined): readonly Place[] {
  return place ? [place, ...withParents(place.parent)] : []
}

/** The `Elysia` that a file declares, with the calls that are written in a chain on it. */
export type App = {
  readonly root: NewExpression
  readonly places: readonly Place[]
  /** Where its own chain ends, for what goes to no other place. */
  readonly end: Pick<Place, 'chainEnd' | 'front'>
}

/** What code starts from, read through the constants of its file. */
export function rootOf(source: Source, node: Node, seen: readonly string[] = []): Node {
  const { root } = chainOf(node)
  if (root.type !== 'Identifier' || seen.includes(root.name)) return root
  const own = declaredAs(source, root.name)
  return own ? rootOf(source, own, [...seen, root.name]) : root
}

export function isElysia(source: Source, root: Node): root is NewExpression {
  if (root.type !== 'NewExpression') return false
  const name = textOf(source.code, root.callee)
  return /(?:^|\.)Elysia$/u.test(name) || importsOf(source).get(name)?.from === 'elysia'
}

/** What an `Elysia` puts in front of its paths, `undefined` where that is not written as a text. */
export function prefixOf({ arguments: [options] }: NewExpression) {
  if (!options) return ''
  if (options.type !== 'ObjectExpression') return undefined
  const properties = propertiesOf(options)
  if (properties.length < options.properties.length) return undefined
  const prefix = properties.find(({ name }) => name === 'prefix')
  return prefix ? stringOf(prefix.property.value) : ''
}

/** Where more can be written to a chain: in front of what starts or compiles it as it is there. */
function endOfChain({ root, links }: ReturnType<typeof chainOf>) {
  const last = links.find(({ name }) => name === 'listen' || name === 'compile')
  return last?.start ?? links.at(-1)?.end ?? root.end
}

/** What a function returns. */
export function returnedBy(node: Node): readonly Expression[] {
  if (!isFunction(node) || !node.body) return []
  if (node.body.type !== 'BlockStatement') return [node.body]
  return node.body.body.flatMap((statement) =>
    statement.type === 'ReturnStatement' ? (statement.argument ?? []) : [],
  )
}

/** The chains that a function returns or writes on the app it is given. */
function chainsIn(node: Node): readonly Expression[] {
  if (!isFunction(node)) return []
  const [param] = node.params
  const statements = node.body?.type === 'BlockStatement' ? node.body.body : []
  const written = statements.flatMap((statement) =>
    statement.type === 'ExpressionStatement' ? [statement.expression] : [],
  )
  return [...written, ...returnedBy(node)].filter((expression) => {
    const { root } = chainOf(expression)
    return root.type === 'Identifier' && param?.type === 'Identifier' && root.name === param.name
  })
}

/** Every call of a chain on `root`, with those of the chains in the functions that it has. */
export function placesIn(
  node: Node,
  { front, root, parent }: Pick<Place, 'front' | 'root' | 'parent'>,
): readonly Place[] {
  if (isFunction(node)) {
    return chainsIn(node).flatMap((one) => placesIn(one, { front, root, parent }))
  }
  const chain = chainOf(node)
  const chainEnd = endOfChain(chain)
  return chain.links.flatMap((link) => {
    const place = { link, chainEnd, front, root, ...(parent ? { parent } : {}) }
    const inner = ['group', 'guard', 'use'].includes(link.name ?? '') ? link.args : []
    const below = { front: belowOf(place), root, parent: place }
    return [[place], inner.filter(isFunction).flatMap((one) => placesIn(one, below))].flat()
  })
}

/** What is in front of the paths in a `.guard(…)` or a `.group(…)`. */
export function belowOf({ link: { name, args }, front }: Pick<Place, 'link' | 'front'>) {
  return name === 'group' ? joined(front, stringOf(args[0])) : front
}

/** The code of a file that is a chain on an app: its constants and its statements. */
export function chainsOn({ program }: Source, isOn: (node: Node) => boolean): readonly Node[] {
  return program.body.flatMap((statement) => {
    const nodes =
      statement.type === 'ExpressionStatement'
        ? [statement.expression]
        : declarationsIn(statement).map(([, node]) => node)
    return nodes.filter(isOn)
  })
}

/** The app that a file declares as `name`, `undefined` where that cannot be read. */
export function appOf(source: Source, name: string): App | undefined {
  const declared = declaredAs(source, name)
  const root = declared && rootOf(source, declared)
  if (!root || !isElysia(source, root)) return undefined
  const front = prefixOf(root)
  if (front === undefined) return undefined
  const chains = chainsOn(source, (node) => rootOf(source, node) === root)
  return {
    root,
    places: chains.flatMap((node) => placesIn(node, { front, root })),
    end: { chainEnd: endOfChain(chainOf(declared)), front },
  }
}

function depthOf({ front }: Place) {
  return front?.length ?? Number.POSITIVE_INFINITY
}

/** The calls that the generator writes, by the method and path of a route or by its module. */
export type Calls = ReadonlyMap<string, Place>

/** The names that a `.use(…)` mounts as they are, one or a list of them. */
export function mountedBy({ name, args }: Link): readonly string[] {
  const all = name === 'use' ? args.map((arg) => withoutType(arg)) : []
  return all
    .flatMap((node): readonly (Node | null)[] =>
      node.type === 'ArrayExpression' ? node.elements : [node],
    )
    .flatMap((node) => (node?.type === 'Identifier' ? [node.name] : []))
}

/** `moduleOf` says what a name leads to, as a file has it imported. */
export function callsOf(places: readonly Place[], moduleOf: (name: string) => string): Calls {
  const entries = places.flatMap((place): readonly (readonly [string, Place])[] => {
    const { link, front } = place
    if (link.name === 'use') return mountedBy(link).map((name) => [moduleOf(name), place])
    const { method, path } = routeOf(link) ?? {}
    const whole = joined(front, path)
    return method === undefined || whole === undefined
      ? []
      : [[keyOf(method, segmentsOf(whole)), place]]
  })
  // Of a module that is mounted twice the one counts that has the paths of the document.
  return new Map(entries.toSorted(([, one], [, other]) => depthOf(other) - depthOf(one)))
}
