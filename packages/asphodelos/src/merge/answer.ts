import path from 'node:path'

import { callsOf } from './app.js'
import { generatedApp, nameOf, wantedOf } from './call.js'
import type { Merge } from './call.js'
import type { Link } from './chain.js'
import { clashingWith, isCatchAll, isPossible, keyOf, plainFor } from './match.js'
import type { Answer, Wanted } from './match.js'
import { segmentsOf } from './path.js'
import { idOf, NOTHING } from './served.js'
import type { Served } from './served.js'
import { parseSource } from './syntax.js'

/** A call as a message names it, with its file where that is another one. */
function textFor({ text, file }: Answer, at: string) {
  return file === at ? text : `${text} of ${path.relative(process.cwd(), file)}`
}

/** What the user's code tells of a call that only the generated file has. */
type Verdict = {
  /** `unsure` where it may be there, would stop the app or may not be wanted. */
  readonly is: 'there' | 'unsure' | 'new'
  /** What answers it, why it is unsure, or what is for any path and so may answer a new one too. */
  readonly text?: string
  readonly answer?: Answer
}

/** What the routes of a file are looked for in: what it mounts itself, and the rest of the app. */
type Around = {
  readonly file: string
  readonly own: Served
  readonly app: Served
  /** What is in front of the paths of the file in the app. */
  readonly fronts: readonly string[]
  readonly isSettled: (one: Answer) => boolean
}

/** What `find` gives for the whole path of a route in the app, one of them where it has several. */
function inApp<T>(route: Wanted, fronts: Around['fronts'], find: (whole: Wanted) => T | undefined) {
  return fronts
    .map((front) => find({ ...route, segments: [segmentsOf(front), route.segments].flat() }))
    .find((one) => one !== undefined)
}

/**
 * A call that has another name for a parameter of a route, in the file itself or in the app. `open` are
 * those of the app whose place cannot be told.
 */
function clashingAround(
  route: Wanted,
  { own, app, fronts, isSettled }: Around,
  open: readonly Answer[] = [],
) {
  return (
    clashingWith(route, own.answers, isSettled) ??
    inApp(route, fronts, (whole) => clashingWith(whole, { ...app.answers, open }, isSettled))
  )
}

/**
 * What is known of a route. In the file itself and in what it mounts a call may be for it wherever
 * that cannot be told. In the rest of the app it has to be for the whole path.
 */
function verdictOf(route: Wanted, around: Around): Verdict {
  const { file, own, app, fronts } = around
  const there =
    plainFor(route, own.answers) ?? inApp(route, fronts, (whole) => plainFor(whole, app.answers))
  if (there) return { is: 'there', text: textFor(there, file), answer: there }
  const possible =
    own.answers.open.find((one) => isPossible(one, route)) ??
    inApp(route, fronts, (whole) =>
      app.answers.open.find(
        (one) => !isCatchAll(one, app.prefix) && isPossible({ ...one, isEnd: false }, whole),
      ),
    )
  if (possible) return { is: 'unsure', text: `${textFor(possible, file)} may answer already` }
  const clashing = clashingAround(route, around)
  if (clashing) {
    return { is: 'unsure', text: `${textFor(clashing, file)} calls a parameter by another name` }
  }
  const [unread] = own.unread
  if (unread !== undefined) {
    return { is: 'unsure', text: `its routes may be in ${unread}, which cannot be read` }
  }
  const open = inApp(route, fronts, (whole) =>
    app.answers.open.find((one) => isCatchAll(one, app.prefix) && isPossible(one, whole)),
  )
  if (open) return { is: 'new', text: textFor(open, file) }
  const [other] = app.unread
  return other === undefined
    ? { is: 'new' }
    : { is: 'new', text: `${other}, which cannot be read,` }
}

/** What is known of a module: whether the app has it, or answers one of its routes itself. */
function verdictOfModule(key: string, merge: Merge): Verdict {
  const { file, app, served, surroundings, isSettled } = merge
  if (served.reached.has(key)) return { is: 'there' }
  const module = generatedApp(parseSource(surroundings.modules.get(key) ?? ''))
  const calls = [...callsOf(module?.app.places ?? [], (name) => name).values()]
  const [unread] = served.unread
  const own = { ...NOTHING, unread: served.unread }
  const around = { file, own, app: served, fronts: [app?.end.front ?? ''], isSettled }
  const verdicts = calls.flatMap(({ link }) => {
    const route = wantedOf(link)
    return route ? [{ link, verdict: verdictOf(route, around) }] : []
  })
  const isThere = verdicts.length > 0 && verdicts.every(({ verdict }) => verdict.is === 'there')
  if (isThere) return { is: 'there' }
  if (surroundings.files.has(key)) {
    const why = 'it was generated before and may be left out on purpose'
    const where = `it may be mounted in ${unread}, which cannot be read`
    return { is: 'unsure', text: unread === undefined ? why : where }
  }
  const taken = verdicts.find(({ verdict }) => verdict.is !== 'new' || verdict.text !== undefined)
  if (!taken) return { is: 'new' }
  const { link, verdict } = taken
  const end = { there: ' answers already', unsure: '', new: ' may answer already' }[verdict.is]
  return { is: 'unsure', text: `${verdict.text}${end}, for ${nameOf(link)}` }
}

/** What is around the routes of the file that is merged. */
function aroundOf({ file, app, served, surroundings, isSettled }: Merge): Around {
  const places = app ? surroundings.app.fronts.get(idOf({ path: file }, app.root)) : undefined
  const known = (places ?? []).filter((front) => front !== undefined)
  const fronts = known.length > 0 ? known : ['']
  return { file, own: served, app: surroundings.app, fronts, isSettled }
}

/** What is known of a call that only the generated file has. */
export function knownOf(key: string, link: Link, merge: Merge): Verdict {
  const route = wantedOf(link)
  return route ? verdictOf(route, aroundOf(merge)) : verdictOfModule(key, merge)
}

/**
 * What keeps a route from having the names that the document has for its parameters: a call that has
 * another one, or that may have the old one, as its path or its method cannot be read.
 */
export function clashingFor(link: Link, merge: Merge) {
  const route = wantedOf(link)
  if (!route) return undefined
  const around = aroundOf(merge)
  const { file, own, app } = around
  const clashing = clashingAround(route, around, app.answers.open)
  if (clashing) return `${textFor(clashing, file)} calls a parameter by another name`
  const unknown = [...own.answers.open, ...app.answers.open].find(
    ({ path: at, method, link: { name } }) =>
      (at === undefined || name === undefined) && (method === undefined || method === route.method),
  )
  const [unread] = [...own.unread, ...app.unread]
  const text = unknown ? textFor(unknown, file) : unread && `${unread}, which cannot be read,`
  return text === undefined ? undefined : `${text} may call a parameter by the old name`
}

/** One of the calls that may be for a route, but for what says nothing of it. */
function possibleFor(route: Wanted, answers: readonly Answer[]) {
  return answers.find((one) => one.path !== undefined && !isCatchAll(one) && isPossible(one, route))
}

/**
 * Where a call stands that the user has, `undefined` where there is none: in the file, or as the name
 * of one that is in another file or mounted in another way.
 */
export function standOf(key: string, link: Link, { file, found, served }: Merge) {
  const place = found.get(key)
  if (place) return place
  const route = wantedOf(link)
  if (!route) return served.reached.has(key) ? nameOf(link) : undefined
  const nearest = plainFor(route, served.answers) ?? possibleFor(route, served.answers.open)
  return nearest && (nearest.place ?? textFor(nearest, file))
}

/** The end of a path that the other methods at it have: of `/items` and `/items/` Elysia answers one. */
export function slashOf(link: Link, { served: { answers } }: Merge) {
  const route = wantedOf(link)
  if (!route) return ''
  const others = answers.open.map((one) => ({ ...one, method: undefined }))
  const nearest = answers.paths.get(keyOf('', route.segments)) ?? possibleFor(route, others)
  const isDeep = nearest?.forms.some(({ segments }) => segments.length > 0)
  return isDeep && nearest?.path?.endsWith('/') ? '/' : ''
}
