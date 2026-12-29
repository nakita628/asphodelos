import { isTypeArray } from '../../../guard/index.js'
import { schemaType } from '../../../helper/schema.js'
import { commonOpts, errorCallback, options } from '../../../helper/typebox.js'
import type { Schema } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { isFormMedia, isTextInput, typebox } from '../index.js'
import type { TypeboxCtx } from '../index.js'

const BOUNDS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'] as const

// The formats Elysia checks that no number has.
const WORDED = new Set<Schema['format']>([
  'date',
  'date-time',
  'duration',
  'email',
  'ipv4',
  'ipv6',
  'time',
  'uri',
  'uuid',
])

/** What a schema is a choice of, however deep the choice is nested. */
function choicesOf(schema: Schema): readonly Schema[] {
  const members = schema.oneOf ?? schema.anyOf
  // A verbatim transform is written in place of a union.
  if (members && schema['x-transform'] === undefined) return members.flatMap(choicesOf)
  return isTypeArray(schema.type) ? schema.type.map((type) => ({ ...schema, type })) : [schema]
}

/** The literals a schema lists, `undefined` when it lists none. */
function literalsOf(schema: Schema): readonly unknown[] | undefined {
  return schema.const === undefined ? schema.enum : [schema.const]
}

/** Whether a schema is a scalar, but for a date, which Elysia reads from a number as well. */
function isScalar(schema: Schema) {
  const { $ref, allOf, not, type, format } = schema
  if ([$ref, allOf, not, schema['x-transform']].some((value) => value !== undefined)) return false
  if (format === 'date' || format === 'date-time') return false
  const literals = literalsOf(schema)
  if (literals) return literals.every((value) => typeof value !== 'object' || value === null)
  return type !== undefined && type !== 'object' && type !== 'array'
}

/** Whether a scalar may accept a text that is spelled like a number. */
function isNumeric(schema: Schema) {
  const literals = literalsOf(schema)
  if (literals) return literals.some((value) => value !== '' && !Number.isNaN(Number(value)))
  if (schema.type === 'string') return !WORDED.has(schema.format)
  return schema.type === 'integer' || schema.type === 'number'
}

/**
 * Whether a value is what its text spells, where one JSON document carries its type, and is decoded,
 * as TypeBox does not do for the branches of an additional property.
 */
function isSpelled(context: TypeboxCtx) {
  const { elysiaKind, isJsonPart, isRest } = context
  return isTextInput(context) && elysiaKind !== 'json-string' && !isJsonPart && !isRest
}

/** The context of a branch, with the `later` ones for a number that its bounds refuse. */
export function branchContext(context: TypeboxCtx, later: readonly Schema[]): TypeboxCtx {
  return isSpelled(context) ? { ...context, later: [...later, ...(context.later ?? [])] } : context
}

/**
 * `number(context)`, the code of a number, which leaves one that its bounds refuse to the branches
 * after it in a union. Elysia reads a number from any text spelled like one and checks its bounds
 * only then, when TypeBox has already chosen the branch by the spelling.
 */
export function orLater(
  schema: Schema,
  context: TypeboxCtx,
  number: (context: TypeboxCtx) => string,
) {
  const type = schemaType(schema) === 'integer' ? 'integer' : 'number'
  // A text such as `5e97891`, a commit, spells a number that is not finite, which has no value.
  const isBounded =
    type === 'number' ||
    schema.format === 'int32' ||
    BOUNDS.some((key) => schema[key] !== undefined)
  const later = (context.later ?? []).flatMap(choicesOf).filter(isNumeric)
  if (!isBounded || later.length === 0) return number(context)
  // Inside a transform nothing but the schema reads the text.
  const inner: TypeboxCtx = { ...context, later: undefined, readsText: true }
  const text = `t.String({format:"${type === 'integer' ? type : 'numeric'}",default:0})`
  const rest = 'for(const branch of later){try{return Value.Decode(branch,v)}catch{}}'
  const read = `try{return Value.Decode(own,v)}catch(error){${rest}throw (error as{error?:unknown}).error??error}`
  return `((own,later)=>t.Transform(t.Union([${text},own],{type:"${type}"})).Decode((v)=>{${read}}).Encode((v)=>v as never))(${number(inner)},[${later.map((branch) => typebox(branch, inner)).join(',')}])`
}

/** The context of an object that a form body may be, whose fields arrive as text too. */
function formContext(schema: Schema, context: TypeboxCtx): TypeboxCtx {
  const isForm = isFormMedia(context) && !isTextInput(context) && !context.isJsonPart
  // A `t.Form` is a union itself, so an object is what reads the fields in one.
  const isRead = isForm && schema.$ref === undefined && schemaType(schema) === 'object'
  return isRead ? { mediaType: 'application/x-www-form-urlencoded' } : {}
}

export function union(schemas: readonly Schema[], parent?: Schema, context: TypeboxCtx = {}) {
  if (schemas.length === 0) return 't.Never()'
  // Elysia reads a list or an object from text by itself, and a union with one by its spelling.
  const isRead = isSpelled(context) && schemas.flatMap(choicesOf).every(isScalar)
  const branches = schemas.map((schema, index) =>
    typebox(
      schema,
      isRead ? branchContext(context, schemas.slice(index + 1)) : formContext(schema, context),
    ),
  )
  if (branches.length === 1) return branches.join('')
  const opts = parent
    ? options([...filterDefined([errorCallback(parent, 'composition')]), ...commonOpts(parent)])
    : ''
  return opts ? `t.Union([${branches.join(',')}],${opts})` : `t.Union([${branches.join(',')}])`
}
