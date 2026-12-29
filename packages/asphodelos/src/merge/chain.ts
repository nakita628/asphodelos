import type { Argument, Expression, Function } from 'oxc-parser'

import { propertiesOf, stringOf } from './node.js'
import { declarationOf, textOf } from './syntax.js'
import type { Source } from './syntax.js'

// Those that the generator writes a route by.
const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch'])

/** A call of a chain, `.get('/items', …)`, written from `start` to `end`. */
export type Link = {
  readonly name: string
  readonly args: readonly Argument[]
  readonly start: number
  readonly end: number
}

/** `new Elysia().use(auth).get('/items', …)`: what it starts from, and the calls on that. */
export type Chain = { readonly root: Expression; readonly links: readonly Link[] }

function withoutType(node: Expression): Expression {
  const isAround =
    node.type === 'ParenthesizedExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression'
  return isAround ? withoutType(node.expression) : node
}

export function chainOf(expression: Expression): Chain {
  const node = withoutType(expression)
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') {
    return { root: node, links: [] }
  }
  const { object, property, computed } = node.callee
  if (computed || property.type !== 'Identifier') return { root: node, links: [] }
  const { root, links } = chainOf(object)
  const link = { name: property.name, args: node.arguments, start: object.end, end: node.end }
  return { root, links: [...links, link] }
}

/** What an `Elysia` puts in front of its paths: `new Elysia({ prefix: '/v1' })`. */
export function prefixOf(root: Expression) {
  const [options] = root.type === 'NewExpression' ? root.arguments : []
  if (options?.type !== 'ObjectExpression') return ''
  const prefix = propertiesOf(options).find(({ name }) => name === 'prefix')
  return stringOf(prefix?.property.value) ?? ''
}

/** Where a chain starts in `node`: what a function returns or calls, or the expression itself. */
export function startsIn(node: Expression | Function): readonly Expression[] {
  if (node.type === 'ArrowFunctionExpression' && node.body.type !== 'BlockStatement') {
    return [node.body]
  }
  if (!('body' in node) || node.body?.type !== 'BlockStatement') {
    return 'params' in node ? [] : [node]
  }
  return node.body.body.flatMap((statement) => {
    if (statement.type === 'ReturnStatement') return statement.argument ?? []
    return statement.type === 'ExpressionStatement' ? [statement.expression] : []
  })
}

/** The method and the path of a route: `.get('/items', …)`, or `.route('GET', '/items', …)`. */
export function routeOf(link: Link | undefined) {
  const { name, args } = link ?? { name: '', args: [] }
  const [method, path] =
    name === 'route' ? [stringOf(args[0])?.toLowerCase(), args[1]] : [name, args[0]]
  if (method === undefined || !METHODS.has(method) || args.length < 2) return undefined
  return { method, path, text: stringOf(path) }
}

/** A call with where it stands: the end of its chain, and what is in front of its path there. */
export type Place = { readonly link: Link; readonly chainEnd: number; readonly prefix: string }

/** Where more can be written to a chain: in front of a `.listen(…)`, as it starts what is there. */
export function endOfChain({ root, links }: Chain) {
  return links.find(({ name }) => name === 'listen')?.start ?? links.at(-1)?.end ?? root.end
}

/** Every call of a chain and of the chains in it: those of `.guard(…, (app) => app.get(…))`. */
function placesIn(expression: Expression, outer = ''): readonly Place[] {
  const chain = chainOf(expression)
  const chainEnd = endOfChain(chain)
  const prefix = `${outer}${prefixOf(chain.root)}`
  const inside = (args: readonly Argument[], inner: string) =>
    args
      .flatMap((argument) => (argument.type === 'SpreadElement' ? [] : startsIn(argument)))
      .flatMap((one) => placesIn(one, inner))
  const around = chain.root.type === 'CallExpression' ? inside(chain.root.arguments, outer) : []
  const places = chain.links.flatMap((link): readonly Place[] => {
    if (routeOf(link)) return [{ link, chainEnd, prefix }]
    const group = link.name === 'group' ? stringOf(link.args[0]) : undefined
    return [[{ link, chainEnd, prefix }], inside(link.args, `${prefix}${group ?? ''}`)].flat()
  })
  return [...around, ...places]
}

/** What the statements of a file declare or call, by the name it is declared by. */
export function expressionsOf({ program }: Source) {
  return program.body.flatMap((statement) => {
    const node = declarationOf(statement)
    if (node.type === 'VariableDeclaration') {
      return node.declarations.flatMap(({ id, init }) =>
        init ? [{ name: id.type === 'Identifier' ? id.name : undefined, node: init }] : [],
      )
    }
    if (node.type === 'FunctionDeclaration') return [{ name: node.id?.name, node }]
    return node.type === 'ExpressionStatement' ? [{ name: undefined, node: node.expression }] : []
  })
}

/** Every call in the chains of a file. */
export function placesOf(source: Source) {
  return expressionsOf(source).flatMap(({ node }) => startsIn(node).flatMap((one) => placesIn(one)))
}

/** What an import binds: `name` of the module `from`, whatever it is called in the file. */
type Imported = { readonly name: string; readonly from: string }

export function importsOf({ code, program }: Source): ReadonlyMap<string, Imported> {
  return new Map(
    program.body.flatMap((statement) =>
      statement.type === 'ImportDeclaration'
        ? statement.specifiers.map((specifier): readonly [string, Imported] => {
            const name =
              specifier.type === 'ImportSpecifier' ? textOf(code, specifier.imported) : 'default'
            return [specifier.local.name, { name, from: statement.source.value }]
          })
        : [],
    ),
  )
}

/** The calls that the generator writes, by what tells one from the others. */
export type Calls = ReadonlyMap<string, Place>

/**
 * The routes of a file by their method and path, whatever a parameter is called, and the modules that
 * it mounts by their name.
 */
export function callsIn(source: Source): Calls {
  const imported = importsOf(source)
  return new Map(
    placesOf(source).flatMap((place): readonly (readonly [string, Place])[] => {
      const { link, prefix } = place
      const [first] = link.args
      if (link.name === 'use' && first?.type === 'Identifier') {
        const module = imported.get(first.name)
        return [[module ? `${module.name} of ${module.from}` : first.name, place]]
      }
      const route = routeOf(link)
      if (route?.text === undefined) return []
      const segments = `${prefix}${route.text}`.split('/').filter(Boolean)
      const shape = segments.map((segment) => segment.replace(/:[^?]*/u, ':')).join('/')
      return [[`${route.method} /${shape}`, place]]
    }),
  )
}
