import type {
  ArrowFunctionExpression,
  Function as FunctionNode,
  Node,
  ObjectExpression,
} from 'oxc-parser'

export function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'type' in value
}

export function isFunction(node: Node): node is ArrowFunctionExpression | FunctionNode {
  return (
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionExpression' ||
    node.type === 'FunctionDeclaration'
  )
}

// cspell:ignore quasis -- the texts of a template literal, as ESTree calls them
export function stringOf(node: Node | undefined) {
  if (node?.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  const isText = node?.type === 'TemplateLiteral' && node.expressions.length === 0
  return isText ? (node.quasis[0]?.value.cooked ?? undefined) : undefined
}

/** The properties of an object literal by name, `200` of a status as well. */
export function propertiesOf(object: ObjectExpression) {
  return object.properties.flatMap((property) => {
    if (property.type !== 'Property' || property.computed) return []
    const { key } = property
    const status =
      key.type === 'Literal' && typeof key.value === 'number' ? `${key.value}` : undefined
    const name = key.type === 'Identifier' ? key.name : (status ?? stringOf(key))
    return name === undefined ? [] : [{ name, property }]
  })
}

/** What is written in a node, without the names of properties. */
export function partsOf(node: Node): readonly unknown[] {
  const isNamed = 'computed' in node && !node.computed
  return Object.entries(node).flatMap(([key, part]: readonly [string, unknown]) =>
    isNamed && (key === 'key' || key === 'property') ? [] : [part],
  )
}

/** The names that `value`, a node or a list of them, reads, without those of a property. */
export function namesIn(value: unknown): readonly string[] {
  const names: string[] = []
  const visit = (part: unknown) => {
    if (Array.isArray(part)) for (const one of part) visit(one)
    else if (isNode(part) && part.type === 'Identifier') names.push(part.name)
    else if (isNode(part)) for (const one of partsOf(part)) visit(one)
  }
  visit(value)
  return names
}

/** The texts that are written in `value`, a node or a list of them. */
export function textsIn(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(textsIn)
  if (!isNode(value)) return []
  const text = stringOf(value)
  return text === undefined ? Object.values(value).flatMap(textsIn) : [text]
}

/** What a node says, however it is written: without its place, its quotes and its blanks. */
export function saidBy(node: unknown) {
  return JSON.stringify(node, (key, value: unknown) => {
    if (key === 'start' || key === 'end' || key === 'raw') return undefined
    return typeof value === 'bigint' ? String(value) : value
  })
}
