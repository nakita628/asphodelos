import type { NewExpression, ObjectExpression, ObjectPropertyKind } from 'oxc-parser'

import type { Place } from './app.js'
import type { Merge } from './call.js'
import type { Link } from './chain.js'
import { namesIn, propertiesOf, textsIn } from './node.js'
import { importsOf, targetOf } from './scope.js'
import { textOf } from './syntax.js'
import type { Edit, Source } from './syntax.js'

/** The objects of the `.model({…})` on an app, which register components by their names. */
export function modelsOf(places: readonly Place[], root: NewExpression) {
  return places.flatMap((place): readonly ObjectExpression[] => {
    const { name, args } = place.link
    const [models] = args
    const isOwn = name === 'model' && place.root === root
    return isOwn && models?.type === 'ObjectExpression' ? [models] : []
  })
}

/** The components that calls of the generated file name and an app does not register. */
export function missingFor(
  { places, other }: Pick<Merge, 'places' | 'other'>,
  root: NewExpression,
  links: readonly Link[],
) {
  const texts = new Set(links.flatMap(({ args }) => textsIn(args)))
  const known = new Set(
    modelsOf(places, root)
      .flatMap(propertiesOf)
      .map(({ name }) => name),
  )
  return modelsOf(other.places, other.root)
    .flatMap(propertiesOf)
    .filter(({ name }) => texts.has(name) && !known.has(name))
}

/** The components that the existing file registers and the document has no more. */
export function goneFrom({
  file,
  places,
  existing,
  surroundings,
}: Pick<Merge, 'file' | 'places' | 'existing' | 'surroundings'>) {
  const { from, names } = surroundings.components
  const imports = importsOf(existing)
  const leadsTo = (one: string) => targetOf(one, file, surroundings) ?? one
  const roots = new Set(places.flatMap(({ root }) => root ?? []))
  return [...roots]
    .flatMap((root) => modelsOf(places, root).flatMap(propertiesOf))
    .flatMap(({ name, property }) => {
      const { value } = property
      const imported = value.type === 'Identifier' ? imports.get(value.name) : undefined
      const isGone =
        imported !== undefined &&
        from !== '' &&
        leadsTo(imported.from) === leadsTo(from) &&
        !names.has(imported.name)
      return isGone ? [{ name, property, constant: namesIn(value) }] : []
    })
}

/** A property as the generated file has it. */
type Added = { readonly name: string; readonly text: string }

/**
 * The changes that take the properties `gone` out of an object and put `added` in: each in front of
 * the one that follows it in `order`, the names of the generated object, or else behind the others.
 */
export function editProperties(
  object: ObjectExpression,
  gone: ReadonlySet<ObjectPropertyKind>,
  added: readonly Added[],
  order: readonly string[],
): readonly Edit[] {
  const { properties, start, end } = object
  const kept = properties.filter((property) => !gone.has(property))
  const last = kept.at(-1)
  if (!last) {
    const text = added.map((one) => one.text).join(',')
    return gone.size + added.length === 0 ? [] : [{ start: start + 1, end: end - 1, text }]
  }
  const named = propertiesOf(object).filter(({ property }) => !gone.has(property))
  const places = added.map(({ name, text }) => {
    const names = order.slice(order.indexOf(name) + 1)
    const next = names.flatMap((one) => named.find((own) => own.name === one) ?? []).at(0)
    // Behind what is in front of that one, so that a comment above it stays there.
    const index = next ? kept.indexOf(next.property) : kept.length
    return { text, before: kept[index - 1], isLast: !next }
  })
  const inserted = places.flatMap(({ text, before, isLast }) => {
    if (isLast) return []
    const at = before?.end ?? start + 1
    return [{ start: at, end: at, text: before ? `,${text}` : `${text},` }]
  })
  const removed = properties.flatMap((property, index) => {
    const next = properties[index + 1]
    const isBetween = next && gone.has(property) && property.start < last.start
    return isBetween ? [{ start: property.start, end: next.start, text: '' }] : []
  })
  const text = places.flatMap((one) => (one.isLast ? [`,${one.text}`] : [])).join('')
  const until = properties.at(-1)?.end ?? last.end
  const isSame = text === '' && until === last.end
  return [inserted, removed, isSame ? [] : [{ start: last.end, end: until, text }]].flat()
}

/**
 * The changes of the `.model({…})` of an app: `missing` goes in and what is `gone` goes out. It goes in
 * front of what the user registers by a spread or further on, as the last one of a name counts.
 */
function editModels(
  objects: readonly ObjectExpression[],
  gone: ReadonlySet<ObjectPropertyKind>,
  missing: readonly Added[],
  order: readonly string[],
): readonly Edit[] {
  return objects.flatMap((object, index) => {
    const added = index === 0 ? missing : []
    const isSpread = object.properties.some(({ type }) => type === 'SpreadElement')
    if (!isSpread || added.length === 0) return editProperties(object, gone, added, order)
    const [at, text] = [object.start + 1, added.map((one) => `${one.text},`).join('')]
    return [{ start: at, end: at, text }, ...editProperties(object, gone, [], order)]
  })
}

/** The texts of properties of the generated file, and the names that they read. */
export function writtenIn({ code }: Source, properties: ReturnType<typeof missingFor>) {
  return {
    added: properties.map(({ name, property }) => ({ name, text: textOf(code, property) })),
    names: properties.flatMap(({ property }) => namesIn(property.value)),
  }
}

/**
 * What the apps of a file register for the generated `calls` that they get, without what is `gone`:
 * in a call of its own where an app has none for components yet. `names` are those that this reads.
 */
export function registering(
  { places, other, generated }: Pick<Merge, 'places' | 'other' | 'generated'>,
  calls: readonly { readonly link: Link; readonly root: NewExpression }[],
  gone: ReturnType<typeof goneFrom>,
) {
  const properties = new Set(gone.map(({ property }) => property))
  const order = modelsOf(other.places, other.root)
    .flatMap(propertiesOf)
    .map(({ name }) => name)
  const roots = [places.flatMap(({ root }) => root ?? []), calls.map(({ root }) => root)].flat()
  const all = [...new Set(roots)].map((root) => {
    const links = calls.filter((one) => one.root === root).map(({ link }) => link)
    const { added, names } = writtenIn(generated, missingFor({ places, other }, root, links))
    const objects = modelsOf(places, root)
    const text = `.model({${added.map((one) => one.text).join(',')}})`
    const isNew = added.length > 0 && objects.length === 0
    return {
      additions: isNew ? [{ at: root.end, text, names, root }] : [],
      edits: editModels(objects, properties, added, order),
      names,
    }
  })
  return {
    additions: all.flatMap((one) => one.additions),
    edits: all.flatMap((one) => one.edits),
    names: all.flatMap((one) => one.names),
  }
}

function countOf(names: readonly string[], name: string) {
  return names.filter((one) => one === name).length
}

/** The names that a file reads below its imports. */
function readIn({ program }: Source) {
  return namesIn(program.body.filter(({ type }) => type !== 'ImportDeclaration'))
}

/** The imports of components that are gone, but for those that the file reads elsewhere too. */
export function droppedFrom(existing: Source, gone: ReturnType<typeof goneFrom>) {
  const names = readIn(existing)
  const constants = gone.flatMap(({ constant }) => constant)
  return new Set(constants.filter((name) => countOf(names, name) === countOf(constants, name)))
}

/** The constants that the generated file registers and the existing one has no use for so far. */
export function unusedIn({ existing, other }: Pick<Merge, 'existing' | 'other'>) {
  const names = new Set(readIn(existing))
  return modelsOf(other.places, other.root)
    .flatMap(propertiesOf)
    .flatMap(({ property }) => namesIn(property.value))
    .filter((name) => !names.has(name))
}
