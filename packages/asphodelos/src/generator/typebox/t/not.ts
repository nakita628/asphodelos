import { isSchemaArray, isTypeArray } from '../../../guard/index.js'
import { schemaType } from '../../../helper/schema.js'
import { commonOpts, errorCallback, options } from '../../../helper/typebox.js'
import type { Schema, Type } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { isTextInput, typebox } from '../index.js'
import type { TypeboxCtx } from '../index.js'

// The type a keyword speaks of, which a `not` often leaves out: `not: { required: [a, b] }`.
const SPOKEN: readonly (readonly [Type, readonly (keyof Schema)[]])[] = [
  ['object', ['required', 'minProperties', 'maxProperties']],
  ['array', ['minItems', 'maxItems', 'uniqueItems', 'contains']],
  ['string', ['minLength', 'maxLength', 'pattern', 'format']],
  ['number', ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']],
]

function typeOf(schema: Schema) {
  return (
    schemaType(schema) ??
    SPOKEN.find(([, keywords]) => keywords.some((keyword) => schema[keyword] !== undefined))?.[0]
  )
}

/** An integer as a number: `t.Integer` reads a text first, which nothing in an intersection may. */
function whole(schema: Schema): Schema {
  const isWhole = schema.multipleOf !== undefined && Number.isInteger(schema.multipleOf)
  const multipleOf = isWhole ? schema.multipleOf : 1
  return { ...schema, type: 'number', format: undefined, multipleOf }
}

/**
 * `schema` as a `not` checks it. Nothing in it converts the value, as Elysia would do that first,
 * and fail for the very values that the `not` accepts. An object declares every name that it
 * requires.
 */
function checked(schema: Schema): Schema {
  const {
    oneOf,
    anyOf,
    allOf,
    not,
    items,
    properties = {},
    required,
    additionalProperties,
  } = schema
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
  if (type === 'string') {
    const isDate = schema.format === 'date' || schema.format === 'date-time'
    return isDate ? { 'x-transform': `t.String({format:"${schema.format}"})` } : { ...schema, type }
  }
  if (type === 'array') {
    return { ...schema, type, ...(items && !isSchemaArray(items) ? { items: checked(items) } : {}) }
  }
  if (type !== 'object') return { ...schema, ...(type === undefined ? {} : { type }) }
  const names = [...new Set([...(required ?? []), ...Object.keys(properties)])]
  return {
    ...schema,
    type,
    properties: Object.fromEntries(
      names.map((name) => [
        name,
        Object.hasOwn(properties, name) ? checked(properties[name] ?? {}) : {},
      ]),
    ),
    ...(typeof additionalProperties === 'object'
      ? { additionalProperties: checked(additionalProperties) }
      : {}),
  }
}

// What a schema says of itself. Elysia looks for a default around an intersection, not in it.
const NOTES = new Set([
  'default',
  'description',
  'title',
  'example',
  'examples',
  'externalDocs',
  'readOnly',
  'writeOnly',
  'deprecated',
])

// The keywords of an object that are checked in a transform, each with a message of its own.
const WRAPPED = ['propertyNames', 'patternProperties', 'dependentRequired', 'dependentSchemas']
const STEPS = [
  'x-trim',
  'x-toLowerCase',
  'x-toUpperCase',
  'x-lowercase',
  'x-uppercase',
  'x-normalize',
]

/**
 * Whether Elysia converts the value, or the elements of a list, which TypeBox does not do inside an
 * intersection.
 */
function isConverted(schema: Schema, type: Type | undefined, context: TypeboxCtx) {
  const types = isTypeArray(schema.type) ? schema.type : [type]
  const isDate = schema.format === 'date' || schema.format === 'date-time'
  if (types.includes('string') && (isDate || STEPS.some((key) => key in schema))) return true
  if (isTextInput(context)) return types.some((kind) => kind !== 'string')
  const isForm = context.mediaType === 'multipart/form-data' && types.includes('object')
  const isWrapped = WRAPPED.some((key) => key in schema && `x-${key}-message` in schema)
  return isForm || isWrapped || types.includes('array')
}

export function notType(inner: Schema, parent: Schema, context: TypeboxCtx = {}) {
  // Elysia reads a `not` as a list where it does not find a `someOf` before it, and throws. It
  // closes no object in a schema with an `elysiaMeta`, so one that a `not` refuses may have more.
  const walked = [['someOf', []] as const, ['elysiaMeta', 'Not'] as const]
  const error = filterDefined([errorCallback(parent, 'composition')])
  const refused = typebox(checked(inner))
  const { not: _not, nullable: _nullable, 'x-readonly': _readonly, ...said } = parent
  // `null` goes around the whole, as for any schema.
  const [first, ...more] = isTypeArray(said.type) ? said.type.filter((kind) => kind !== 'null') : []
  const beside: Schema = first
    ? { ...said, type: more.length > 0 ? [first, ...more] : first }
    : said
  const type = typeOf(beside)
  if (type === undefined && !beside.enum && beside.const === undefined) {
    return `t.Not(${refused},${options([...walked, ...error, ...commonOpts(parent)])})`
  }
  if (isConverted(beside, type, context)) {
    console.warn(
      `[asphodelos] a 'not' is left out beside a value that Elysia converts: a date, a list, or a number in a parameter`,
    )
    return typebox(beside, context)
  }
  const own = Object.fromEntries(Object.entries(beside).filter(([key]) => !NOTES.has(key)))
  const base = typebox(type === 'integer' ? whole(own) : own, context)
  // Elysia treats an intersection that says it is an object as one, and drops undeclared keys.
  const notes = commonOpts(parent).filter(([key]) => NOTES.has(key))
  const around = options([['type', type === 'object' ? type : undefined], ...notes])
  const members = `[${base},t.Not(${refused},${options([...walked, ...error])})]`
  return `t.Intersect(${filterDefined([members, around || undefined]).join(',')})`
}
