import { commonOpts, errorCallback, normalizeBounds, options } from '../../../helper/typebox.js'
import type { Schema } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { readsTextItself } from '../index.js'
import type { TypeboxCtx } from '../index.js'
import { orLater } from './union.js'

export function number(schema: Schema, context: TypeboxCtx = {}) {
  const bounds = normalizeBounds(schema)
  const opts = options([
    ['format', schema.format],
    ['minimum', bounds.minimum],
    ['maximum', bounds.maximum],
    ['exclusiveMinimum', bounds.exclusiveMinimum],
    ['exclusiveMaximum', bounds.exclusiveMaximum],
    ['multipleOf', schema.multipleOf],
    ...filterDefined([errorCallback(schema, 'number')]),
    ...commonOpts(schema),
  ])
  return orLater(schema, context, (inner) => {
    const isText = schema.format === 'numeric' || readsTextItself(inner)
    return `${isText ? 't.Numeric' : 't.Number'}(${opts})`
  })
}
