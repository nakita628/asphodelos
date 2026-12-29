import type { Argument, Expression, ObjectExpression, ObjectProperty } from 'oxc-parser'

import type { Link } from './chain.js'
import { editProperties } from './models.js'
import { namesIn, propertiesOf, saidBy, stringOf } from './node.js'
import { segmentsOf } from './path.js'
import { importsOf, targetOf } from './scope.js'
import type { Roots } from './scope.js'
import { textOf } from './syntax.js'
import type { Edit, Source } from './syntax.js'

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
  readonly checkOf: (value: Expression) => Check | undefined
}

/** `model` is what an import of the model of the module leads to. */
export function checkedBy(source: Source, file: string, model: string, roots: Roots): Checked {
  const imports = importsOf(source)
  return {
    source,
    checkOf: (value) => {
      const text = stringOf(value)
      if (text !== undefined) return { is: 'component', name: text }
      if (value.type !== 'MemberExpression' || value.computed) {
        const isVoid = textOf(source.code, value) === 't.Void()'
        return isVoid ? { is: 'void', name: '' } : undefined
      }
      const { object, property } = value
      const from = object.type === 'Identifier' ? imports.get(object.name)?.from : undefined
      const isPart = from !== undefined && targetOf(from, file, roots) === model
      return isPart ? { is: 'part', name: textOf(source.code, property) } : undefined
    },
  }
}

/** The parts of the model that a file names. */
export function partsIn({ checkOf }: Checked, links: readonly Link[]): ReadonlySet<string> {
  const names = links.flatMap((link) => {
    const { request, byStatus } = checksIn(writtenIn(link).options)
    return [request, byStatus].flat().flatMap(({ property }) => {
      const check = checkOf(property.value)
      return check?.is === 'part' ? [check.name] : []
    })
  })
  return new Set(names)
}

// The options that check a part of a request, and all that the generator writes, in its order.
const REQUEST = ['params', 'query', 'headers', 'cookie', 'body']
const OPTIONS = [...REQUEST, 'response', 'detail']

type Named = ReturnType<typeof propertiesOf>

/** The checks in the options of a route: those of a request, and in `response` those by status. */
function checksIn(options: Argument | undefined) {
  const own = options?.type === 'ObjectExpression' ? propertiesOf(options) : []
  const response = own.find(({ name }) => name === 'response')?.property
  const answers = response?.value.type === 'ObjectExpression' ? response.value : undefined
  const byStatus: Named = answers ? propertiesOf(answers) : []
  return { request: own.filter(({ name }) => REQUEST.includes(name)), response, answers, byStatus }
}

function hasSpread({ properties }: ObjectExpression) {
  return properties.some(({ type }) => type === 'SpreadElement')
}

/** What an earlier run may have written and the document has no more. */
export type Stale = {
  /** The parts of the model that are there now. */
  readonly parts: ReadonlySet<string>
  /** The components that are gone. */
  readonly components: ReadonlySet<string>
}

/** How the checks of the user are to change for those of the document. */
type Difference = {
  /** Those that are another one now, with what is written for them. */
  readonly other: readonly { readonly from: Expression; readonly to: Expression }[]
  readonly gone: readonly ObjectProperty[]
  readonly added: Named
}

/**
 * How the checks that are there differ from those of the document. One that the user wrote stays: any
 * that the generator does not write, and a part of the model that is of another route. `isGone` tells
 * of one that the document has none for whether it goes.
 */
function differing(
  [own, written]: readonly [Named, Named],
  [mine, theirs]: readonly [Checked, Checked],
  isGone: (check: Check) => boolean,
  { parts }: Stale,
): Difference {
  const ours = new Map(own.map(({ name, property }) => [name, property]))
  const names = new Set(written.map(({ name }) => name))
  const other = written.flatMap(({ name, property }) => {
    const from = ours.get(name)?.value
    const check = from && mine.checkOf(from)
    if (!check || (check.is === 'part' && parts.has(check.name))) return []
    const isSame = saidBy(check) === saidBy(theirs.checkOf(property.value))
    return isSame ? [] : [{ from, to: property.value }]
  })
  const gone = own.flatMap(({ name, property }) => {
    const check = names.has(name) ? undefined : mine.checkOf(property.value)
    return check && isGone(check) ? [property] : []
  })
  const added = written.filter(({ name }) => !ours.has(name))
  return { other, gone, added }
}

/** Changes of a file, and the names that their text reads. */
type Change = { readonly edits: readonly Edit[]; readonly names: readonly string[] }

/** The changes that write the checks of the document into the options of a route. */
function editChecks(
  options: ObjectExpression,
  document: Argument | undefined,
  [mine, theirs]: readonly [Checked, Checked],
  stale: Stale,
): Change | undefined {
  const [own, all] = [checksIn(options), checksIn(document)]
  const isGonePart = ({ is, name }: Check) => is === 'part' && !stale.parts.has(name)
  const request = differing(
    [own.request, all.request],
    [mine, theirs],
    (check) => check.is === 'component' || isGonePart(check),
    stale,
  )
  const answers = own.answers
    ? differing(
        [own.byStatus, all.byStatus],
        [mine, theirs],
        (check) =>
          (check.is === 'component' && stale.components.has(check.name)) || isGonePart(check),
        stale,
      )
    : undefined
  const response = own.response ? undefined : all.response
  const added = [request.added, response ? [{ name: 'response', property: response }] : []].flat()
  // What a spread has cannot be told, so one that is missing may be there.
  const isHidden = own.answers && hasSpread(own.answers) && (answers?.added.length ?? 0) > 0
  if (isHidden || (hasSpread(options) && added.length > 0)) return undefined
  const other = [request.other, answers?.other ?? []].flat()
  const written = (list: Named) =>
    list.map(({ name, property }) => ({ name, text: textOf(theirs.source.code, property) }))
  const statuses = all.byStatus.map(({ name }) => name)
  return {
    edits: [
      other.map(({ from: { start, end }, to }) => ({
        start,
        end,
        text: textOf(theirs.source.code, to),
      })),
      editProperties(options, new Set(request.gone), written(added), OPTIONS),
      own.answers && answers
        ? editProperties(own.answers, new Set(answers.gone), written(answers.added), statuses)
        : [],
    ].flat(),
    names: namesIn([
      other.map(({ to }) => to),
      [...added, ...(answers?.added ?? [])].map(({ property }) => property),
    ]),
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
  /** Whether its handler is empty, so that it reads none of them. */
  readonly isStub: boolean
  /** Why it is not as the document has it then. */
  readonly why?: string
}

/** A route as it is, for a reason. */
export function kept({ naming, isStub }: Updated, why: string): Updated {
  return { edits: [], names: [], naming: naming === 'same' ? naming : 'other', isStub, why }
}

/**
 * A route that is there with what the document says of it: its checks, the names of the parameters in
 * its path, and what an empty stub is given. `segments` are those of its path in the document, without
 * what is in front of it here.
 *
 * One without options gets no checks. Elysia lets a hook that is behind such a route hold for it, so
 * with options it may be open where the user has a guard.
 */
export function updateRoute(
  [own, written]: readonly [Link, Link],
  segments: readonly string[],
  checked: readonly [Checked, Checked],
  stale: Stale,
): Updated {
  const [mine, theirs] = checked
  const [{ path, handler, options }, other] = [writtenIn(own), writtenIn(written)]
  const stub = handler && isEmpty(mine.source, handler) ? handler : undefined
  const text = stringOf(path) ?? ''
  const called = renamed(text, segments)
  const updated: Updated = {
    naming: called === text ? 'same' : 'new',
    isStub: stub !== undefined,
    names: [],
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
  const { request, response } = checksIn(other.options)
  const isUnchecked = request.length === 0 && response === undefined
  if (!options || (options.type === 'ObjectExpression' && options.properties.length === 0)) {
    return isUnchecked ? updated : { ...updated, why: 'it has no options' }
  }
  const isNamed = called === text
  const isObject = options.type === 'ObjectExpression'
  if (!isObject && isUnchecked && isNamed) return updated
  const change = isObject ? editChecks(options, other.options, checked, stale) : undefined
  // A spread may have a check for the parameters, which has their names.
  if (!change || (isObject && hasSpread(options) && !isNamed)) {
    return kept(updated, 'its options are written elsewhere')
  }
  const params = checksIn(options).request.find(({ name }) => name === 'params')?.property.value
  if (params && !isNamed && !mine.checkOf(params)) {
    return kept(updated, 'a check of yours has the old name of a parameter')
  }
  const given = stub && saidBy(stub) !== saidBy(other.handler) ? other.handler : undefined
  return {
    ...updated,
    names: change.names,
    edits: [
      updated.edits,
      stub && given
        ? [{ start: stub.start, end: stub.end, text: textOf(theirs.source.code, given) }]
        : [],
      change.edits,
    ].flat(),
  }
}
