import type { Node, ObjectExpression } from 'oxc-parser'

// cspell:ignore quasis -- the texts of a template literal, as ESTree calls them
export function stringOf(node: Node | undefined) {
  if (node?.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  const isText = node?.type === 'TemplateLiteral' && node.expressions.length === 0
  return isText ? (node.quasis[0]?.value.cooked ?? undefined) : undefined
}

/** The properties of an object literal by name. */
export function propertiesOf(object: ObjectExpression | undefined) {
  return (object?.properties ?? []).flatMap((property) => {
    if (property.type !== 'Property' || property.computed) return []
    const { key } = property
    const name = key.type === 'Identifier' ? key.name : stringOf(key)
    return name === undefined ? [] : [{ name, property }]
  })
}

/** The names that `value`, a node or a list of them, reads. */
export function namesIn(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(namesIn)
  if (typeof value !== 'object' || value === null) return []
  const { type, name }: { readonly type?: unknown; readonly name?: unknown } = value
  if (type === 'Identifier' && typeof name === 'string') return [name]
  return Object.values(value).flatMap(namesIn)
}
