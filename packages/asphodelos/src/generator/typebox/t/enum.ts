import { isRecord } from '../../../guard/index.js'
import { commonOpts, enumErrorCallback, options, raw } from '../../../helper/typebox.js'
import type { Schema } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'

// WHY: t.UnionEnum preserves the literal-union TS type but only accepts
// string | number (numbers included — t.NumericEnum is string-keyed and breaks on
// numeric members). `null` is not a TEnumValue, so a null-bearing enum falls back
// to t.Union with a t.Null() member.
function isUnionEnumValue(v: unknown): v is string | number {
  return typeof v === 'string' || typeof v === 'number'
}

type Pairs = Parameters<typeof options>[0]

// t.Literal only accepts string | number | boolean. A composite const/enum value
// (array/object — valid JSON Schema) must become the structural literal so it
// typechecks: array → t.Tuple of element literals, object → t.Object of property
// literals and no other. `null` is t.Null(). `pairs` are the options of the schema that it is of.
export function literalSchema(value: unknown, pairs: Pairs = []): string {
  const opts = options(pairs)
  if (value === null) return `t.Null(${opts})`
  if (Array.isArray(value)) {
    const members = value.map((one) => literalSchema(one)).join(',')
    return opts ? `t.Tuple([${members}],${opts})` : `t.Tuple([${members}])`
  }
  if (isRecord(value)) {
    const properties = Object.entries(value).map(
      ([key, one]) => `${JSON.stringify(key)}:${literalSchema(one)}`,
    )
    const closed = options([['additionalProperties', false], ...pairs])
    return `t.Object({${properties.join(',')}},${closed})`
  }
  const text = JSON.stringify(value)
  return opts ? `t.Literal(${text},${opts})` : `t.Literal(${text})`
}

/** How far up a member of an `enum` is written: the scalars first, then the largest objects. */
function sizeOf(value: unknown) {
  return typeof value === 'object' && value !== null
    ? JSON.stringify(value).length
    : Number.MAX_SAFE_INTEGER
}

export function _enum(schema: Schema) {
  const values = schema.enum ?? []
  const pairs = [...filterDefined([enumErrorCallback(schema)]), ...commonOpts(schema)]
  const opts = options(pairs)
  // Elysia reads a `not`, which is what TypeBox writes this as, as a list, and throws.
  if (values.length === 0) return `t.Never({someOf:[],elysiaMeta:"Never"})`
  if (values.length === 1) return literalSchema(values[0], pairs)
  if (values.every(isUnionEnumValue)) {
    const list = JSON.stringify(values)
    // Elysia's `t.UnionEnum` puts the first member in as `default` unless told otherwise, and
    // the request validator then fills an absent optional parameter with it. A document that
    // declares no default gets `default: undefined`, which is the same key saying "none".
    const unionOpts = options([
      ...filterDefined([enumErrorCallback(schema)]),
      ...commonOpts(schema),
      ...(schema.default === undefined ? [['default', raw('undefined')] as const] : []),
    ])
    return `t.UnionEnum(${list},${unionOpts})`
  }
  // Elysia drops the keys that the first member does not have, where it fits without them, so
  // `{ mode, limit }` comes before `{ mode }`.
  const members = values
    .toSorted((one, other) => sizeOf(other) - sizeOf(one))
    .map((one) => literalSchema(one))
  return opts ? `t.Union([${members.join(',')}],${opts})` : `t.Union([${members.join(',')}])`
}
