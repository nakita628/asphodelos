import { isTypeArray } from '../../../guard/index.js'
import { commonOpts, errorCallback, options } from '../../../helper/typebox.js'
import type { Schema } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { isTextInput, typebox } from '../index.js'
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

/** The scalars, lists and objects a schema is a choice of, however deep the choice is nested. */
function choicesOf(schema: Schema): readonly Schema[] {
  const members = schema.oneOf ?? schema.anyOf
  if (members) return members.flatMap(choicesOf)
  return isTypeArray(schema.type) ? schema.type.map((type) => ({ ...schema, type })) : [schema]
}

/** The literals a schema lists, `undefined` when it lists none. */
function literalsOf(schema: Schema): readonly unknown[] | undefined {
  return schema.const === undefined ? schema.enum : [schema.const]
}

function isNumber({ type }: Schema) {
  return type === 'integer' || type === 'number'
}

/** Whether a schema reads every number from text, and then refuses some for its bounds. */
function isBounded(schema: Schema) {
  const hasBounds = schema.format === 'int32' || BOUNDS.some((key) => schema[key] !== undefined)
  return isNumber(schema) && hasBounds && literalsOf(schema) === undefined
}

/** Whether a schema may accept a text that is spelled like a number. */
function isNumeric(schema: Schema) {
  const literals = literalsOf(schema)
  if (literals) return literals.some((value) => value !== '' && !Number.isNaN(Number(value)))
  return isNumber(schema) || (schema.type === 'string' && !WORDED.has(schema.format))
}

/** Whether a number that the bounds of one branch refuse may be accepted by a later one. */
function isContested(schemas: readonly Schema[]) {
  const choices = schemas.flatMap(choicesOf)
  return choices.some(
    (schema, index) => isBounded(schema) && choices.slice(index + 1).some(isNumeric),
  )
}

/**
 * A union whose branches read a text in turn, the first that accepts it giving the value. Elysia
 * reads it with the first branch that takes its spelling, and refuses it where that one has other
 * bounds. The union still says what the parameter is, and what the error is when none accepts it.
 */
function readInTurn(expr: string) {
  const read = 'for(const branch of union.anyOf){try{return Value.Decode(branch,v)}catch{}}'
  // Without branches the union refuses any value, with its own error.
  const refuse = "throw new ValidationError('property',{...union,anyOf:[]},v)"
  return `((union)=>t.Transform(t.Any({...union})).Decode((v)=>{${read}${refuse}}).Encode((v)=>v))(${expr})`
}

export function union(schemas: readonly Schema[], parent?: Schema, context: TypeboxCtx = {}) {
  if (schemas.length === 0) return 't.Never()'
  if (schemas.length === 1 && schemas[0]) return typebox(schemas[0], context)
  const isInTurn = isTextInput(context) && isContested(schemas)
  const branches = schemas.map((schema) => {
    if (!isInTurn) return typebox(schema, context)
    // Inside a transform nothing but the schema reads the text, of an object either.
    const inner: TypeboxCtx = { ...context, readsText: true }
    return typebox(
      schema,
      schema.type === 'object' ? { ...inner, elysiaKind: 'object-string' } : inner,
    )
  })
  const opts = parent
    ? options([...filterDefined([errorCallback(parent, 'composition')]), ...commonOpts(parent)])
    : ''
  const expr = `t.Union([${branches.join(',')}]${opts ? `,${opts}` : ''})`
  return isInTurn ? readInTurn(expr) : expr
}
