import type { NewExpression, ObjectExpression } from 'oxc-parser'

import type { Place } from './app.js'
import type { Merge } from './call.js'
import { loadedIn } from './chain.js'
import { namesIn, propertiesOf } from './node.js'
import { rewrite } from './object.js'
import type { Rewriting } from './object.js'
import { importsOf, targetOf } from './scope.js'
import type { Roots } from './scope.js'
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

/** The objects of every `.model({…})` in a file, on whichever app. */
function modelsIn({ program }: Source) {
  return loadedIn(program).calls.flatMap(({ link: { name, args } }) => {
    const [object] = args
    return name === 'model' && object?.type === 'ObjectExpression' ? [object] : []
  })
}

/** The components of the generated file that `texts` name and an app does not register. */
export function missingFor(
  { places, other }: Pick<Merge, 'places' | 'other'>,
  root: NewExpression,
  texts: readonly string[],
) {
  const wanted = new Set(texts)
  const known = new Set(
    modelsOf(places, root)
      .flatMap(propertiesOf)
      .map(({ name }) => name),
  )
  return modelsOf(other.places, other.root)
    .flatMap(propertiesOf)
    .filter(({ name }) => wanted.has(name) && !known.has(name))
}

/**
 * Why a route cannot name the components of the document that `texts` do, `undefined` where it can: the
 * app has something else of the user by that name, or is made elsewhere and seems not to have it.
 */
export function unnamedFor(
  { places, other, existing }: Pick<Merge, 'places' | 'other' | 'existing'>,
  root: NewExpression | undefined,
  texts: readonly string[],
) {
  const components = modelsOf(other.places, other.root)
    .flatMap(propertiesOf)
    .filter(({ name }) => texts.includes(name))
  const objects = root ? modelsOf(places, root) : modelsIn(existing)
  const own = new Map(objects.flatMap(propertiesOf).map((one) => [one.name, one.property.value]))
  const imports = importsOf(existing)
  const why = components.flatMap(({ name, property }) => {
    const value = own.get(name)
    if (!value) return root ? [] : [`nothing is seen to register '${name}' for it`]
    const constant = value.type === 'Identifier' ? value.name : ''
    const known = new Set([constant, imports.get(constant)?.name])
    const isSame = namesIn(property.value).some((one) => known.has(one))
    return isSame ? [] : [`its app has '${name}' for something else`]
  })
  return why[0]
}

/**
 * The components that the existing file registers as the generator does, `Item: ItemSchema`, and that
 * the document has no more. Only a file that this run writes is known to have no other: a package may
 * export what the user has beside them.
 */
export function goneFrom({
  file,
  existing,
  surroundings,
}: Pick<Merge, 'file' | 'existing'> & { readonly surroundings: Roots }) {
  const { from, names } = surroundings.components
  const imports = importsOf(existing)
  const written = targetOf(from, file, surroundings)
  const isOther = (constant: string) => {
    const { from: own = '', name } = imports.get(constant) ?? {}
    return name !== constant || targetOf(own, file, surroundings) !== written
  }
  if (from === '' || written === undefined) return []
  return modelsIn(existing).flatMap((object) =>
    propertiesOf(object).flatMap(({ name, property }) => {
      const constant = `${name}Schema`
      const isOwn = property.value.type === 'Identifier' && property.value.name === constant
      const isGone = isOwn && !names.has(constant) && !isOther(constant)
      return isGone ? [{ name, constant, object, property }] : []
    }),
  )
}

/** The texts of properties of the generated file, and the names that they read. */
export function writtenIn({ code }: Source, properties: ReturnType<typeof missingFor>) {
  return {
    added: properties.map(({ name, property }) => ({ name, text: textOf(code, property) })),
    names: properties.flatMap(({ property }) => namesIn(property.value)),
  }
}

/**
 * What the apps of a file register for the `texts` that calls on them name now, without what is
 * `gone`: in a call of its own where an app has none for components yet. `names` are those that this
 * reads. A new one goes in front of what the user spreads there, as the last one of a name counts.
 */
export function registering(
  {
    places,
    other,
    existing,
    generated,
  }: Pick<Merge, 'places' | 'other' | 'existing' | 'generated'>,
  calls: readonly { readonly root: NewExpression; readonly texts: readonly string[] }[],
  gone: ReturnType<typeof goneFrom>,
) {
  const order = modelsOf(other.places, other.root)
    .flatMap(propertiesOf)
    .map(({ name }) => name)
  const added = new Map<ObjectExpression, Rewriting['added']>()
  const all = [...new Set(calls.map(({ root }) => root))].map((root) => {
    const texts = calls.filter((one) => one.root === root).flatMap((one) => one.texts)
    const missing = writtenIn(generated, missingFor({ places, other }, root, texts))
    const [object] = modelsOf(places, root)
    if (object) added.set(object, missing.added)
    const text = `.model({${missing.added.map((one) => one.text).join(',')}})`
    const isNew = missing.added.length > 0 && !object
    return {
      additions: isNew ? [{ at: root.end, text, names: missing.names, root }] : [],
      names: missing.names,
    }
  })
  const objects = new Set([...added.keys(), ...gone.map(({ object }) => object)])
  return {
    additions: all.flatMap((one) => one.additions),
    names: all.flatMap((one) => one.names),
    edits: [...objects].flatMap((object): readonly Edit[] => {
      const those = gone.filter((one) => one.object === object).map(({ property }) => property)
      const isSpread = object.properties.some(({ type }) => type === 'SpreadElement')
      const rewriting = { gone: new Set(those), added: added.get(object) ?? [] }
      return rewrite(existing, object, rewriting, isSpread ? undefined : order)
    }),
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
  const constants = gone.map(({ constant }) => constant)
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
