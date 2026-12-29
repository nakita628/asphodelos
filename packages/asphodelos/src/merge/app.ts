import type { Argument, Expression, NewExpression } from 'oxc-parser'

import {
  chainOf,
  expressionsOf,
  importsOf,
  moduleOf,
  routeOf,
  segmentsOf,
  unnamed,
} from './chain.js'
import type { Link } from './chain.js'
import { isFunction, propertiesOf, stringOf } from './node.js'
import { textOf } from './syntax.js'
import type { Source } from './syntax.js'

/** A call of an app with where it stands: the end of its chain, and what is in front of its path. */
export type Place = {
  readonly link: Link
  readonly chainEnd: number
  readonly prefix: string
  /** The `.guard(…)` or `.group(…)` that it is written in. */
  readonly parent?: Place
}

/** The `Elysia` that a file declares, with every call that is made on it as the file is loaded. */
export type App = {
  readonly root: NewExpression
  readonly places: readonly Place[]
  /** The end of the chain that it is declared by. */
  readonly end: Pick<Place, 'chainEnd' | 'prefix'>
}

/** What an expression starts from, read through the constants of the file. */
export function rootOf(
  source: Source,
  expression: Expression,
  seen: readonly string[] = [],
): Expression {
  const { root } = chainOf(expression)
  if (root.type !== 'Identifier' || seen.includes(root.name)) return root
  const declared = expressionsOf(source).find(({ name }) => name === root.name)
  return declared ? rootOf(source, declared.node, [...seen, root.name]) : root
}

export function isElysia(source: Source, root: Expression): root is NewExpression {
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

/** What a function returns or calls of the chain it is given: `(app) => app.get('/items', …)`. */
function chainsIn(node: Argument): readonly Expression[] {
  if (!(isFunction(node) && 'params' in node && node.body)) return []
  const [param] = node.params
  const expressions =
    node.body.type === 'BlockStatement'
      ? node.body.body.flatMap((statement) => {
          if (statement.type === 'ReturnStatement') return statement.argument ?? []
          return statement.type === 'ExpressionStatement' ? [statement.expression] : []
        })
      : [node.body]
  return expressions.filter((expression) => {
    const { root } = chainOf(expression)
    return root.type === 'Identifier' && param?.type === 'Identifier' && root.name === param.name
  })
}

/** Every call of a chain, and of the chains in its `.guard(…)`, `.group(…)` and `.use(…)`. */
function placesIn(expression: Expression, prefix: string, parent?: Place): readonly Place[] {
  const chain = chainOf(expression)
  const chainEnd = endOfChain(chain)
  return chain.links.flatMap((link) => {
    const place: Place = { link, chainEnd, prefix, ...(parent ? { parent } : {}) }
    const path = link.name === 'group' ? stringOf(link.args[0]) : ''
    const isNested = ['group', 'guard', 'use'].includes(link.name ?? '') && path !== undefined
    const inner = isNested ? link.args.flatMap(chainsIn) : []
    return [[place], inner.flatMap((one) => placesIn(one, `${prefix}/${path}`, place))].flat()
  })
}

/** The app that a file declares as `name`, `undefined` where that cannot be read. */
export function appOf(source: Source, name: string): App | undefined {
  const expressions = expressionsOf(source)
  const declared = expressions.find((one) => one.name === name)
  const root = declared && rootOf(source, declared.node)
  const prefix = root && isElysia(source, root) ? prefixOf(root) : undefined
  if (!root || !isElysia(source, root) || prefix === undefined) return undefined
  const places = expressions
    .filter(({ node }) => rootOf(source, node) === root)
    .flatMap(({ node }) => placesIn(node, prefix))
  return { root, places, end: { chainEnd: endOfChain(chainOf(declared.node)), prefix } }
}

/** The calls that the generator writes, by the method and path of a route or by its module. */
export type Calls = ReadonlyMap<string, Place>

export function callsOf(source: Source, app: App | undefined): Calls {
  const imported = importsOf(source)
  const entries = (app?.places ?? []).flatMap((place): readonly (readonly [string, Place])[] => {
    const { link, prefix } = place
    const [first] = link.args
    if (link.name === 'use' && first?.type === 'Identifier') {
      return [[`use ${moduleOf(imported.get(first.name)?.from ?? first.name)}`, place]]
    }
    const { method, path } = routeOf(link) ?? {}
    const segments = segmentsOf(stringOf(path))
    if (method === undefined || !segments) return []
    const whole = [...(segmentsOf(prefix) ?? []), ...segments]
    return [[`${method} ${whole.map(unnamed).join('/')}`, place]]
  })
  // Of a module that is mounted twice the one counts that has the paths of the document.
  return new Map(entries.toSorted(([, one], [, other]) => other.prefix.length - one.prefix.length))
}
