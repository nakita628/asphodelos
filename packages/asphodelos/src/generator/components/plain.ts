import { isRecord } from '../../guard/index.js'
import type { OpenAPI, Schema } from '../../openapi/index.js'
import { isOpen, patternsFor } from './join.js'
import { withoutNotes } from './together.js'
import { eachSchema } from './walk.js'

/** An object whose patterns are said of the declared properties that they match, too. */
function withPatterns(object: Schema): Schema {
  const properties = object.properties ?? {}
  const entries = Object.entries(properties).flatMap(([name, property]) => {
    // What the property says of itself holds, and its own keyword comes first where two differ.
    const said = patternsFor(name, object).map(withoutNotes)
    const others = said.filter((one) => !isOpen(one))
    return others.length > 0 ? [[name, { allOf: [property, ...others] }] as const] : []
  })
  if (entries.length === 0) return object
  return { ...object, properties: { ...properties, ...Object.fromEntries(entries) } }
}

/** A schema in keywords that the generators read, where those in it already are. */
function plain(schema: unknown) {
  if (typeof schema === 'boolean') return schema ? {} : { enum: [] }
  if (!isRecord(schema)) return schema
  // A `not` that is `false` refuses nothing. The generators read no other keyword beside a `not`.
  const { not, ...others }: Schema = schema
  return withPatterns(not?.enum?.length === 0 ? others : schema)
}

/**
 * `openAPI` with every schema written in keywords that the generators read. They would take a schema
 * that is `false` for one that is not there. OpenAPI 3.1 has it as one that no value fits, which is
 * an `enum` without a member, and `true` as one that any value does.
 */
export function withPlainSchemas(openAPI: OpenAPI): OpenAPI {
  return eachSchema(openAPI, plain)
}
