import type { Argument, Expression } from 'oxc-parser'

import { isFunction, isNode, namesIn, stringOf } from './node.js'
import { declarationOf, textOf } from './syntax.js'
import type { Source } from './syntax.js'

// Those that the generator writes a route by.
const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch'])

// The other calls whose function runs for a request, not as the file is loaded.
const HANDLED = /^(?:all|route|derive|resolve|trace|macro|(?:on|map)[A-Z]\w*)$/u

/** A call of a method, `.get('/items', …)`, written from `start` to `end`. */
export type Link = {
  /** `undefined` for `app[method](…)`. */
  readonly name: string | undefined
  readonly args: readonly Argument[]
  readonly start: number
  readonly end: number
}

/** `new Elysia().use(auth).get('/items', …)`: what it starts from, and the calls on that. */
type Chain = { readonly root: Expression; readonly links: readonly Link[] }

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
  const { root, links } = chainOf(object)
  const name = !computed && property.type === 'Identifier' ? property.name : undefined
  return {
    root,
    links: [...links, { name, args: node.arguments, start: object.end, end: node.end }],
  }
}

/**
 * Every call of a method in `node`, with what its chain starts from, but for those that a handler or
 * a hook makes when it runs.
 */
export function callsIn(node: unknown): readonly { link: Link; root: Expression }[] {
  if (Array.isArray(node)) return node.flatMap(callsIn)
  if (!isNode(node)) return []
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') {
    return Object.values(node).flatMap(callsIn)
  }
  const { root, links } = chainOf(node)
  return links.flatMap((link, index) => {
    const { name = '', args } = link
    const isHandled = METHODS.has(name) || HANDLED.test(name)
    const inner = callsIn(args.filter((arg) => !(isHandled && isFunction(arg))))
    return [index === 0 ? callsIn(root) : [], { link, root }, inner].flat()
  })
}

/** The method of a route, `undefined` for any, and its path: `.get('/items', …)`. */
export function routeOf({ name, args }: Link) {
  if (args.length < 2) return undefined
  if (name === 'route') return { method: stringOf(args[0])?.toLowerCase(), path: args[1] }
  if (name === undefined || name === 'all') return { method: undefined, path: args[0] }
  return METHODS.has(name) ? { method: name, path: args[0] } : undefined
}

/** The segments of a path, `undefined` where it stands for several or is not a plain text. */
export function segmentsOf(path: string | undefined) {
  return path === undefined || /[*?]/u.test(path) ? undefined : path.split('/').filter(Boolean)
}

/** A segment without the name of the parameter in it. */
export function unnamed(segment: string | undefined) {
  return segment?.replace(/:.*/u, ':')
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
    return node.type === 'ExpressionStatement' ? [{ name: undefined, node: node.expression }] : []
  })
}

/** The names that a file has for values of its own, also those that it only exports them as. */
export function declaredIn({ program }: Source) {
  return program.body.flatMap((statement) => {
    if (statement.type === 'ExportNamedDeclaration' && statement.declaration === null) {
      return statement.specifiers.flatMap(({ exported }) => namesIn(exported))
    }
    const node = declarationOf(statement)
    if (node.type === 'VariableDeclaration') {
      return node.declarations.flatMap(({ id }) => namesIn(id))
    }
    const isNamed = node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration'
    return isNamed ? namesIn(node.id) : []
  })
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

/** Whether an import is of a file, `./reads` or `@/reads`, not of a package. */
export function isFile(from: string) {
  return /^(?:\.\.?|[@~#])\//u.test(from)
}

/** A module by the end of its specifier: `./modules/items`, `@/modules/items/index.js` are one. */
export function moduleOf(from: string) {
  const path = from.replace(/\.[cm]?[jt]s$/u, '').replace(/\/index$/u, '')
  return path.split('/').slice(-2).join('/')
}
