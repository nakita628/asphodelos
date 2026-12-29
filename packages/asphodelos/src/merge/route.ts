import type { Argument, Expression, ObjectExpression, ObjectProperty } from 'oxc-parser'

import type { Link } from './chain.js'
import { namesIn, propertiesOf, saidBy, stringOf, textsIn } from './node.js'
import { rewrite } from './object.js'
import type { Rewriting } from './object.js'
import { segmentsOf } from './path.js'
import { importsOf, targetOf } from './scope.js'
import type { Roots } from './scope.js'
import { textOf } from './syntax.js'
import type { Edit, Source } from './syntax.js'

// The options that check a part of a request, and all that the generator writes, in its order.
export const REQUEST = ['params', 'query', 'headers', 'cookie', 'body']
const OPTIONS = [...REQUEST, 'response', 'detail']

// Why a route keeps the names of its parameters that a check of the user has too.
const BOUND = 'a check of yours has the old name of a parameter'

/** What a route is written with: `.get(path, handler, options)`. */
function writtenIn({ name, args }: Link) {
  const [path, handler, options]: readonly (Argument | undefined)[] =
    name === 'route' ? args.slice(1) : args
  return { path, handler, options }
}

/** A check that the generator writes: a part of the model, a component by its name, or no content. */
type Check = { readonly is: 'part' | 'component' | 'void'; readonly name: string }

/** A file with what tells the checks in it that the generator writes from those of the user. */
export type Checked = {
  readonly source: Source
  /** `name` is the option that the value is of, or the status of an answer. */
  readonly checkOf: (name: string, value: Expression) => Check | undefined
}

/**
 * `model` is what an import of the model of the module leads to, and `isComponent` tells of a text
 * whether it names a component, as the user may have registered others.
 */
export function checkedBy(
  source: Source,
  {
    file,
    model,
    isComponent,
  }: { file: string; model: string; isComponent: (name: string) => boolean },
  roots: Roots,
): Checked {
  const imports = importsOf(source)
  return {
    source,
    checkOf: (name, value) => {
      const isAnswer = !REQUEST.includes(name)
      const text = stringOf(value)
      if (text !== undefined) {
        const isOwn = (isAnswer || name === 'body') && isComponent(text)
        return isOwn ? { is: 'component', name: text } : undefined
      }
      if (value.type !== 'MemberExpression' || value.computed) {
        const isVoid = isAnswer && textOf(source.code, value) === 't.Void()'
        return isVoid ? { is: 'void', name: '' } : undefined
      }
      const { object, property } = value
      const from = object.type === 'Identifier' ? imports.get(object.name)?.from : undefined
      const isPart = from !== undefined && targetOf(from, file, roots) === model
      return isPart ? { is: 'part', name: textOf(source.code, property) } : undefined
    },
  }
}

type Named = ReturnType<typeof propertiesOf>

/** The checks in the options of a route: those of a request, and in `response` those by status. */
function checksIn(options: Argument | undefined) {
  const own = options?.type === 'ObjectExpression' ? propertiesOf(options) : []
  const response = own.find(({ name }) => name === 'response')?.property
  const answers = response?.value.type === 'ObjectExpression' ? response.value : undefined
  const byStatus: Named = answers ? propertiesOf(answers) : []
  return { request: own.filter(({ name }) => REQUEST.includes(name)), response, answers, byStatus }
}

/** The texts that a route has for its body and its answers, which name what an app registers. */
export function textsOf(link: Link) {
  const { request, response } = checksIn(writtenIn(link).options)
  const body = request.find(({ name }) => name === 'body')?.property
  return textsIn([body?.value, response?.value])
}

export function hasSpread({ properties }: ObjectExpression) {
  return properties.some(({ type }) => type === 'SpreadElement')
}

/** Changes of a file, with the names that their text reads and the components that it names. */
type Change = {
  readonly edits: readonly Edit[]
  readonly names: readonly string[]
  readonly texts: readonly string[]
}

/** What an object of checks becomes, and the values of the generated one that this takes. */
type Difference = { readonly rewriting: Rewriting; readonly taken: readonly ObjectProperty[] }

/**
 * How the checks that are there differ from those of the document. One that the generator does not
 * write is of the user and stays. Of those that the document has none for, `isGone` tells which go.
 */
function differing(
  [own, written]: readonly [Named, Named],
  [mine, theirs]: readonly [Checked, Checked],
  isGone: (check: Check) => boolean,
): Difference {
  const ours = new Map(own.map(({ name, property }) => [name, property]))
  const names = new Set(written.map(({ name }) => name))
  const other = written.flatMap(({ name, property }) => {
    const from = ours.get(name)
    const check = from && mine.checkOf(name, from.value)
    const isSame = saidBy(check) === saidBy(theirs.checkOf(name, property.value))
    return check && !isSame ? [{ from, to: property }] : []
  })
  const gone = own.flatMap(({ name, property }) => {
    const check = names.has(name) ? undefined : mine.checkOf(name, property.value)
    return check && isGone(check) ? [property] : []
  })
  const added = written.filter(({ name }) => !ours.has(name))
  const { code } = theirs.source
  return {
    rewriting: {
      values: new Map(other.map(({ from, to }) => [from, textOf(code, to.value)])),
      gone: new Set(gone),
      added: added.map(({ name, property }) => ({ name, text: textOf(code, property) })),
    },
    taken: [...other.map(({ to }) => to), ...added.map(({ property }) => property)],
  }
}

/** What other code does with a request that a check of a route would change for it. */
export type Doing = {
  /** What guards check of a request, `*` where that cannot be read. */
  readonly checked: ReadonlySet<string>
  /** Whether nothing else reads one: no hook, no plugin of a package, no code that cannot be read. */
  readonly isPlain: boolean
}

export const NOTHING_DONE: Doing = { checked: new Set(), isPlain: true }

/**
 * Why a route gets no new check of a part of a request, `undefined` where it does. Elysia takes the
 * check of the route in place of that of a guard, gives hooks only the headers and the cookies that it
 * declares, and has read the body then.
 */
function refusalOf(
  name: string,
  { checked, isPlain }: Doing,
  { isStub, isRaw }: { readonly isStub: boolean; readonly isRaw: boolean },
) {
  if (checked.has(name) || checked.has('*')) return `its own ${name} would replace that of a guard`
  const isHiding = (name === 'headers' || name === 'cookie') && !(isStub && isPlain)
  if (isHiding) return `its own ${name} would hide all others from your code`
  return name === 'body' && isRaw
    ? 'your code reads its request, which a body check does'
    : undefined
}

/**
 * The changes that write the checks of the document into the options of a route. `refusals` say of a
 * part of a request why it gets no new check for that.
 */
function editChecks(
  options: ObjectExpression,
  document: Argument | undefined,
  checked: readonly [Checked, Checked],
  { gone, refusals }: { gone: ReadonlySet<string>; refusals: ReadonlyMap<string, string> },
): (Change & { readonly left: readonly string[]; readonly adds: readonly string[] }) | undefined {
  const [{ source }, theirs] = checked
  const [own, all] = [checksIn(options), checksIn(document)]
  const there = new Set(own.request.map(({ name }) => name))
  const isLeft = ({ name }: Named[number]) => !there.has(name) && refusals.has(name)
  const wanted = all.request.filter((one) => !isLeft(one))
  const request = differing([own.request, wanted], checked, () => true)
  // An answer that the document does not have may be one that the user gives too.
  const answers = differing(
    [own.byStatus, all.byStatus],
    checked,
    (check) => check.is === 'part' || (check.is === 'component' && gone.has(check.name)),
  )
  const response = own.response ? undefined : all.response
  // What a spread has cannot be told, so one that is missing may be there.
  const isHidden = own.answers && hasSpread(own.answers) && answers.rewriting.added.length > 0
  const added = [
    request.rewriting.added,
    response ? [{ name: 'response', text: textOf(theirs.source.code, response) }] : [],
  ].flat()
  const left = all.request.filter(isLeft).flatMap(({ name }) => refusals.get(name) ?? [])
  if (isHidden || (hasSpread(options) && added.length + left.length > 0)) return undefined

  const statuses = all.byStatus.map(({ name }) => name)
  const [inner] = own.answers ? rewrite(source, own.answers, answers.rewriting, statuses) : []
  const values = new Map(request.rewriting.values)
  if (own.response && inner) values.set(own.response, inner.text)
  const taken = [request.taken, inner ? answers.taken : [], response ? [response] : []].flat()
  return {
    edits: rewrite(source, options, { ...request.rewriting, values, added }, OPTIONS),
    names: namesIn(taken),
    texts: textsIn(taken.map(({ value }) => value)),
    adds: request.rewriting.added.map(({ name }) => name),
    left,
  }
}

/** Whether a handler is as the generator wrote it, empty. */
function isEmpty({ comments }: Source, handler: Argument) {
  return (
    handler.type === 'ArrowFunctionExpression' &&
    handler.body.type === 'BlockStatement' &&
    handler.body.body.length === 0 &&
    !comments.some(({ start, end }) => start >= handler.start && end <= handler.end)
  )
}

/** The name of a segment that is a parameter, without what makes it optional. */
function parameterIn(segment: string | undefined) {
  return /^:[^?]+/u.exec(segment ?? '')?.[0]
}

/** A path with its parameters called as in `segments`, those of the document at the same places. */
function renamed(path: string, segments: readonly string[]) {
  const names = path.split('/').map((segment, at, all) => {
    const own = parameterIn(segment)
    const name = own && parameterIn(segments[all.slice(0, at).filter(Boolean).length])
    return own && name ? `${name}${segment.slice(own.length)}` : segment
  })
  return names.join('/')
}

/** What becomes of a route that is there for the document. */
export type Updated = Change & {
  /** Whether the parameters in its path have the names of the document: already, now or not. */
  readonly naming: 'same' | 'new' | 'other'
  /** Whether it is as the generator writes one, so that no code of the user reads them there. */
  readonly isStub: boolean
  /** The parts of a request that it gets a new check for. */
  readonly adds: readonly string[]
  /** Why it is not as the document has it then. */
  readonly why?: string
}

/** A route as it is, for a reason. */
export function kept({ naming, isStub }: Updated, why: string): Updated {
  const names = naming === 'same' ? naming : 'other'
  return { edits: [], names: [], texts: [], adds: [], naming: names, isStub, why }
}

/**
 * A route that is there with what the document says of it: its checks, the names of the parameters in
 * its path, and what an empty stub is given. `segments` are those of its path in the document, without
 * what is in front of it here, `gone` the components that the document has no more, and `doing` what
 * the code around it does with a request.
 *
 * One without options gets no checks. Elysia lets a hook that is behind such a route hold for it, so
 * with options it may be open where the user has a guard.
 */
export function updateRoute(
  [own, written]: readonly [Link, Link],
  segments: readonly string[],
  checked: readonly [Checked, Checked],
  gone: ReadonlySet<string>,
  doing: Doing,
): Updated {
  const [mine, theirs] = checked
  const [{ path, handler, options }, other] = [writtenIn(own), writtenIn(written)]
  const stub = handler && isEmpty(mine.source, handler) ? handler : undefined
  const text = stringOf(path) ?? ''
  const called = renamed(text, segments)
  const isObject = options?.type === 'ObjectExpression'
  const isPlain = isObject && propertiesOf(options).every(({ name }) => OPTIONS.includes(name))
  const updated: Updated = {
    naming: called === text ? 'same' : 'new',
    isStub: stub !== undefined && isPlain && !hasSpread(options) && doing.isPlain,
    names: [],
    texts: [],
    adds: [],
    edits:
      called === text || !path
        ? []
        : [{ start: path.start, end: path.end, text: JSON.stringify(called) }],
  }

  // `documents:search` is a text of the document or `documents` with a parameter behind it.
  const isOther = segmentsOf(called).some(
    (segment, at) => segment.replace(/\?$/u, '') !== segments[at]?.replace(/\?$/u, ''),
  )
  if (isOther) return kept({ ...updated, naming: 'other' }, 'its path is written in another way')
  const isGuarded = doing.checked.has('params') || doing.checked.has('*')
  if (updated.naming === 'new' && isGuarded) return kept(updated, BOUND)
  const { request, response } = checksIn(other.options)
  const isUnchecked = request.length === 0 && response === undefined
  if (!options || (isObject && options.properties.length === 0)) {
    return isUnchecked ? updated : { ...updated, why: 'it has no options' }
  }
  const isNamed = called === text
  if (!isObject && isUnchecked && isNamed) return updated
  // What the generator writes, such as a description, is no code of the user.
  const hooks = isObject ? propertiesOf(options).filter(({ name }) => !OPTIONS.includes(name)) : []
  const code = [handler, ...hooks.map(({ property }) => property)]
    .map((one) => (one ? textOf(mine.source.code, one) : ''))
    .join(' ')
  const at = { isStub: updated.isStub, isRaw: /\brequest\b|\bparse\s*:/u.test(code) }
  const refusals = new Map(
    REQUEST.flatMap((name) => {
      const why = refusalOf(name, doing, at)
      return why === undefined ? [] : [[name, why] as const]
    }),
  )
  const change = isObject
    ? editChecks(options, other.options, checked, { gone, refusals })
    : undefined
  // A spread may have a check for the parameters, which has their names.
  if (!change || (isObject && hasSpread(options) && !isNamed)) {
    return kept(updated, 'its options are written elsewhere')
  }
  const params = checksIn(options).request.find(({ name }) => name === 'params')?.property.value
  if (params && !isNamed && !mine.checkOf('params', params)) return kept(updated, BOUND)
  const given = stub && saidBy(stub) !== saidBy(other.handler) ? other.handler : undefined
  const { left, ...changed } = change
  return {
    ...updated,
    ...changed,
    ...(left.length > 0 ? { why: left.join(', and ') } : {}),
    edits: [
      updated.edits,
      stub && given
        ? [{ start: stub.start, end: stub.end, text: textOf(theirs.source.code, given) }]
        : [],
      change.edits,
    ].flat(),
  }
}
