import { isSchemaArray, isTypeArray } from '../../../guard/index.js'
import { schemaType } from '../../../helper/schema.js'
import { commonOpts, errorCallback, options } from '../../../helper/typebox.js'
import type { Schema, Type } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { isAsserting, isAssertion, requiredOf } from '../../components/join.js'
import { isTextInput, typebox } from '../index.js'
import type { TypeboxCtx } from '../index.js'
import { integerBounds } from './integer.js'

// The type a keyword speaks of, which a `not` often leaves out: `not: { required: [a, b] }`.
const SPOKEN = new Map<string, Type>([
  ...['required', 'minProperties', 'maxProperties'].map((key) => [key, 'object'] as const),
  ...['minItems', 'maxItems', 'uniqueItems', 'contains'].map((key) => [key, 'array'] as const),
  ...['minLength', 'maxLength', 'pattern'].map((key) => [key, 'string'] as const),
  ...['minimum', 'maximum', 'multipleOf'].map((key) => [key, 'number'] as const),
  ...['exclusiveMinimum', 'exclusiveMaximum'].map((key) => [key, 'number'] as const),
])

function typeOf(schema: Schema) {
  const said = Object.entries(schema).filter(isAssertion)
  const [spoken] = said.flatMap(([key]) => SPOKEN.get(key) ?? [])
  return schemaType(schema) ?? spoken
}

/**
 * A list whose first elements have a schema each as a tuple. A longer or a shorter one is read in a
 * transform, which a `not` does not run, and would refuse every list then.
 */
function asTuple(prefixItems: readonly Schema[]): Schema {
  const none = { items: undefined, minItems: undefined, maxItems: undefined }
  return { prefixItems, ...none, uniqueItems: undefined, contains: undefined }
}

/** `schema` with every schema in it as a `not` checks it. */
function eachChecked(schema: Schema): Schema {
  const { oneOf, anyOf, allOf, prefixItems, items, contains, properties } = schema
  const declared = Object.entries(properties ?? {}).map(
    ([name, one]) => [name, checked(one)] as const,
  )
  return {
    ...schema,
    ...(oneOf ? { oneOf: oneOf.map(checked) } : {}),
    ...(anyOf ? { anyOf: anyOf.map(checked) } : {}),
    ...(allOf ? { allOf: allOf.map(checked) } : {}),
    ...(items ? { items: isSchemaArray(items) ? items.map(checked) : checked(items) } : {}),
    ...(contains ? { contains: checked(contains) } : {}),
    ...(prefixItems ? asTuple(prefixItems.map(checked)) : {}),
    ...(declared.length > 0 ? { properties: Object.fromEntries(declared) } : {}),
  }
}

/**
 * `schema` as a `not` checks it: with a type and with a declaration of every name it requires, as
 * the generators read no `required` without one. An integer is a number, as `t.Integer` reads a
 * text first, and fails for the very values that the `not` accepts.
 */
function checked(schema: Schema): Schema {
  const { not, ...others } = schema
  if (schema.$ref !== undefined || schema.enum || schema.const !== undefined) return schema
  // The generators read nothing beside a `not`.
  if (not) return isAsserting(others) ? checked({ allOf: [others, { not }] }) : schema
  const inside = eachChecked(schema)
  const type = typeOf(schema)
  const lists = [schema.oneOf, schema.anyOf, schema.allOf]
  const isEither = isTypeArray(schema.type) || lists.some((list) => list !== undefined)
  if (isEither || type === undefined) return inside
  const { multipleOf = 1 } = schema
  if (type === 'integer' && Number.isInteger(multipleOf)) {
    return { ...inside, ...integerBounds(schema), type: 'number', format: undefined, multipleOf }
  }
  if (type !== 'object') return { ...inside, type }
  // What it says of any other property is said of a name that it only requires. `false` is none.
  const { additionalProperties: rest = true } = schema
  const other: Schema = rest === false ? { enum: [] } : rest === true ? {} : checked(rest)
  const names = Object.fromEntries(
    requiredOf(schema).map((name): [string, Schema] => [name, other]),
  )
  return { ...inside, type, properties: { ...names, ...inside.properties } }
}

export function notType(inner: Schema, parent: Schema, context: TypeboxCtx = {}) {
  // Elysia reads a `not` as a list where it does not find a `someOf` before it, and throws. It
  // closes no object in a schema with an `elysiaMeta`, so one that a `not` refuses may have more. A
  // text it has to read, though: there it makes a number in the `not` one that is written as text.
  const meta = isTextInput(context) ? [] : [['elysiaMeta', 'Not'] as const]
  const opts = options([
    ['someOf', []],
    ...meta,
    ...filterDefined([errorCallback(parent, 'composition')]),
    ...commonOpts(parent),
  ])
  return `t.Not(${typebox(checked(inner))},${opts})`
}

function isString(schema: Schema) {
  const values = schema.enum ?? (schema.const === undefined ? undefined : [schema.const])
  return values?.every((value) => typeof value === 'string') ?? schemaType(schema) === 'string'
}

/**
 * An `allOf` whose value arrives as text, without a `not` that cannot be checked there, `undefined`
 * where it has none. Elysia reads anything but a string from the text by a transform, and TypeBox
 * compiles no intersection with one.
 */
export function withoutNot(schema: Schema): Schema | undefined {
  const { allOf = [], ...beside } = schema
  const others = allOf.filter(({ not }) => not === undefined)
  if (others.length === allOf.length || others.every(isString)) return undefined
  console.warn(
    '[asphodelos] not written with other keywords is left out: they cannot be generated as one schema',
  )
  return others.length === 1 ? { ...beside, ...others[0] } : { ...beside, allOf: others }
}
