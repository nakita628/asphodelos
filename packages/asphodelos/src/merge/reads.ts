import type { Node, ObjectExpression } from 'oxc-parser'

import { returnedBy } from './app.js'
import { chainOf, withoutType } from './chain.js'
import type { Link } from './chain.js'
import { isFunction, isNode, namesIn, partsOf, propertiesOf, stringOf } from './node.js'
import { exportOf, lookUp, targetOf } from './scope.js'
import type { Code, File, Found, Project } from './scope.js'
import { textOf } from './syntax.js'

/**
 * What code reads of a request, by the names that lead to it in the context: `query.page`,
 * `request.headers`. It is `*` where the code hands the context on or cannot be read, and `package`
 * for what a package does with it.
 */
export type Reads = ReadonlySet<string>

type Path = readonly string[]

/** The names that lead to a value: `c`, `request` and `text` to `c.request.text`. */
function pathOf(node: Node): Path | undefined {
  const one = withoutType(node)
  if (one.type === 'ChainExpression') return pathOf(one.expression)
  if (one.type === 'Identifier') return [one.name]
  if (one.type !== 'MemberExpression') return undefined
  const { object, property, computed } = one
  const name = computed ? stringOf(property) : 'name' in property ? property.name : undefined
  const front = pathOf(object)
  return front && [...front, name ?? '*']
}

/** What the function that a call is of reads of the argument at a place. */
type Follow = (callee: Node, at: number) => readonly Path[]

/** What code reads of a value that a pattern takes apart, or that has a name. */
function boundBy(pattern: Node, code: unknown, follow: Follow): readonly Path[] {
  if (pattern.type === 'Identifier') return pathsOf(pattern.name, code, follow)
  if (pattern.type === 'AssignmentPattern') return boundBy(pattern.left, code, follow)
  if (pattern.type !== 'ObjectPattern') return [[]]
  return pattern.properties.flatMap((one) => {
    if (one.type === 'RestElement') return boundBy(one.argument, code, follow)
    const { key, computed, value } = one
    const name = !computed && key.type === 'Identifier' ? key.name : stringOf(key)
    return boundBy(value, code, follow).map((path) => [name ?? '*', path].flat())
  })
}

/** What code reads of the value that `name` is, an empty path where it hands that on. */
function pathsOf(name: string, code: unknown, follow: Follow): readonly Path[] {
  const paths: Path[] = []
  /** Whether `from` leads to a part of the value, of which `read` tells what is read then. */
  function isPart(from: Path | null | undefined, read: () => readonly Path[]) {
    if (from?.[0] !== name) return false
    const front = from.slice(1)
    paths.push(...read().map((path) => [front, path].flat()))
    return true
  }
  /** Reads what is in the brackets of `headers[key]`. */
  function visitKeys(node: Node) {
    const one = withoutType(node)
    if (one.type === 'ChainExpression') visitKeys(one.expression)
    if (one.type !== 'MemberExpression') return
    if (one.computed) visit(one.property)
    visitKeys(one.object)
  }
  function visit(node: unknown) {
    if (Array.isArray(node)) for (const one of node) visit(one)
    if (!isNode(node)) return
    const path = pathOf(node)
    if (path) {
      if (path[0] === name) paths.push(path.slice(1))
      visitKeys(node)
    } else if (node.type.startsWith('TS')) {
      if ('expression' in node) visit(node.expression)
    } else if (isFunction(node)) {
      // A parameter of that name is another value.
      if (!namesIn(node.params).includes(name)) visit(node.body)
    } else if (node.type === 'VariableDeclarator') {
      const { id, init } = node
      if (!isPart(init && pathOf(init), () => boundBy(id, code, follow))) visit(init)
    } else if (node.type === 'CallExpression') {
      const { callee, arguments: args } = node
      visit(callee)
      for (const [at, arg] of args.entries()) {
        if (!isPart(pathOf(arg), () => follow(callee, at))) visit(arg)
      }
    } else {
      for (const one of partsOf(node)) visit(one)
    }
  }
  visit(code)
  return paths
}

/** What a value has by the names behind it: a method of a class, a property of an object. */
function memberOf(code: Code, [name, ...others]: Path, project: Project): Found | undefined {
  if (name === undefined) return code
  const { file, node } = code
  const inside = (value: unknown) =>
    isNode(value) ? memberOf({ file, node: value }, others, project) : undefined
  if (node.type === 'Program') {
    const found = exportOf({ ...project, reached: new Set() }, file, name)
    return found && 'node' in found ? memberOf(found, others, project) : found
  }
  if (node.type === 'NewExpression') {
    const path = pathOf(node.callee)
    const made = path && foundBy(path, code, project)
    return made && 'node' in made ? memberOf(made, [name, ...others], project) : undefined
  }
  if (node.type === 'ObjectExpression') {
    return inside(propertiesOf(node).find((one) => one.name === name)?.property.value)
  }
  if (node.type !== 'ClassDeclaration' && node.type !== 'ClassExpression') return undefined
  const text = file.source?.code ?? ''
  const member = node.body.body.find((one) => 'key' in one && textOf(text, one.key) === name)
  return inside(member && 'value' in member ? member.value : undefined)
}

/** What the names in a file lead to, `undefined` where that is no code of the user. */
function foundBy([name = '', ...others]: Path, { file }: Code, project: Project) {
  const found = lookUp({ ...project, reached: new Set() }, file, name)
  if (!found || 'unread' in found || others.length === 0) return found
  return memberOf(found, others, project) ?? { unread: name }
}

/** What a function reads of the argument at a place. */
function readAt(code: Code, at: number, project: Project, seen: readonly Node[]): readonly Path[] {
  const { file } = code
  const node = withoutType(code.node)
  if (seen.includes(node)) return []
  const through = [...seen, node]
  if (isFunction(node)) {
    const param = node.params[at]
    return param
      ? boundBy(param, node.body, (callee, index) =>
          readAt({ file, node: callee }, index, project, through),
        )
      : []
  }
  const path = pathOf(node)
  if (!path) return [[]]
  const found = foundBy(path, code, project)
  if (!found) return [['package']]
  // While the files of the user are not read yet, nothing is known of what is in them.
  if ('unread' in found) return project.files.size === 0 ? [] : [[]]
  return readAt(found, at, project, through)
}

// A value in place of a handler reads nothing.
const VALUES = new Set(['Literal', 'TemplateLiteral', 'ObjectExpression', 'NewExpression'])

/** What a handler or a hook reads of a request: a function, a list of them or a value. */
function readBy(code: Code, project: Project): readonly string[] {
  const { file } = code
  const node = withoutType(code.node)
  if (VALUES.has(node.type)) return []
  if (node.type === 'ArrayExpression') {
    return node.elements.flatMap((one) => (one ? readBy({ file, node: one }, project) : []))
  }
  return readAt({ file, node }, 0, project, []).map((path) => {
    // A package that is given a part of the request has no more than that.
    const isGiven = path.length > 1 && path.at(-1) === 'package'
    return (isGiven ? path.slice(0, -1) : path).join('.') || '*'
  })
}

// What a route or a guard has in its options besides hooks.
const OTHERS = new Set([
  'params',
  'query',
  'headers',
  'cookie',
  'body',
  'response',
  'detail',
  'tags',
])

/** What the hooks in the options of a route, a guard or a macro read. */
function readByHooks(file: File, options: ObjectExpression, project: Project) {
  const isSpread = options.properties.some(({ type }) => type === 'SpreadElement')
  const all = propertiesOf(options).flatMap(({ name, property: { value } }) => {
    // `parse: 'text'` makes another body.
    if (name === 'parse' && stringOf(value) !== undefined) return ['request.body']
    return OTHERS.has(name) ? [] : readBy({ file, node: value }, project)
  })
  return isSpread ? ['*', ...all] : all
}

/** What the hooks that a macro stands for read: they are an object, or what a function returns. */
function readByMacro(file: File, node: Node, project: Project) {
  const made = isFunction(node) ? returnedBy(node) : [node]
  return made
    .map(withoutType)
    .flatMap((one) => (one.type === 'ObjectExpression' ? readByHooks(file, one, project) : ['*']))
}

/** Whether what an app uses comes from a package: `cors()`, or a constant that is that. */
function isOfPackage(code: Code, project: Project, seen: readonly Node[] = []): boolean {
  const { file } = code
  const { root } = chainOf(code.node)
  if (seen.includes(root) || isFunction(root) || root.type === 'NewExpression') return false
  if (root.type === 'ArrayExpression') {
    return root.elements.some((node) => node && isOfPackage({ file, node }, project, seen))
  }
  if (root.type === 'ImportExpression') {
    return targetOf(stringOf(root.source) ?? '', file.path, project) === undefined
  }
  const isCall = root.type === 'CallExpression'
  const path = pathOf(isCall ? root.callee : root)
  const found = path && foundBy(path, code, project)
  if (!found) return true
  if ('unread' in found) return project.files.size > 0
  return !isCall && isOfPackage(found, project, [...seen, root])
}

const HOOK = /^(?:on(?:[A-Z]\w*)?|map[A-Z]\w*|derive|resolve|parser)$/u

/** What code reads of the requests to an app by a call on that, but for a route. */
export function readByCall({ name = '', args }: Link, file: File, project: Project) {
  if (HOOK.test(name)) return args.flatMap((node) => readBy({ file, node }, project))
  if (name === 'use') {
    return args.some((node) => isOfPackage({ file, node }, project)) ? ['package'] : []
  }
  const objects = args.flatMap((arg) => (arg.type === 'ObjectExpression' ? [arg] : []))
  if (name === 'guard' || name === 'group') {
    return objects.flatMap((one) => readByHooks(file, one, project))
  }
  if (name !== 'macro') return []
  // `.macro('auth', …)` is one, `.macro({ auth: … })` has one by each name.
  const [first, second] = args
  const macros =
    second === undefined && first?.type === 'ObjectExpression'
      ? propertiesOf(first).map(({ property }) => property.value)
      : [second ?? first]
  return macros.flatMap((one) => (one ? readByMacro(file, one, project) : []))
}

/** What the handler of a route and the hooks in its options read. */
export function readByRoute({ args }: Link, file: File, project: Project) {
  return args.flatMap((node) =>
    node.type === 'ObjectExpression'
      ? readByHooks(file, node, project)
      : readBy({ file, node }, project),
  )
}

/** Whether code reads a part of a request, `query`. */
export function isRead(part: string, reads: Reads) {
  return [...reads].some((one) => one === '*' || one.split('.')[0] === part)
}

// What a `Request` has besides its body.
const HEAD = new Set(['headers', 'method', 'mode', 'redirect', 'referrer', 'signal', 'url'])

/** Whether code reads the body of a request itself. */
export function isBodyRead(reads: Reads) {
  return [...reads].some((one) => {
    const [part, name] = one.split('.')
    return one === '*' || (part === 'request' && !HEAD.has(name ?? ''))
  })
}
