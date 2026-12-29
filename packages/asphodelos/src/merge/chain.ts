import type { Argument, Node } from 'oxc-parser'

import { isNode, partsOf, stringOf } from './node.js'

// Those that the generator writes a route by.
const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch'])

// The other calls on an app that mount nothing of what they are given: a route, a hook, a value.
const OTHERS =
  /^(?:all|route|connect|ws|on|derive|resolve|trace|macro|wrap|state|decorate|model|headers|error|parser|env|as|listen|compile|prefix|suffix|affix|(?:on|map)[A-Z]\w*)$/u

/** A call of a method, `.get('/items', …)`, written from `start` to `end`. */
export type Link = {
  /** `undefined` for `app[method](…)`. */
  readonly name: string | undefined
  readonly args: readonly Argument[]
  readonly start: number
  readonly end: number
}

/** `new Elysia().use(auth).get('/items', …)`: what it starts from, and the calls on that. */
type Chain = { readonly root: Node; readonly links: readonly Link[] }

export function withoutType(node: Node): Node {
  const isAround =
    node.type === 'ParenthesizedExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression'
  return isAround ? withoutType(node.expression) : node
}

export function chainOf(code: Node): Chain {
  const links: Link[] = []
  const queue = [withoutType(code)]
  for (const node of queue) {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') {
      return { root: node, links: links.toReversed() }
    }
    const { object, property, computed } = node.callee
    const name = !computed && property.type === 'Identifier' ? property.name : undefined
    links.push({ name, args: node.arguments, start: object.end, end: node.end })
    queue.push(withoutType(object))
  }
  return { root: code, links }
}

/** What a call on an app may mount of its arguments: no handler, no value and no hook of a guard. */
export function mountable({ name, args }: Link): readonly Argument[] {
  if (name === undefined) return args.length > 1 ? [] : args
  if (METHODS.has(name) || OTHERS.test(name)) return []
  const isAround = name === 'guard' || name === 'group'
  return args.filter(({ type }) => !(isAround && type === 'ObjectExpression'))
}

/** A call of a method with what its chain starts from. */
type Call = { readonly link: Link; readonly root: Node }

/** What code does as it is loaded, so without what a handler or a hook does for a request. */
type Loaded = {
  readonly calls: readonly Call[]
  /** The names that it reads. */
  readonly names: readonly string[]
  /** The files that it imports by `import()` or exports from, `undefined` where that is no text. */
  readonly files: readonly (string | undefined)[]
}

export function loadedIn(code: unknown): Loaded {
  const calls: Call[] = []
  const names: string[] = []
  const files: (string | undefined)[] = []
  const visit = (node: unknown) => {
    if (Array.isArray(node)) for (const one of node) visit(one)
    if (!isNode(node) || node.type === 'ImportDeclaration') return
    if (node.type.startsWith('TS')) {
      if ('expression' in node) visit(node.expression)
      return
    }
    if (node.type === 'Identifier') names.push(node.name)
    else if (node.type === 'ImportExpression') files.push(stringOf(node.source))
    else if ('source' in node && isNode(node.source)) files.push(stringOf(node.source))
    else if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
      const { root, links } = chainOf(node)
      visit(root)
      for (const link of links) {
        calls.push({ link, root })
        visit(mountable(link))
      }
    } else {
      for (const part of partsOf(node)) visit(part)
    }
  }
  visit(code)
  return { calls, names, files }
}

/** What a call answers: a method, `undefined` for any, at a path, `undefined` where it is no text. */
export type Route = { readonly method: string | undefined; readonly path: string | undefined }

/** The route that a call is, `undefined` where it is none. */
export function routeOf({ name, args }: Link): Route | undefined {
  // `.get(...list)` has what it is given in the list.
  const spread = args.findIndex(({ type }) => type === 'SpreadElement')
  const isLong = (count: number) => args.length >= count || spread !== -1
  const textAt = (at: number) => (spread === -1 || at < spread ? stringOf(args[at]) : undefined)
  if (name === 'route') {
    return isLong(3) ? { method: textAt(0)?.toLowerCase(), path: textAt(1) } : undefined
  }
  if (name === 'mount') {
    const path = args.length === 1 && spread === -1 ? '' : textAt(0)
    return { method: undefined, path: path === undefined ? undefined : `${path}/*` }
  }
  const isMethod = name !== undefined && METHODS.has(name)
  if (!isLong(2) || !(isMethod || name === undefined || name === 'all')) return undefined
  return { method: isMethod ? name : undefined, path: textAt(0) }
}
