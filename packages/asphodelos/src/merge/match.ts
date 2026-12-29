import type { Place } from './app.js'
import type { Link, Route } from './chain.js'
import { segmentsOf, unnamed } from './path.js'
import type { Form } from './path.js'

/** A call that answers requests. */
export type Answer = Route & {
  /** The paths that it is for, all below the place of the app where its own cannot be read. */
  readonly forms: readonly Form[]
  /** Whether those are only the end of the whole ones, as the place of its app cannot be told. */
  readonly isEnd: boolean
  readonly link: Link
  /** The call as it is written, and where it stands if that is known and in the file itself. */
  readonly text: string
  readonly file: string
  readonly place?: Place | undefined
}

/** A route of the document. */
export type Wanted = { readonly method: string; readonly segments: readonly string[] }

/** The calls of an app by what they are looked up by. */
export type Answers = {
  /** Those for one path at a known place, by the method, `undefined` for any, and the path. */
  readonly plain: ReadonlyMap<string, Answer>
  /** One of those for each path. */
  readonly paths: ReadonlyMap<string, Answer>
  /** Those that are for more, or at a place that cannot be told. */
  readonly open: readonly Answer[]
  /** Those that have a parameter, by the method, what is in front of it and its name. */
  readonly named: ReadonlyMap<string, ReadonlyMap<string, readonly Answer[]>>
}

export function keyOf(method: string | undefined, segments: readonly string[]) {
  return `${method} ${segments.map(unnamed).join('/')}`
}

export function answersOf(all: readonly Answer[]): Answers {
  const plain = new Map<string, Answer>()
  const paths = new Map<string, Answer>()
  const named = new Map<string, Map<string, Answer[]>>()
  const open: Answer[] = []
  for (const one of all) {
    const isPlain = !one.isEnd && one.forms.every(({ isOpen }) => !isOpen)
    if (!isPlain) open.push(one)
    for (const { segments } of one.isEnd ? [] : one.forms) {
      const [key, path] = [keyOf(one.method, segments), keyOf('', segments)]
      if (isPlain && !plain.has(key)) plain.set(key, one)
      if (isPlain && !paths.has(path)) paths.set(path, one)
      for (const [at, segment] of segments.entries()) {
        if (!segment.startsWith(':')) continue
        const front = `${one.method} ${segments.slice(0, at).join('/')}`
        const names = named.get(front) ?? new Map<string, Answer[]>()
        const those = names.get(segment) ?? []
        those.push(one)
        named.set(front, names.set(segment, those))
      }
    }
  }
  return { plain, paths, open, named }
}

/** Whether a path is one that a form is for. What a parameter of an open one takes is a text too. */
function isFitting({ segments, isOpen }: Form, route: readonly string[]) {
  const isLong = isOpen ? route.length >= segments.length : route.length === segments.length
  return (
    isLong &&
    segments.every((segment, at) => {
      const isSame = unnamed(segment) === unnamed(route[at])
      return isSame || (isOpen && segment.startsWith(':'))
    })
  )
}

/** Whether a call of the `open` ones may be for a route: its path may be the end of the whole one. */
export function isPossible(
  { method, forms, isEnd }: Pick<Answer, 'method' | 'forms' | 'isEnd'>,
  { method: wanted, segments }: Wanted,
) {
  if (method !== undefined && method !== wanted) return false
  const ends = isEnd ? [segments, ...segments.map((_, at) => segments.slice(at + 1))] : [segments]
  return forms.some((form) => ends.some((end) => isFitting(form, end)))
}

/** Whether a call is for every path below the `prefix` of the app, so that it says nothing of one. */
export function isCatchAll({ forms }: Answer, prefix = '') {
  const { length } = segmentsOf(prefix)
  return forms.some(({ segments, isOpen }) => isOpen && segments.length <= length)
}

/** The call for a route at a known place, for its method or for any. */
export function plainFor({ method, segments }: Wanted, { plain }: Answers) {
  return plain.get(keyOf(method, segments)) ?? plain.get(keyOf(undefined, segments))
}

/** Whether two routes call the parameter at one place by two names, which Elysia throws at. */
function isClashing({ method, forms }: Answer, { method: wanted, segments: route }: Wanted) {
  const isFront = forms.some(({ segments }) => segments.every((one, at) => one === route[at]))
  if (method !== wanted || isFront) return false
  return route.some((_, start) =>
    forms.some(({ segments }) => {
      const at = segments.findIndex((segment, index) => segment !== route[start + index])
      return [segments[at], route[start + at]].every((segment) => segment?.startsWith(':'))
    }),
  )
}

/**
 * A call that has another name for a parameter of a route at one place, which Elysia throws at.
 * `isSettled` tells of one whether this run gives it the names of the document.
 */
export function clashingWith(
  route: Wanted,
  { named, open }: Answers,
  isSettled: (one: Answer) => boolean,
) {
  for (const [at, segment] of route.segments.entries()) {
    if (!segment.startsWith(':')) continue
    const names = named.get(`${route.method} ${route.segments.slice(0, at).join('/')}`) ?? []
    for (const [name, those] of names) {
      const one = name === segment ? undefined : those.find((other) => !isSettled(other))
      if (one) return one
    }
  }
  return open.find((one) => one.isEnd && isClashing(one, route))
}
