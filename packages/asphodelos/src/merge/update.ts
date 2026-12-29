import path from 'node:path'

import type { NewExpression, ObjectExpression } from 'oxc-parser'

import { knownOf } from './answer.js'
import { appOf, callsOf, mountedBy } from './app.js'
import type { App, Place } from './app.js'
import { generatedApp, nameOf } from './call.js'
import type { Merge, Surroundings } from './call.js'
import type { Link } from './chain.js'
import { namesIn, propertiesOf, textsIn } from './node.js'
import { placeCall } from './place.js'
import type { Addition } from './place.js'
import { importsOf, lookUp, moduleOf, namesOf, targetOf } from './scope.js'
import type { Roots } from './scope.js'
import { NOTHING, servedBy } from './served.js'
import { behind, textOf } from './syntax.js'
import type { Edit, Source } from './syntax.js'

/** The objects of the `.model({…})` on an app, which register components by their names. */
function modelsOf(places: readonly Place[], root: NewExpression): readonly ObjectExpression[] {
  return places.flatMap((place) => {
    const { name, args } = place.link
    const [models] = args
    const isOwn = name === 'model' && place.root === root
    return isOwn && models?.type === 'ObjectExpression' ? [models] : []
  })
}

/** The components that calls on an app name and it does not register, for its `.model({…})`. */
function placeModels(
  { existing, generated, other, served }: Merge,
  root: NewExpression,
  links: readonly Link[],
): readonly Addition[] {
  const texts = new Set(links.flatMap(({ args }) => textsIn(args)))
  const own = modelsOf(served.places, root)
  const known = new Set(own.flatMap(propertiesOf).map(({ name }) => name))
  const missing = modelsOf(other.places, other.root)
    .flatMap(propertiesOf)
    .filter(({ name }) => texts.has(name) && !known.has(name))
  if (missing.length === 0) return []
  const text = missing.map(({ property }) => textOf(generated.code, property)).join(',')
  const names = missing.flatMap(({ property }) => namesIn(property.value))
  // In front of what the user registers by a spread or further on, as the last one of a name counts.
  const [models] = own
  if (!models) return [{ at: root.end, text: `.model({${text}})`, names, root }]
  const last = models.properties.at(-1)
  if (!last) return [{ at: models.start + 1, text, names, root }]
  if (models.properties.some(({ type }) => type === 'SpreadElement')) {
    return [{ at: models.start + 1, text: `${text},`, names, root }]
  }
  const comma = /^\s*,/u.exec(existing.code.slice(last.end))?.[0]
  const at = last.end + (comma?.length ?? 0)
  return [{ at, text: comma ? text : `,${text}`, names, root }]
}

/** What becomes of a call that only the generated file has. */
type Outcome =
  | { readonly is: 'there' }
  | { readonly is: 'left'; readonly text: string }
  /** `text` says what the user is to know of it. */
  | { readonly is: 'added'; readonly addition: Addition; readonly text?: string }

type Named = { readonly link: Link; readonly outcome: Outcome }

/** Says of the calls what is left out and why, and what is to be known of those that are added. */
function warnOf(file: string, all: readonly Named[]) {
  const texts = all.flatMap(({ link, outcome }) => {
    if (outcome.is === 'there' || outcome.text === undefined) return []
    return [{ link, is: outcome.is, text: outcome.text }]
  })
  for (const those of Map.groupBy(texts, ({ is, text }) => `${is} ${text}`).values()) {
    const list = those.map(({ link }) => nameOf(link)).join(', ')
    const [first] = those
    const front = first?.is === 'left' ? 'left out of' : 'added to'
    if (first) console.warn(`[asphodelos] ${front} ${file}: ${list}, ${first.text}`)
  }
}

/** Text at the places it is for. `new Elysia` that is written without `()` takes them first. */
function editsFor({ code }: Source, { root }: App, additions: readonly Addition[]) {
  const isBare = code[root.end - 1] !== ')' && additions.some(({ at }) => at === root.end)
  return [...(isBare ? [{ at: root.end, text: '()' }] : []), ...additions]
}

/** How the two files of a merge compare, `undefined` where they have no app in common. */
function compare(existing: Source, generated: Source, file: string, project: Roots) {
  const main = generatedApp(generated)
  if (!main) return undefined
  const { name, app: other } = main
  const at = path.resolve(file)
  const app = appOf(existing, name)
  const [own, imported, declared] = [importsOf(existing), importsOf(generated), namesOf(existing)]
  const leadsTo = (from: string | undefined) =>
    from === undefined ? undefined : (targetOf(from, at, project) ?? from)

  // The names that the file has for something else: one that it declares itself, or that it imports
  // from another module, but for a component that it registers, as those may have moved.
  const values = app ? modelsOf(app.places, app.root).flatMap(propertiesOf) : []
  const registered = new Set(values.flatMap(({ property }) => namesIn(property.value)))
  const isOther = (one: string) => {
    const from = own.get(one)?.from
    return from !== undefined && leadsTo(from) !== leadsTo(imported.get(one)?.from)
  }
  const taken = new Set(
    [...imported.keys()].filter(
      (one) => declared.has(one) || (isOther(one) && !registered.has(one)),
    ),
  )

  // What the file mounts without an import has lost that.
  const mounted = (app?.places ?? []).flatMap(({ link }) => mountedBy(link))
  const lost = new Set(mounted.filter((one) => !own.has(one) && !declared.has(one)))
  const calls = callsOf(other.places, (one) => leadsTo(imported.get(one)?.from) ?? one)
  /** The calls at `places`. `fileOf` finds a module that another file passes on. */
  const foundIn = (places: readonly Place[], fileOf: (one: string) => string | undefined) =>
    callsOf(places, (one) => {
      const key = leadsTo((lost.has(one) ? imported : own).get(one)?.from)
      return key !== undefined && calls.has(key) ? key : (fileOf(one) ?? key ?? one)
    })
  const found = foundIn(app?.places ?? [], () => undefined)
  // Where the file has no app by the name it gets that of the generated file as a whole.
  const isNew = !declared.has(name) && !own.has(name)
  const lacking = isNew ? [] : [...calls].filter(([key]) => !found.has(key))
  return { file: at, name, app, other, foundIn, calls, lacking, taken, lost, isNew }
}

/** Whether the generated file has a route or a module that the app of the existing one does not. */
export function isLacking(existing: Source, generated: Source, file: string, project: Roots) {
  return (compare(existing, generated, file, project)?.lacking.length ?? 0) > 0
}

/**
 * The calls that only the generated file has, as changes of the existing one: a new route, a new
 * module, and the components they name. `read` are the names that these calls read, and `unwanted`
 * those that are not to be imported, as the file has them for something else or has no use for them.
 *
 * Elysia answers with the last registration of a route, so a stub would take the place of a handler
 * that is there, and a module that is mounted once more is open where the user has it behind a guard.
 * What may be there is left out, and a warning says so.
 */
export function editChains(
  existing: Source,
  generated: Source,
  file: string,
  surroundings: Surroundings,
): {
  readonly edits: readonly Edit[]
  readonly read: ReadonlySet<string>
  readonly unwanted: ReadonlySet<string>
} {
  const both = compare(existing, generated, file, surroundings)
  if (!both) return { edits: [], read: new Set(), unwanted: new Set() }
  if (both.isNew) return { edits: [], read: new Set(), unwanted: both.taken }
  const { name, app, calls, lacking, taken, lost } = both
  const self = { path: both.file, source: existing }
  const files = new Map(surroundings.files).set(moduleOf(both.file), self)
  const project = { ...surroundings, files }
  const served = lacking.length > 0 ? servedBy(project, self, name) : NOTHING
  const look = { ...project, reached: new Set<string>() }
  const found = both.foundIn(served.places, (one) => {
    const code = lookUp(look, self, one)
    return code && 'file' in code && code.file !== self ? moduleOf(code.file.path) : undefined
  })
  const merge = { ...both, existing, generated, found, served, surroundings }

  const outcomeOf = (key: string, link: Link): Outcome => {
    const known = knownOf(key, link, merge)
    if (known.is === 'there') return { is: 'there' }
    if (known.is === 'unsure') return { is: 'left', text: `as ${known.text}` }
    const addition = placeCall(key, link, merge)
    if (typeof addition === 'string') return { is: 'left', text: `as ${addition}` }
    const models = placeModels(merge, addition.root, [link])
    const names = [addition, ...models].flatMap((one) => one.names)
    const others = [...new Set(names)].filter((one) => taken.has(one))
    if (others.length > 0) {
      return { is: 'left', text: `as it has ${others.join(', ')} for something else` }
    }
    const texts = [
      known.text ? `which ${known.text} may have answered so far` : [],
      addition.beside ? `for which a guard of ${addition.beside} does not hold` : [],
    ].flat()
    return { is: 'added', addition, ...(texts.length > 0 ? { text: texts.join(', and ') } : {}) }
  }
  const outcomes = lacking.map(([key, { link }]): Named => ({
    link,
    outcome: outcomeOf(key, link),
  }))
  warnOf(file, outcomes)

  const added = outcomes.flatMap(({ link, outcome }) =>
    outcome.is === 'added' ? [{ link, addition: outcome.addition }] : [],
  )
  const apps = Map.groupBy(added, ({ addition }) => addition.root)
  const additions = [
    [...apps].flatMap(([root, those]) =>
      placeModels(
        merge,
        root,
        those.map(({ link }) => link),
      ),
    ),
    added.map(({ addition }) => addition),
  ].flat()
  const read = new Set(additions.flatMap(({ names }) => names))
  const mounts = [...calls.values()].flatMap(({ link }) =>
    link.name === 'use' ? namesIn(link.args) : [],
  )
  const texts = app ? editsFor(existing, app, additions) : []
  return {
    edits: texts.map(({ at, text }) => behind(existing, at, text)),
    read,
    unwanted: new Set([...taken, ...mounts.filter((one) => !read.has(one) && !lost.has(one))]),
  }
}
