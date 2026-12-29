import type { Argument } from 'oxc-parser'

import { mountedBy, withParents } from './app.js'
import type { Place } from './app.js'
import { loadedIn } from './chain.js'
import type { Link } from './chain.js'
import { isFunction, propertiesOf, stringOf } from './node.js'
import { hasSpread, REQUEST } from './route.js'
import type { Doing } from './route.js'
import { importsOf, moduleOf, targetOf } from './scope.js'
import type { File, Roots } from './scope.js'
import type { Source } from './syntax.js'

/** What a `.guard({…})` or a `.group('/items', {…}, …)` checks of a request. */
function checkedBy({ name, args }: Link): readonly string[] {
  if (name !== 'guard' && name !== 'group') return []
  return args.flatMap((arg) => {
    if (isFunction(arg) || stringOf(arg) !== undefined) return []
    if (arg.type !== 'ObjectExpression' || hasSpread(arg)) return ['*']
    return propertiesOf(arg).flatMap((one) => (REQUEST.includes(one.name) ? [one.name] : []))
  })
}

/** Whether what a `.use(…)` is given is code that is read by itself: a name, or a function there. */
function isReadable(arg: Argument) {
  const all = arg.type === 'ArrayExpression' ? arg.elements : [arg]
  return all.every((one) => one?.type === 'Identifier' || (one !== null && isFunction(one)))
}

/** Whether a call may hand a request to code of the user or of a package before a route has it. */
function isHook(link: Link, source: Source, file: string, roots: Roots) {
  const { name = '', args } = link
  if (name === 'group') return args.some((arg) => !isFunction(arg) && stringOf(arg) === undefined)
  if (name !== 'use') {
    return /^(?:on(?:[A-Z]\w*)?|map[A-Z]\w*|derive|resolve|guard|macro|trace|as|wrap|parser)$/u.test(
      name,
    )
  }
  const isPackage = (one: string) => {
    const from = importsOf(source).get(one)?.from
    return from !== undefined && targetOf(from, file, roots) === undefined
  }
  return !args.every(isReadable) || mountedBy(link).some(isPackage)
}

/** What a file does, with what its guards check for others too, as they say by an `as`. */
type Done = Doing & { readonly passed: ReadonlySet<string>; readonly imports: readonly string[] }

const DONE = new WeakMap<Source, Done>()

function hasScope({ args }: Link) {
  return args.some(
    (arg) => arg.type === 'ObjectExpression' && propertiesOf(arg).some(({ name }) => name === 'as'),
  )
}

/** What a whole file does, read once for each. */
function doneIn({ path, source }: File, roots: Roots): Done {
  if (!source) return { checked: new Set(), passed: new Set(), isPlain: false, imports: [] }
  const known = DONE.get(source)
  if (known) return known
  const links = loadedIn(source.program).calls.map(({ link }) => link)
  const isPassing = links.some(({ name }) => name === 'as')
  const done = {
    checked: new Set(links.flatMap(checkedBy)),
    passed: new Set(links.filter((link) => isPassing || hasScope(link)).flatMap(checkedBy)),
    isPlain: !links.some((link) => isHook(link, source, path, roots)),
    imports: [...importsOf(source).values()].flatMap(
      ({ from }) => targetOf(from, path, roots) ?? [],
    ),
  }
  DONE.set(source, done)
  return done
}

/** The files that import one, or a file that does. */
function importersOf(key: string, files: ReadonlyMap<string, File>, roots: Roots) {
  const importers = new Set([key])
  for (const one of importers) {
    for (const [other, file] of files) {
      if (doneIn(file, roots).imports.includes(one)) importers.add(other)
    }
  }
  return importers
}

/**
 * What the code around the routes of a file does: the hooks in it and in the other `files`, and the
 * guards in those that mount it, or whose guards hold for more than their own routes.
 */
export function doneAround(self: File, files: ReadonlyMap<string, File>, roots: Roots): Doing {
  const key = moduleOf(self.path)
  const others = [...files].filter(([one]) => one !== key)
  const importers = importersOf(key, files, roots)
  const checked = others.flatMap(([one, file]) => {
    const { checked: all, passed } = doneIn(file, roots)
    return [...(importers.has(one) ? all : passed)]
  })
  const everyone = [self, ...others.map(([, file]) => file)]
  return {
    checked: new Set(checked),
    isPlain: everyone.every((file) => doneIn(file, roots).isPlain),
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
