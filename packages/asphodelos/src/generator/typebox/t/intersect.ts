import { commonOpts, errorCallback, options } from '../../../helper/typebox.js'
import type { Schema } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { typebox } from '../index.js'

/**
 * The members of an `allOf` as one intersection. The document's own pass (`applyTogether`) has
 * written as one schema what TypeBox does not intersect: scalars, arrays and keywords alone. It says
 * with an `elysiaMeta` where Elysia must not close the objects: it leaves a schema that has one as
 * it is, whatever that says.
 */
export function intersect(schemas: readonly Schema[], parent?: Schema) {
  if (schemas.length === 0) return 't.Unknown()'
  if (schemas.length === 1 && schemas[0]) return typebox(schemas[0])
  const opts = parent
    ? options([
        ['elysiaMeta', parent.elysiaMeta],
        ...filterDefined([errorCallback(parent, 'composition')]),
        ...commonOpts(parent),
      ])
    : ''
  return opts
    ? `t.Intersect([${schemas.map((s) => typebox(s)).join(',')}],${opts})`
    : `t.Intersect([${schemas.map((s) => typebox(s)).join(',')}])`
}
