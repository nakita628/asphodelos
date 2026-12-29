import { isSchemaArray, isTypeArray } from '../../../guard/index.js'
import { schemaType } from '../../../helper/schema.js'
import { commonOpts, errorCallback, options } from '../../../helper/typebox.js'
import type { Schema, Type } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { isDate } from '../../components/join.js'
import { typebox } from '../index.js'

// The type a keyword speaks of, which a `not` often leaves out: `not: { required: [a, b] }`.
const SPOKEN: readonly (readonly [Type, readonly (keyof Schema)[]])[] = [
  ['object', ['required', 'minProperties', 'maxProperties']],
  ['array', ['minItems', 'maxItems', 'uniqueItems', 'contains']],
  ['string', ['minLength', 'maxLength', 'pattern', 'format']],
  ['number', ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']],
]

function typeOf(schema: Schema) {
  const spoken = SPOKEN.find(([, keys]) => keys.some((key) => schema[key] !== undefined))
  return schemaType(schema) ?? spoken?.[0]
}

/**
 * `schema` as a `not` checks it: with a type and with a declaration of every name it requires, as
 * the generators read no `required` without one. Nothing in it converts the value. Elysia would do
 * that first, and fail for the very values that the `not` accepts.
 */
function checked(schema: Schema): Schema {
  const { type: listed, oneOf, anyOf, allOf, not, items, properties = {}, required = [] } = schema
  if (schema.$ref !== undefined || schema.enum || schema.const !== undefined) return schema
  if (isTypeArray(listed)) return { anyOf: listed.map((type) => checked({ ...schema, type })) }
  if (oneOf ?? anyOf ?? allOf ?? not) {
    return {
      ...schema,
      ...(oneOf ? { oneOf: oneOf.map(checked) } : {}),
      ...(anyOf ? { anyOf: anyOf.map(checked) } : {}),
      ...(allOf ? { allOf: allOf.map(checked) } : {}),
      ...(not ? { not: checked(not) } : {}),
    }
  }
  const type = typeOf(schema)
  if (type === 'integer') {
    const { multipleOf } = schema
    const step = Number.isInteger(multipleOf) ? multipleOf : 1
    return { ...schema, type: 'number', format: undefined, multipleOf: step }
  }
  if (type === 'string' && isDate(schema.format)) {
    return { 'x-transform': `t.String({format:"${schema.format}"})` }
  }
  if (type === 'array' && items && !isSchemaArray(items)) {
    return { ...schema, type, items: checked(items) }
  }
  if (type !== 'object') return { ...schema, ...(type === undefined ? {} : { type }) }
  const names = [...new Set([...required, ...Object.keys(properties)])]
  const rest = schema.additionalProperties
  return {
    ...schema,
    type,
    properties: Object.fromEntries(names.map((name) => [name, checked(properties[name] ?? {})])),
    ...(typeof rest === 'object' ? { additionalProperties: checked(rest) } : {}),
  }
}

export function notType(inner: Schema, parent: Schema) {
  const opts = options([
    // Elysia reads a `not` as a list where it does not find a `someOf` before it, and throws. It
    // closes no object in a schema with an `elysiaMeta`, so one that a `not` refuses may have more.
    ['someOf', []],
    ['elysiaMeta', 'Not'],
    ...filterDefined([errorCallback(parent, 'composition')]),
    ...commonOpts(parent),
  ])
  return `t.Not(${typebox(checked(inner))},${opts})`
}
