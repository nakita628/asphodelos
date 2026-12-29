import { isRecord } from '../../guard/index.js'
import { refSchemaName } from '../../helper/schema.js'
import { isExact } from '../../helper/step.js'
import type { OpenAPI, Schema } from '../../openapi/index.js'
import { isAsserting, isAssertion, isNullable, isSame } from './join.js'
import { takesAmong } from './literal.js'
import type { Takes } from './literal.js'
import { eachSchema } from './walk.js'

// What a literal beside it is joined with later on.
const COMBINING = ['$ref', 'allOf', 'oneOf', 'anyOf'] as const

function listOf(values: readonly unknown[]) {
  return values.map((value) => JSON.stringify(value)).join(', ')
}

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
  const { not, default: fallback, ...rest } = others
  const isTaken = (value: unknown) =>
    (constant === undefined || isSame(value, constant)) && takes(checks, value) !== false
  const all: readonly unknown[] = listed ?? [constant]
  const taken = all.filter(isTaken)
  if (!isBoth && !not && taken.length === all.length) return schema

  // A nullable schema takes `null` whatever its literals are.
  const isNull = isNullable(schema)
  const refused = all.filter((value) => !taken.includes(value) && !(isNull && value === null))
  const unsure = not ? taken.filter((value) => takes({ not }, value) === undefined) : []
  if (taken.length === 0) {
    const written = JSON.stringify(listed ?? constant)
    const but = isNull ? ' but null' : ''
    warnings.add(`[asphodelos] no value${but} fits ${written} and the keywords beside it`)
  } else if (refused.length > 0) {
    warnings.add(`[asphodelos] ${listOf(refused)} of an enum is refused by a keyword beside it`)
  }
  if (unsure.length > 0) {
    warnings.add(
      `[asphodelos] a 'not' beside ${listOf(unsure)} is left out: it cannot be told what it refuses`,
    )
  }
  // Elysia fills in a default, so one that is not left goes too.
  const nulls = isNull ? [null] : []
  const isLeft = [...taken, ...nulls].some((value) => isSame(value, fallback))
  return {
    ...rest,
    ...(isLeft ? { default: fallback } : {}),
    ...(taken.length > 0 && !listed
      ? { const: constant }
      : { enum: taken.length === 0 ? nulls : listed?.filter(isTaken) }),
  }
}

/** Whether a schema has a step that is not checked, in itself, in a part or in a component of it. */
function hasLostStep(schema: Schema, schemas: Schemas, seen = new Set<string>()): boolean {
  const lost: Schema[] = []
  eachSchema({ schema }, (one) => {
    const {
      multipleOf: step,
      enum: members,
      const: constant,
      ...others
    }: Schema = isRecord(one) ? one : {}
    const name = refSchemaName(others) ?? ''
    const target = seen.has(name) ? undefined : schemas[name]
    seen.add(name)
    // Of a literal only the value is generated.
    const isOwn = typeof step === 'number' && !isExact(step) && !members && constant === undefined
    if (isOwn || (target && hasLostStep(target, schemas, seen))) lost.push(others)
    return one
  })
  return lost.length > 0
}

/**
 * A schema without a `not` and a `maxContains` that would refuse more, as what they are for takes any
 * number once a step in it is left out.
 */
function withoutLostSteps(schema: Schema, written: Schema, { schemas, warnings }: Context): Schema {
  const { not, maxContains, ...others } = schema
  const { not: refused, contains: counted } = written
  const isNot = not !== undefined && refused !== undefined && hasLostStep(refused, schemas)
  const isMost = maxContains !== undefined && counted !== undefined && hasLostStep(counted, schemas)
  const leaveOut = (keyword: string, part: string) =>
    warnings.add(
      `[asphodelos] a multipleOf in '${part}' is one that TypeBox cannot check; the '${keyword}' is left out`,
    )
  if (isNot) leaveOut('not', 'not')
  if (isMost) leaveOut('maxContains', 'contains')
  if (!isNot && !isMost) return schema
  return {
    ...others,
    ...(isNot || not === undefined ? {} : { not }),
    ...(isMost || maxContains === undefined ? {} : { maxContains }),
  }
}

type Schemas = { readonly [name: string]: Schema }
type Context = {
  readonly takes: Takes
  readonly schemas: Schemas
  readonly warnings: Set<string>
}

/** A schema in keywords that the generators read, where those in it already are. */
function plain(schema: unknown, written: unknown, context: Context) {
  if (typeof schema === 'boolean') return schema ? {} : { enum: [] }
  if (!isRecord(schema)) return schema
  // A `not` that is `false` refuses nothing. The generators read no other keyword beside a `not`.
  const { not, ...others }: Schema = schema
  const read = withLiterals(not?.enum?.length === 0 ? others : schema, context)
  return isRecord(written) ? withoutLostSteps(read, written, context) : read
}

/**
 * `openAPI` with every schema written in keywords that the generators read. They would take a schema
 * that is `false` for one that is not there. OpenAPI 3.1 has it as one that no value fits, which is
 * an `enum` without a member, and `true` as one that any value does.
 */
export function withPlainSchemas(openAPI: OpenAPI): OpenAPI {
  const warnings = new Set<string>()
  const schemas = openAPI.components?.schemas ?? {}
  const context = { takes: takesAmong(schemas), schemas, warnings }
  const document = eachSchema(openAPI, (schema, written) => plain(schema, written, context))
  for (const warning of warnings) console.warn(warning)
  return document
}
