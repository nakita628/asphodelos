import type { Argument, Expression, Function, Node, ObjectExpression } from 'oxc-parser'

import { declarationOf, textOf } from './syntax.js'
import type { Edit, Source } from './syntax.js'

// Those that the generator writes a route by.
const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch'])

/** A call of a chain, `.get('/items', …)`, written from `start` to `end`. */
type Link = {
  readonly name: string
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

function chainOf(expression: Expression): Chain {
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

// cspell:ignore quasis -- the texts of a template literal, as ESTree calls them
function stringOf(node: Node | undefined) {
  if (node?.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  const isText = node?.type === 'TemplateLiteral' && node.expressions.length === 0
  return isText ? (node.quasis[0]?.value.cooked ?? undefined) : undefined
}

/** The properties of an object literal by name. */
function propertiesOf(object: ObjectExpression | undefined) {
  return (object?.properties ?? []).flatMap((property) => {
    if (property.type !== 'Property' || property.computed) return []
    const { key } = property
    const name = key.type === 'Identifier' ? key.name : stringOf(key)
    return name === undefined ? [] : [{ name, property }]
  })
}

/** What an `Elysia` puts in front of its paths: `new Elysia({ prefix: '/v1' })`. */
function prefixOf(root: Expression) {
  const [options] = root.type === 'NewExpression' ? root.arguments : []
  if (options?.type !== 'ObjectExpression') return ''
  const prefix = propertiesOf(options).find(({ name }) => name === 'prefix')
  return stringOf(prefix?.property.value) ?? ''
}

/** Where a chain starts in `node`: what a function returns or calls, or the expression itself. */
function startsIn(node: Expression | Function): readonly Expression[] {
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
function routeOf(link: Link | undefined) {
  const { name, args } = link ?? { name: '', args: [] }
  const [method, path] =
    name === 'route' ? [stringOf(args[0])?.toLowerCase(), args[1]] : [name, args[0]]
  if (method === undefined || !METHODS.has(method) || args.length < 2) return undefined
  return { method, path, text: stringOf(path) }
}

/** A call with where it stands: the end of its chain, and what is in front of its path there. */
type Place = { readonly link: Link; readonly chainEnd: number; readonly prefix: string }

/** Where more can be written to a chain: in front of a `.listen(…)`, as it starts what is there. */
function endOfChain({ root, links }: Chain) {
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

/** What each imported name is where it comes from, whatever it is called in the file. */
function importsOf({ code, program }: Source): ReadonlyMap<string, string> {
  return new Map(
    program.body.flatMap((statement) =>
      statement.type === 'ImportDeclaration'
        ? statement.specifiers.map((specifier): readonly [string, string] => {
            const name =
              specifier.type === 'ImportSpecifier' ? textOf(code, specifier.imported) : 'default'
            return [specifier.local.name, `${name} of ${statement.source.value}`]
          })
        : [],
    ),
  )
}

/** The calls that the generator writes, by what tells one from the others. */
type Calls = ReadonlyMap<string, Place>

/**
 * The routes among `places` by their method and path, whatever a parameter is called, and the modules
 * that are mounted by their name.
 */
function callsIn(source: Source, places: readonly Place[]): Calls {
  const imported = importsOf(source)
  return new Map(
    places.flatMap((place): readonly (readonly [string, Place])[] => {
      const { link, prefix } = place
      const [first] = link.args
      if (link.name === 'use' && first?.type === 'Identifier') {
        return [[imported.get(first.name) ?? first.name, place]]
      }
      const route = routeOf(link)
      if (route?.text === undefined) return []
      const segments = `${prefix}${route.text}`.split('/').filter(Boolean)
      const shape = segments.map((segment) => segment.replace(/:[^?]*/u, ':')).join('/')
      return [[`${route.method} /${shape}`, place]]
    }),
  )
}

/** What the statements of a file declare or call, by the name it is declared by. */
function expressionsOf({ program }: Source) {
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

/** The names that `value`, a node or a list of them, reads. */
function namesIn(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(namesIn)
  if (typeof value !== 'object' || value === null) return []
  const { type, name }: { readonly type?: unknown; readonly name?: unknown } = value
  if (type === 'Identifier' && typeof name === 'string') return [name]
  return Object.values(value).flatMap(namesIn)
}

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
function placeModels(
  generated: Source,
  written: readonly Place[],
  existing: readonly Place[],
  { root, links }: Chain,
): readonly Addition[] {
  const registered = (places: readonly Place[]) =>
    places.flatMap(({ link }) => propertiesOf(modelsOf(link)))
  const known = new Set(registered(existing).map(({ name }) => name))
  const missing = registered(written).filter(({ name }) => !known.has(name))
  if (missing.length === 0) return []
  const text = missing.map(({ property }) => textOf(generated.code, property)).join(',')
  const names = missing.flatMap(({ property }) => namesIn(property.value))
  const own = links.map(modelsOf).find((models) => models !== undefined)
  const before = own?.properties.at(-1)
  if (before) return [{ at: before.end, text: `,${text}`, names }]
  if (own) return [{ at: own.start + 1, text, names }]
  return [{ at: root.end, text: `.model({${text}})`, names }]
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
  const names = [...importsOf(generated)].filter(([name, from]) => {
    const other = imported.get(name)
    return declared.has(name) || (mounted.has(name) && other !== undefined && other !== from)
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
  const declared = expressionsOf(existing)
  const placesOf = (expressions: typeof declared) =>
    expressions.flatMap(({ node }) => startsIn(node).flatMap((one) => placesIn(one)))
  const [places, written] = [placesOf(declared), placesOf(expressionsOf(generated))]
  const [found, calls] = [callsIn(existing, places), callsIn(generated, written)]
  const taken = takenNames(existing, generated, calls)
  const generatedNames = new Set(expressionsOf(generated).map(({ name }) => name))
  const own = declared.find(({ name }) => name !== undefined && generatedNames.has(name))
  const [start] = own ? startsIn(own.node) : []
  if (!start) return { edits: [], read: new Set<string>(), taken }
  const chain = chainOf(start)
  const routes = places.flatMap(({ link }) => routeOf(link) ?? [])
  const isEmpty = chain.root.type === 'NewExpression' && chain.links.length === 0
  const isUnclear =
    written.some(({ link }) => routeOf(link) !== undefined) &&
    (routes.length === 0 ? !isEmpty : routes.some(({ text }) => text === undefined))
  const last = { at: endOfChain(chain), prefix: prefixOf(chain.root) }
  const models = isUnclear ? [] : placeModels(generated, written, places, chain)
  const takenIn = (names: readonly string[]) => names.filter((name) => taken.has(name))
  const outcomes = [...calls.keys()]
    .filter((key) => !found.has(key))
    .map((key) => {
      const link = calls.get(key)?.link
      const others = takenIn([...namesIn(link?.args), ...models.flatMap(({ names }) => names)])
      const addition =
        isUnclear || others.length > 0 ? undefined : placeCall(generated, calls, key, found, last)
      const reason =
        others.length > 0
          ? `has ${[...new Set(others)].join(', ')} for something else`
          : 'does not show where its routes are'
      return { name: nameOf(link), addition, reason }
    })
  const left = outcomes.filter(({ addition }) => addition === undefined)
  for (const [reason, calledBy] of Map.groupBy(left, (outcome) => outcome.reason)) {
    const names = calledBy.map(({ name }) => name).join(', ')
    console.warn(`[asphodelos] ${names} cannot be added to ${file}, as it ${reason}`)
  }
  const additions = [
    ...models.filter(({ names }) => takenIn(names).length === 0),
    ...outcomes.flatMap(({ addition }) => addition ?? []),
  ]
  return {
    edits: additions.map(({ at, text }): Edit => ({ start: at, end: at, text })),
    read: new Set(additions.flatMap(({ names }) => names)),
    taken,
  }
}
