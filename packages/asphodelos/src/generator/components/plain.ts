import { isRecord } from '../../guard/index.js'
import type { OpenAPI, Schema } from '../../openapi/index.js'
import { isAsserting, isAssertion, isNullable, isSame } from './join.js'
import { takesAmong } from './literal.js'
import type { Takes } from './literal.js'
import { eachSchema } from './walk.js'

// What a literal beside it is joined with later on.
const COMBINING = ['$ref', 'allOf', 'oneOf', 'anyOf'] as const

/**
 * A schema without the literals that its other keywords refuse, as the generators read a literal
 * alone, and none beside a `not`. The `type` and the `format` refuse none: a document that has a
 * `string` beside `enum: [1, 2]`, or a `null` type beside literals, means both.
 */
function withLiterals(schema: Schema, { takes, warnings }: Context): Schema {
  const { const: constant, enum: members, ...others } = schema
  const listed = isAssertion(['enum', members]) ? members : undefined
  const isLiteral = constant !== undefined || (listed !== undefined && listed.length > 0)
  if (!isLiteral || COMBINING.some((key) => key in schema)) return schema
  const { type: _type, format: _format, nullable: _nullable, ...checks } = others
  const isBoth = constant !== undefined && listed !== undefined
  if (!isBoth && !isAsserting(checks)) return schema
  const isTaken = (value: unknown) =>
    (constant === undefined || isSame(value, constant)) && takes(checks, value) !== false
  const taken = listed ? listed.filter(isTaken) : isTaken(constant) ? undefined : []
  if (!isBoth && !checks.not && taken?.length === listed?.length) return schema
  const isNull = taken?.length === 0 && isNullable(schema)
  if (taken?.length === 0) {
    const written = JSON.stringify(listed ?? constant)
    const none = `no value${isNull ? ' but null' : ''}`
    warnings.add(`[asphodelos] ${none} fits ${written} and the keywords beside it`)
  } else if (listed && taken && taken.length < listed.length) {
    const written = listed.filter((value) => !isTaken(value)).map((value) => JSON.stringify(value))
    warnings.add(`[asphodelos] ${written.join(', ')} of an enum is refused by a keyword beside it`)
  }
  // Elysia fills in a default, so one that is not left goes too.
  const { not: _not, default: fallback, ...rest } = others
  const isLeft = (taken ?? [constant]).some((value) => isSame(value, fallback))
  return {
    ...rest,
    ...(isLeft ? { default: fallback } : {}),
    ...(taken ? { enum: isNull ? [null] : taken } : { const: constant }),
  }
}

type Context = { readonly takes: Takes; readonly warnings: Set<string> }

/** A schema in keywords that the generators read, where those in it already are. */
function plain(schema: unknown, context: Context) {
  if (typeof schema === 'boolean') return schema ? {} : { enum: [] }
  if (!isRecord(schema)) return schema
  // A `not` that is `false` refuses nothing. The generators read no other keyword beside a `not`.
  const { not, ...others }: Schema = schema
  return withLiterals(not?.enum?.length === 0 ? others : schema, context)
}

/**
 * `openAPI` with every schema written in keywords that the generators read. They would take a schema
 * that is `false` for one that is not there. OpenAPI 3.1 has it as one that no value fits, which is
 * an `enum` without a member, and `true` as one that any value does.
 */
export function withPlainSchemas(openAPI: OpenAPI): OpenAPI {
  const warnings = new Set<string>()
  const context = { takes: takesAmong(openAPI.components?.schemas ?? {}), warnings }
  const document = eachSchema(openAPI, (schema) => plain(schema, context))
  for (const warning of warnings) console.warn(warning)
  return document
}
