import { commonOpts, errorCallback, options } from '../../../helper/typebox.js'
import type { Schema } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { typebox } from '../index.js'

/**
 * The members of an `allOf` as one intersection. The document's own pass (`applyTogether`) has
 * written as one schema what TypeBox does not intersect: scalars, arrays and keywords alone.
 *
 * At the top of a body or a response Elysia closes each `t.Object` in it, which then refuses the
 * properties of the others. It leaves a schema with an `elysiaMeta` as it is, whatever that says.
 */
export function intersect(schemas: readonly Schema[], parent?: Schema) {
  if (schemas.length === 0) return 't.Unknown()'
  if (schemas.length === 1 && schemas[0]) return typebox(schemas[0])
  const opts = options([
    ['elysiaMeta', 'Intersect'],
    ...(parent ? filterDefined([errorCallback(parent, 'composition')]) : []),
    ...(parent ? commonOpts(parent) : []),
  ])
  return `t.Intersect([${schemas.map((s) => typebox(s)).join(',')}],${opts})`
}
