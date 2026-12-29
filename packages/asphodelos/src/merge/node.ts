import type { Node, ObjectExpression } from 'oxc-parser'

export function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'type' in value
}

export function isFunction({ type }: Node) {
  return type === 'ArrowFunctionExpression' || type === 'FunctionExpression'
}

// cspell:ignore quasis -- the texts of a template literal, as ESTree calls them
export function stringOf(node: Node | undefined) {
  if (node?.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  const isText = node?.type === 'TemplateLiteral' && node.expressions.length === 0
  return isText ? (node.quasis[0]?.value.cooked ?? undefined) : undefined
}

/** The properties of an object literal by name. */
export function propertiesOf(object: ObjectExpression) {
  return object.properties.flatMap((property) => {
    if (property.type !== 'Property' || property.computed) return []
    const { key } = property
    const name = key.type === 'Identifier' ? key.name : stringOf(key)
    return name === undefined ? [] : [{ name, property }]
  })
}

/** The names that `value`, a node or a list of them, reads, without those of a property. */
export function namesIn(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(namesIn)
  if (!isNode(value)) return []
  if (value.type === 'Identifier') return [value.name]
  const isNamed = 'computed' in value && !value.computed
  return Object.entries(value).flatMap(([key, part]) =>
    isNamed && (key === 'key' || key === 'property') ? [] : namesIn(part),
  )
}

/** The texts that are written in `value`, a node or a list of them. */
export function textsIn(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(textsIn)
  if (!isNode(value)) return []
  const text = stringOf(value)
  return text === undefined ? Object.values(value).flatMap(textsIn) : [text]
}
