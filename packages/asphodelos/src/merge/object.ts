import type { ObjectExpression, Span } from 'oxc-parser'

import { propertiesOf } from './node.js'
import { blanked } from './syntax.js'
import type { Edit, Source } from './syntax.js'

/** One of the things in braces: a property of an object, a name of an import. */
type Item = Pick<Span, 'start' | 'end'>

/** What stands in braces with commas in between, from the opening one to behind the closing one. */
type Braced = Item & {
  readonly items: readonly Item[]
  readonly nameOf: (item: Item) => string | undefined
}

/** What becomes of an object: values that are another text, properties that go, and new ones. */
export type Rewriting = {
  readonly values?: ReadonlyMap<Item, string>
  readonly gone: ReadonlySet<Item>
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
function endOf(source: Source, property: Item, next: number) {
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

/** What stands in braces as pieces, and what is behind the last of them. */
function piecesOf(source: Source, { items, nameOf, start, end }: Braced, { values }: Rewriting) {
  const { code, comments } = source
  const ends = items.map((item, index) => endOf(source, item, items[index + 1]?.start ?? end - 1))
  const pieces = items.map((item, index): Piece => {
    const from = ends[index - 1]?.end ?? start + 1
    const { comma, end: until } = ends[index] ?? { comma: undefined, end: item.end }
    return {
      name: nameOf(item),
      before: code.slice(from, item.start),
      text: values?.get(item) ?? code.slice(item.start, item.end),
      behind: code.slice(item.end, comma ?? until),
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
 * The change that rewrites what stands in braces, none where nothing becomes of it. Each new item goes
 * in front of the one that follows it in `order`, the names in the generated code, or else behind the
 * others. Without an `order` it goes in front of all. A comment stays, also that of an item which goes.
 */
export function rewriteBraces(
  source: Source,
  braced: Braced,
  rewriting: Rewriting,
  order: readonly string[] | undefined,
): readonly Edit[] {
  const { values, gone, added } = rewriting
  if ((values?.size ?? 0) + gone.size + added.length === 0) return []
  const { pieces, isClosed, tail } = piecesOf(source, braced, rewriting)
  const kept: Piece[] = []
  const left: string[] = []
  for (const [index, piece] of pieces.entries()) {
    const item = braced.items[index]
    if (item && gone.has(item)) {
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
  return [{ start: braced.start, end: braced.end, text: isBlank ? '{}' : `{${text}}` }]
}

/** The change that rewrites an object. Its new `values` are those of properties. */
export function rewrite(
  source: Source,
  object: ObjectExpression,
  { values, ...rewriting }: Rewriting,
  order: readonly string[] | undefined,
): readonly Edit[] {
  const { code } = source
  const { properties, start, end } = object
  const names = new Map<Item, string>(propertiesOf(object).map((one) => [one.property, one.name]))
  const texts = properties.flatMap((property) => {
    const value = values?.get(property)
    const own = property.type === 'Property' ? property.value : property
    const [front, behind] = [
      code.slice(property.start, own.start),
      code.slice(own.end, property.end),
    ]
    return value === undefined ? [] : [[property, `${front}${value}${behind}`] as const]
  })
  const braced = { items: properties, nameOf: (item: Item) => names.get(item), start, end }
  return rewriteBraces(source, braced, { ...rewriting, values: new Map(texts) }, order)
}
