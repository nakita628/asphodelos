import type { Node, Statement } from 'oxc-parser'

import { belowOf, chainsOn, isElysia, placesIn, prefixOf, returnedBy, rootOf } from './app.js'
import type { Place } from './app.js'
import { chainOf, loadedIn, mountable, routeOf } from './chain.js'
import type { Link, Route } from './chain.js'
import { answersOf } from './match.js'
import type { Answer, Answers } from './match.js'
import { isFunction, namesIn } from './node.js'
import { formsOf, joined } from './path.js'
import {
  declarationsIn,
  declaredAs,
  exportOf,
  importsOf,
  lookInto,
  lookUp,
  namesOf,
  targetOf,
} from './scope.js'
import type { Code, File, Found, Project } from './scope.js'
import { textOf } from './syntax.js'
import type { Source } from './syntax.js'

/** What an app answers and mounts, as far as the files of the user tell. */
export type Served = {
  readonly answers: Answers
  /** What it puts in front of all of its paths. */
  readonly prefix: string
  /** What is in front of the paths of each app that it is made of, by {@link idOf}. */
  readonly fronts: ReadonlyMap<string, readonly (string | undefined)[]>
  /** What the imports that it reads lead to. */
  readonly reached: ReadonlySet<string>
  /** What it mounts that cannot be read. */
  readonly unread: ReadonlySet<string>
  /** Its calls in the file itself, on whichever app, that have a known place. */
  readonly places: readonly Place[]
}

export const NOTHING: Served = {
  answers: answersOf([]),
  prefix: '',
  fronts: new Map(),
  reached: new Set(),
  unread: new Set(),
  places: [],
}

/** Code by the file and the place that it is at. */
export function idOf({ path }: Pick<File, 'path'>, { start, end }: Pick<Node, 'start' | 'end'>) {
  return `${path}:${start}-${end}`
}

/** Whether a call may be one of an app. An HTTP client has the same methods. */
function isOnApp(project: Project, { path, source }: File, root: Node, route: Route) {
  if (source === undefined || isElysia(source, root)) return true
  if (root.type !== 'Identifier') return route.path !== undefined
  const from = importsOf(source).get(root.name)?.from
  if (from !== undefined && targetOf(from, path, project) === undefined) return false
  const isBound = from !== undefined || declaredAs(source, root.name) !== undefined
  return route.path !== undefined || !isBound
}

/** The names that a file has for what `isOn` holds for. */
function namesOn({ program }: Source, isOn: (node: Node) => boolean): ReadonlySet<string> {
  const names = program.body.flatMap(declarationsIn).filter(([, node]) => isOn(node))
  return new Set(names.map(([name]) => name))
}

/** The function that a statement gives one of `names` to, `register(app)`. */
function givenTo(statement: Statement, names: ReadonlySet<string>) {
  if (statement.type !== 'ExpressionStatement') return undefined
  const { expression } = statement
  if (expression.type !== 'CallExpression') return undefined
  const { callee, arguments: args } = expression
  const [first] = args
  const isGiven = first?.type === 'Identifier' && names.has(first.name)
  return isGiven && callee.type === 'Identifier' ? callee.name : undefined
}

/**
 * What the app that a file exports as `name` serves. It is followed through the constants, the
 * functions and the files that it is made of. A call whose place cannot be told, in a loop or in a
 * function that is given more than the app, may be anywhere.
 */
export function servedBy(project: Project, file: File, name: string): Served {
  const look = { ...project, reached: new Set<string>() }
  const answers: Answer[] = []
  const fronts = new Map<string, readonly (string | undefined)[]>()
  const unread = new Set<string>()
  const here: Place[] = []
  // The calls that have a known place, and the code that may have others.
  const placed = new Set<string>()
  const rest: Code[] = []
  const [served, within, visited] = [new Set<string>(), new Set<string>(), new Set<string>()]

  function answer(at: File, link: Link, route: Route, stand?: Place) {
    const [first] = link.args
    const path = first && at.source ? textOf(at.source.code, first) : ''
    const text = `${link.name === undefined ? '[…]' : `.${link.name}`}(${path}, …)`
    const forms = formsOf(joined(stand?.front ?? '', route.path ?? '*') ?? '')
    const isEnd = stand?.front === undefined
    const own = at.path === file.path ? stand : undefined
    answers.push({ ...route, link, forms, isEnd, text, file: at.path, place: own })
  }

  function follow(found: Found | undefined, read: (code: Code) => void) {
    if (found && 'unread' in found) unread.add(found.unread)
    else if (found) read(found)
  }

  /** `isGiven` says that the code is in a function, which may be given what it mounts. */
  function place(at: File, places: readonly Place[], isGiven: boolean) {
    if (at.path === file.path) here.push(...places)
    for (const one of places) {
      const { link } = one
      placed.add(idOf(at, link))
      const route = routeOf(link)
      if (route) answer(at, link, route, one)
      const isMounting = ['use', 'guard', 'group'].includes(link.name ?? '')
      for (const node of mountable(link)) {
        // The calls in a function that is written there have places of their own.
        if (isMounting && !isFunction(node)) serve({ file: at, node }, belowOf(one), isGiven)
        else rest.push({ file: at, node })
      }
    }
  }

  /** Reads what is mounted at a known place. */
  function serve(code: Code, front: string | undefined, isGiven = false) {
    const { file: at, node } = code
    const { source } = at
    const id = idOf(at, node)
    if (!source || within.has(id) || served.has(`${id} ${front}`)) return
    served.add(`${id} ${front}`)
    within.add(id)
    const { root, links } = chainOf(node)
    const start = rootOf(source, node)
    if (isElysia(source, start)) {
      const key = idOf(at, start)
      fronts.set(key, [...(fronts.get(key) ?? []), front])
      const isOn = (one: Node) => rootOf(source, one) === start
      const chains = new Set([...chainsOn(source, isOn), node])
      for (const one of chains) visited.add(idOf(at, one))
      const below = { front: joined(front, prefixOf(start)), root: start }
      place(
        at,
        [...chains].flatMap((one) => placesIn(one, below)),
        isGiven,
      )
      const names = namesOn(source, isOn)
      for (const statement of source.program.body) {
        if (!namesIn(statement).some((one) => names.has(one))) continue
        // `register(app)` adds what the function writes on it, a loop or a condition may add more.
        const register = givenTo(statement, names)
        if (register !== undefined) {
          follow(lookUp(look, at, register), (given) => {
            serve(given, below.front, true)
          })
        }
        rest.push({ file: at, node: statement })
      }
    } else if (isFunction(root)) {
      place(at, placesIn(root, { front, root: undefined }), true)
      rest.push({ file: at, node: root })
    } else if (root.type === 'ArrayExpression' && links.length === 0) {
      for (const one of root.elements) if (one) serve({ file: at, node: one }, front, isGiven)
    } else if (root.type === 'Identifier' && links.length === 0) {
      const isKnown = importsOf(source).has(root.name) || namesOf(source).has(root.name)
      if (!isKnown && !isGiven) unread.add(root.name)
      follow(lookUp(look, at, root.name), (found) => {
        serve(found, front)
      })
    } else if (root.type === 'CallExpression' && root.callee.type === 'Identifier') {
      follow(lookUp(look, at, root.callee.name), (made) => {
        serveMade(code, made, front, isGiven)
      })
      rest.push({ file: at, node: root })
    } else {
      rest.push(code)
    }
    within.delete(id)
  }

  /** Reads what a function returns, `createApp()`, and the calls on that. */
  function serveMade(
    { file: at, node }: Code,
    made: Code,
    front: string | undefined,
    isGiven: boolean,
  ) {
    const { source } = made.file
    const returned = returnedBy(made.node)
    for (const one of returned) serve({ file: made.file, node: one }, front, true)
    const roots = source ? returned.map((one) => rootOf(source, one)) : []
    const [root] = source && roots.length === 1 ? roots.filter((one) => isElysia(source, one)) : []
    const prefix = root?.type === 'NewExpression' ? prefixOf(root) : undefined
    place(at, placesIn(node, { front: joined(front, prefix), root: undefined }), isGiven)
  }

  /** Reads what may be mounted anywhere. */
  function visit({ file: at, node }: Code) {
    const { source } = at
    const id = idOf(at, node)
    if (!source || visited.has(id)) return
    visited.add(id)
    const { calls, names, files } = loadedIn(node)
    for (const { link, root } of calls) {
      const route = placed.has(idOf(at, link)) ? undefined : routeOf(link)
      const start = rootOf(source, root)
      if (!route || !isOnApp(project, at, start, route)) continue
      const own = isElysia(source, start) ? prefixOf(start) : undefined
      answer(at, link, { ...route, path: joined(own ?? '', route.path) })
    }
    for (const one of new Set(names)) follow(lookUp(look, at, one), visit)
    for (const from of files) {
      if (from === undefined) unread.add('import(…)')
      else follow(lookInto(look, at, { name: '*', from }), visit)
    }
  }

  const start = exportOf(look, file, name) ?? lookUp(look, file, name)
  follow(start, (code) => {
    serve(code, '')
  })
  for (const code of rest) visit(code)
  const source = start && 'node' in start ? start.file.source : undefined
  const root = source && start && 'node' in start ? rootOf(source, start.node) : undefined
  const prefix = source && root && isElysia(source, root) ? prefixOf(root) : undefined
  return {
    answers: answersOf(answers),
    prefix: prefix ?? '',
    fronts,
    reached: look.reached,
    unread,
    places: here,
  }
}
