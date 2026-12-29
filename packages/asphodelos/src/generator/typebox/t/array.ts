import { isSchemaArray } from '../../../guard/index.js'
import { placesOf } from '../../../helper/schema.js'
import type { Places } from '../../../helper/schema.js'
import { commonOpts, errorCallback, options, raw } from '../../../helper/typebox.js'
import type { Schema } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { readsTextItself, typebox } from '../index.js'
import type { TypeboxCtx } from '../index.js'

function isMultipartBinaryArray(items: Schema, context: TypeboxCtx) {
  return items.format === 'binary' && context.mediaType === 'multipart/form-data'
}

/**
 * How an array is read where it arrives as text. A parameter declared with `content` is one JSON
 * document. A form field repeats its name for each element and is a bare value when sent once,
 * which `t.Array` would refuse, and a header or a cookie holds one value, comma-separated;
 * `t.ArrayQuery` reads all of those the way Elysia reads a query array. A query array is read by
 * Elysia itself, and a JSON body carries the array.
 */
/**
 * A `pipeDelimited` or `spaceDelimited` array: one value whose elements are joined with the
 * separator, which Elysia does not split. The text — or each repetition of it, for a client that
 * repeats the name — is split, and the elements decoded against the array schema, read from text.
 */
function delimited(arrayExpr: string, separator: '|' | ' ') {
  const sep = JSON.stringify(separator)
  return `t.Transform(t.Union([t.String(),t.Array(t.String())])).Decode((v)=>Value.Decode(${arrayExpr},(Array.isArray(v)?v:[v]).flatMap((s)=>s.split(${sep})))).Encode((v)=>v.join(${sep}))`
}

function arrayFactory(context: TypeboxCtx) {
  if (context.elysiaKind === 'json-string') return 't.ArrayString'
  if (readsTextItself(context)) return 't.ArrayQuery'
  if (context.parameterLocation === 'header' || context.parameterLocation === 'cookie') {
    return 't.ArrayQuery'
  }
  return 't.Array'
}

/** The options of a list, but for what its elements are. */
function listOptions(schema: Schema, context: TypeboxCtx) {
  const contains = schema.contains ? raw(typebox(schema.contains, context)) : undefined
  return [
    ['minItems', schema.minItems],
    ['maxItems', schema.maxItems],
    ['uniqueItems', schema.uniqueItems],
    ['contains', contains],
    ['minContains', schema.minContains],
    ['maxContains', schema.maxContains],
    ...filterDefined([errorCallback(schema, 'array')]),
    ...commonOpts(schema),
  ] as const
}

/**
 * A list whose first elements have a schema each, which is not as long as those are. TypeBox has none
 * for that, and Elysia cuts a tuple to its length. So each element is read by its place in a transform,
 * from a request and for a response, whose handler may still use what it returned.
 */
function listOf(schema: Schema, { first, rest, least, most }: Places, context: TypeboxCtx) {
  const written = { ...schema, minItems: least === 0 ? undefined : least, maxItems: most }
  const opts = options([...listOptions(written, context)])
  const list = opts ? `t.Array(t.Unknown(),${opts})` : 't.Array(t.Unknown())'
  const each = first.map((one) => typebox(one, context)).join(',')
  const other = rest ? typebox(rest, context) : 't.Never()'
  const message = schema['x-prefixItems-message']
  const as = (read: 'Decode' | 'Encode', on: 'body' | 'response', value: string) => {
    const error =
      message === undefined
        ? `new ValidationError("${on}",t.Object({[at]:schema}),{[at]:one})`
        : `new Error(${JSON.stringify(message)})`
    return `(v)=>{const depSubs={first:[${each}],rest:${other}};return v.map((value,at)=>{const schema=depSubs.first.at(at)??depSubs.rest;const one=Value.Clean(schema,${value});if(!Value.Check(schema,one))throw ${error};return Value.${read}(schema,one)})}`
  }
  const decode = as('Decode', 'body', 'value')
  const encode = as('Encode', 'response', 'Value.Clone(value)')
  return `t.Transform(${list}).Decode(${decode}).Encode(${encode})`
}

export function array(schema: Schema, context: TypeboxCtx = {}) {
  const childCtx: TypeboxCtx = context.mediaType
    ? { mediaType: context.mediaType, isJsonPart: true }
    : {}
  const items = isSchemaArray(schema.items) ? undefined : schema.items
  const places = placesOf(schema)
  const factory = arrayFactory(context)
  if (places?.isTuple) {
    return `t.Tuple([${places.first.map((one) => typebox(one, childCtx)).join(',')}])`
  }
  if (places) return listOf(schema, places, childCtx)
  if (items && isMultipartBinaryArray(items, context)) {
    const filesOpts = options([
      ['type', items.contentMediaType],
      ['minItems', schema.minItems],
      ['maxItems', schema.maxItems],
      ['minSize', items.minLength],
      ['maxSize', items.maxLength],
      ...filterDefined([errorCallback(schema, 'array')]),
      ...commonOpts(schema),
    ])
    return filesOpts ? `t.Files(${filesOpts})` : 't.Files()'
  }
  const itemCtx: TypeboxCtx = context.delimiter ? { text: true, readsText: true } : childCtx
  const itemExpr = items ? typebox(items, itemCtx) : 't.Unknown()'
  const opts = options([...listOptions(schema, childCtx)])
  if (context.delimiter) {
    return delimited(
      opts ? `t.Array(${itemExpr},${opts})` : `t.Array(${itemExpr})`,
      context.delimiter,
    )
  }
  return opts ? `${factory}(${itemExpr},${opts})` : `${factory}(${itemExpr})`
}
