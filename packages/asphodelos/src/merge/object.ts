import type { ObjectExpression, ObjectPropertyKind } from 'oxc-parser'

import { propertiesOf } from './node.js'
import { blanked, textOf } from './syntax.js'
import type { Edit, Source } from './syntax.js'

/** What becomes of an object: values that are another text, properties that go, and new ones. */
export type Rewriting = {
  readonly values?: ReadonlyMap<ObjectPropertyKind, string>
  readonly gone: ReadonlySet<ObjectPropertyKind>
  readonly added: readonly { readonly name: string; readonly text: string }[]
}

/** A property as it is written, with the comments and the blanks around it. */
type Piece = {
  readonly name: string | undefined
  readonly before: string
  readonly text: string
  /** What is in front of its comma, and on the line behind that. */
  readonly behind: string
  readonly end: string
  readonly hasComment: boolean
}

/** Where a property ends with all that is of it: its comma, and a comment on the line of that. */
function endOf(source: Source, property: ObjectPropertyKind, next: number) {
  const comma = blanked(source, property.end, next).indexOf(',')
  if (comma === -1) {
    const last = source.comments.findLast(({ start, end }) => start >= property.end && end <= next)
    // A comment to the end of the line takes that along.
    const end = last ? Math.min(last.end + 1, next) : property.end
    return { comma: undefined, end }
  }
  const at = property.end + comma + 1
  const [line = '', ...others] = blanked(source, at, next).split('\n')
  const isTrailed = others.length > 0 && line.trim() === ''
  return { comma: at - 1, end: isTrailed ? at + line.length : at }
}

/** The properties of an object as pieces, and what is behind the last of them. */
function piecesOf(source: Source, object: ObjectExpression, { values }: Rewriting) {
  const { code, comments } = source
  const { properties, start, end } = object
  const named = propertiesOf(object)
  const ends = properties.map((property, index) =>
    endOf(source, property, properties[index + 1]?.start ?? end - 1),
  )
  const pieces = properties.map((property, index): Piece => {
    const from = ends[index - 1]?.end ?? start + 1
    const { comma, end: until } = ends[index] ?? { comma: undefined, end: property.end }
    const value = values?.get(property)
    const own = property.type === 'Property' ? property.value : property
    return {
      name: named.find((one) => one.property === property)?.name,
      before: code.slice(from, property.start),
      text:
        value === undefined
          ? textOf(code, property)
          : `${code.slice(property.start, own.start)}${value}${code.slice(own.end, property.end)}`,
      behind: code.slice(property.end, comma ?? until),
      end: comma === undefined ? '' : code.slice(comma + 1, until),
      hasComment: comments.some((one) => one.start >= from && one.end <= until),
    }
  })
  return {
    pieces,
    isClosed: ends.at(-1)?.comma !== undefined,
    tail: code.slice(ends.at(-1)?.end ?? start + 1, end - 1),
  }
}

/** Two texts, on two lines where the first one ends in a comment to the end of its line. */
function joinedTo(text: string, next: string) {
  const isOpen = /\/\/[^\n]*$/u.test(text) && !/^[^\S\n]*\n/u.test(next)
  return `${text}${isOpen ? '\n' : ''}${next}`
}

/**
 * The change that rewrites an object, none where nothing becomes of it. Each new property goes in
 * front of the one that follows it in `order`, the names in the generated object, or else behind the
 * others. Without an `order` it goes in front of all. A comment stays, also that of a property which
 * goes.
 */
export function rewrite(
  source: Source,
  object: ObjectExpression,
  rewriting: Rewriting,
  order: readonly string[] | undefined,
): readonly Edit[] {
  const { values, gone, added } = rewriting
  if ((values?.size ?? 0) + gone.size + added.length === 0) return []
  const { pieces, isClosed, tail } = piecesOf(source, object, rewriting)
  const kept: Piece[] = []
  const left: string[] = []
  for (const [index, piece] of pieces.entries()) {
    const property = object.properties[index]
    if (property && gone.has(property)) {
      if (piece.hasComment) left.push(piece.before, piece.behind, piece.end)
    } else {
      const before = [...left.splice(0), piece.before].reduce(joinedTo, '')
      kept.push({ ...piece, before })
    }
  }
  for (const [index, { name, text }] of added.entries()) {
    const later = order?.slice(order.indexOf(name) + 1)
    const next = later?.find((one) => kept.some((piece) => piece.name === one))
    const last = next === undefined ? kept.length : kept.findIndex((piece) => piece.name === next)
    const piece = { name, before: '', text, behind: '', end: '', hasComment: false }
    kept.splice(later ? last : index, 0, piece)
  }
  const written = kept.flatMap(({ before, text, behind, end }, index) => {
    const isLast = index === kept.length - 1
    return [`${before}${text}${behind}${isLast && !isClosed ? '' : ','}`, end]
  })
  const text = [...written, ...left, tail].reduce(joinedTo, '')
  const isBlank = kept.length === 0 && text.trim() === ''
  return [{ start: object.start, end: object.end, text: isBlank ? '{}' : `{${text}}` }]
}
