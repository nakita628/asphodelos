import { isSchemaArray } from '../../../guard/index.js'
import { schemaType } from '../../../helper/schema.js'
import { commonOpts, errorCallback, options } from '../../../helper/typebox.js'
import type { Schema, Type } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { isDate, isTransform, typesOf } from '../../components/join.js'
import { isTextInput, typebox } from '../index.js'
import type { TypeboxCtx } from '../index.js'
import { integerBounds } from './integer.js'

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

/** An integer as a number: `t.Integer` reads a text first, which nothing in an intersection may. */
function whole(schema: Schema): Schema {
  const { multipleOf = 1 } = schema
  const step = Number.isInteger(multipleOf) ? multipleOf : 1
  const bounds = integerBounds(schema)
  return { ...schema, ...bounds, type: 'number', format: undefined, multipleOf: step }
}

/**
 * `schema` as a `not` checks it. Nothing in it converts the value, as Elysia would do that first,
 * and fail for the very values that the `not` accepts. An object declares every name that it
 * requires.
 */
function checked(schema: Schema): Schema {
  const { oneOf, anyOf, allOf, not, items, properties = {}, required = [] } = schema
  if (schema.$ref !== undefined || schema.enum || schema.const !== undefined) return schema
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
  if (type === 'integer') return whole(schema)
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

/** Whether Elysia converts the value, or what is in it, which nothing in an intersection may. */
function isConverted(schema: Schema, types: readonly Type[], context: TypeboxCtx) {
  if (isTransform(schema) || types.includes('array')) return true
  if (isTextInput(context)) return types.length !== 1 || !types.includes('string')
  return context.mediaType === 'multipart/form-data' && types.includes('object')
}

export function notType(inner: Schema, parent: Schema, context: TypeboxCtx = {}) {
  // Elysia reads a `not` as a list where it does not find a `someOf` before it, and throws. It
  // closes no object in a schema with an `elysiaMeta`, so one that a `not` refuses may have more.
  const walked = [['someOf', []] as const, ['elysiaMeta', 'Not'] as const]
  const error = filterDefined([errorCallback(parent, 'composition')])
  const refused = typebox(checked(inner))
  const types = typesOf(parent) ?? filterDefined([schemaType(parent)])
  if (types.length === 0 && !parent.enum && parent.const === undefined) {
    return `t.Not(${refused},${options([...walked, ...error, ...commonOpts(parent)])})`
  }
  // `null` goes around the whole, as for any schema.
  const { not: _not, nullable: _nullable, 'x-readonly': _readonly, ...said } = parent
  const [type, ...more] = types
  const beside: Schema = type ? { ...said, type: [type, ...more] } : said
  const own = type === 'integer' && more.length === 0 ? whole(beside) : beside
  if (isConverted(own, types, context)) {
    console.warn(
      `[asphodelos] a 'not' is left out beside a value that Elysia converts: a date, a list, a multipart form, or anything but a string in a parameter or a form field`,
    )
    return typebox(beside, context)
  }
  // Elysia looks for a default around an intersection, not in it. It treats one that says it is an
  // object as one, and drops undeclared keys.
  const notes = commonOpts(parent).filter(([key]) => !key.startsWith('x-'))
  const isObject = type === 'object' && more.length === 0
  const around = options([['type', isObject ? type : undefined], ...notes])
  const unnoted = { ...own, ...Object.fromEntries(notes.map(([key]) => [key, undefined])) }
  const members = `[${typebox(unnoted, context)},t.Not(${refused},${options([...walked, ...error])})]`
  return `t.Intersect(${filterDefined([members, around || undefined]).join(',')})`
}
