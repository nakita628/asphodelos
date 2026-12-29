import type { Node } from 'oxc-parser'

import { withParents } from './app.js'
import type { Place } from './app.js'
import { loadedIn } from './chain.js'
import type { Link } from './chain.js'
import { isFunction, isNode, partsOf, propertiesOf, stringOf } from './node.js'
import { readByCall } from './reads.js'
import { hasSpread, isGuard, REQUEST } from './route.js'
import type { Doing } from './route.js'
import { importsOf, moduleOf, targetOf } from './scope.js'
import type { File, Project, Roots } from './scope.js'
import type { Source } from './syntax.js'

/** What a `.guard({…})` or a `.group('/items', {…}, …)` checks of a request. */
function checkedBy(link: Link): readonly string[] {
  if (!isGuard(link)) return []
  return link.args.flatMap((arg) => {
    if (isFunction(arg) || stringOf(arg) !== undefined) return []
    if (arg.type !== 'ObjectExpression' || hasSpread(arg)) return ['*']
    return propertiesOf(arg).flatMap((one) => (REQUEST.includes(one.name) ? [one.name] : []))
  })
}

/** What the guards of a file check, and where their apps go on. */
type Guards = {
  readonly checked: ReadonlySet<string>
  /** What those check that hold for more than the routes behind them in the file. */
  readonly passed: ReadonlySet<string>
  readonly links: readonly Link[]
  /** The files that it reads, and those whose apps it goes on with. */
  readonly imports: readonly string[]
  readonly bases: readonly string[]
}

const GUARDS = new WeakMap<Source, Guards>()

function hasScope({ args }: Link) {
  return args.some(
    (arg) => arg.type === 'ObjectExpression' && propertiesOf(arg).some(({ name }) => name === 'as'),
  )
}

/** The functions of a file that make an app or are given one, so not those in a call on an app. */
function functionsIn(code: unknown): readonly Node[] {
  if (Array.isArray(code)) return code.flatMap(functionsIn)
  if (!isNode(code)) return []
  if (isFunction(code)) return [code]
  const isCall = code.type === 'CallExpression' && code.callee.type === 'MemberExpression'
  return isCall ? functionsIn(code.callee) : partsOf(code).flatMap(functionsIn)
}

/** What the guards of a whole file do, read once for each. */
function guardsIn({ path, source }: File, roots: Roots): Guards {
  if (!source) return { checked: new Set(), passed: new Set(), links: [], imports: [], bases: [] }
  const known = GUARDS.get(source)
  if (known) return known
  const { calls, files } = loadedIn(source.program)
  const links = calls.map(({ link }) => link)
  const isPassing = links.some(({ name }) => name === 'as')
  const functions = functionsIn(source.program.body)
  const isInFunction = ({ start, end }: Link) =>
    functions.some((one) => one.start <= start && end <= one.end)
  const imports = importsOf(source)
  const leadingTo = (all: readonly (string | undefined)[]) =>
    all.flatMap((from) => (from === undefined ? [] : (targetOf(from, path, roots) ?? [])))
  const bases = calls.flatMap(({ root }) => (root.type === 'Identifier' ? [root.name] : []))
  const guards = {
    checked: new Set(links.flatMap(checkedBy)),
    passed: new Set(
      links.filter((link) => isPassing || hasScope(link) || isInFunction(link)).flatMap(checkedBy),
    ),
    links,
    imports: leadingTo([...[...imports.values()].map(({ from }) => from), ...files]),
    bases: leadingTo(bases.map((name) => imports.get(name)?.from)),
  }
  GUARDS.set(source, guards)
  return guards
}

/** What the files of the user do, by what an import of one leads to. */
type Everyone = {
  readonly guards: ReadonlyMap<string, Guards>
  readonly reads: ReadonlyMap<string, readonly string[]>
  /** The files that import one, each by its `key`. */
  readonly importers: ReadonlyMap<string, readonly { readonly key: string }[]>
  /** Those whose apps another file goes on with, with all that they are made of. */
  readonly bases: ReadonlySet<string>
}

const EVERYONE = new WeakMap<Project['files'], Everyone>()

function readIn(file: File, { links }: Guards, project: Project) {
  return links.flatMap((link) => readByCall(link, file, project))
}

/** Some files with all that those lead to by one step after the other. */
function closure(keys: Iterable<string>, step: (one: string) => readonly string[]) {
  const all = new Set(keys)
  for (const one of all) for (const other of step(one)) all.add(other)
  return all
}

/** What all files of the user do, worked out once for a run. */
function everyoneIn(project: Project): Everyone {
  const { files } = project
  const known = EVERYONE.get(files)
  if (known) return known
  const all = [...files].map(([key, file]) => ({ key, file, guards: guardsIn(file, project) }))
  const guards = new Map(all.map((one) => [one.key, one.guards]))
  const edges = all.flatMap(({ key, guards: { imports } }) => imports.map((one) => ({ one, key })))
  const everyone = {
    guards,
    reads: new Map(all.map(({ key, file, guards: own }) => [key, readIn(file, own, project)])),
    importers: Map.groupBy(edges, ({ one }) => one),
    bases: closure(
      all.flatMap((one) => one.guards.bases),
      (one) => guards.get(one)?.imports ?? [],
    ),
  }
  EVERYONE.set(files, everyone)
  return everyone
}

/**
 * What the code around the routes of a file does: what the hooks in it and in the other files read,
 * and what the guards check in those that mount it, or whose guards hold for more than the routes
 * behind them.
 */
export function doneAround(self: File, project: Project): Doing {
  const key = moduleOf(self.path)
  const { guards, reads, importers, bases } = everyoneIn(project)
  const holding = closure([key], (one) => (importers.get(one) ?? []).map((other) => other.key))
  const checked = [...guards].flatMap(([one, { checked: all, passed }]) => {
    if (one === key) return []
    return [...holding.has(one) || bases.has(one) ? all : passed]
  })
  // Any guard of the file itself may have the names of its parameters.
  const own = guardsIn(self, project)
  const isNaming = own.checked.has('params') || own.checked.has('*')
  const others = [...reads].filter(([one]) => one !== key).flatMap(([, those]) => those)
  return {
    checked: new Set([...checked, ...(isNaming ? ['params'] : [])]),
    reads: new Set([...readIn(self, own, project), ...others]),
  }
}

/** What the guards around a route in its file and in front of it check of a request. */
export function guardsAt(place: Place, places: readonly Place[]): ReadonlySet<string> {
  const around = new Set(withParents(place))
  const guards = places.filter((one) => {
    const isNear = one.root === place.root && (!one.parent || around.has(one.parent))
    const isInside = around.has(one) || !one.link.args.some(isFunction)
    return isNear && isInside && one.link.start < place.link.start
  })
  return new Set(guards.flatMap(({ link }) => checkedBy(link)))
}
