import { isTypeArray } from '../../guard/index.js'
import { isUnread } from '../../helper/pattern.js'
import { schemaType } from '../../helper/schema.js'
import { brand, commonOpts, errorCallback, options, readonly, wrap } from '../../helper/typebox.js'
import type { Schema, Type } from '../../openapi/index.js'
import { filterDefined } from '../../utils/index.js'
import {
  _enum,
  array,
  boolean,
  branchContext,
  integer,
  intersect,
  literalSchema,
  notType,
  nullType,
  number,
  object,
  ref,
  string,
  union,
  withoutNot,
} from './t/index.js'

export type TypeboxCtx = {
  readonly mediaType?:
    | 'multipart/form-data'
    | 'application/x-www-form-urlencoded'
    | 'application/octet-stream'
  /**
   * How Elysia reads the value: `cookie` is the cookie container, `object-string` an object read
   * from one JSON-encoded query value, `json-string` a parameter declared with
   * `content: application/json`, one JSON document.
   */
  readonly elysiaKind?: 'object-string' | 'cookie' | 'json-string'
  /** On a parameter container, where its parameters are read from; on a parameter, where it is. */
  readonly parameterLocation?: 'query' | 'path' | 'header' | 'cookie'
  /** The parameters of the container declared with `content` rather than `schema`. */
  readonly jsonProperties?: readonly string[]
  /** The array parameters of the container serialized with `pipeDelimited` / `spaceDelimited`. */
  readonly delimitedProperties?: { readonly [name: string]: '|' | ' ' }
  /** On such a parameter, the separator its elements are joined with. */
  readonly delimiter?: '|' | ' '
  /**
   * Nothing but the schema itself will read the text: the value is decoded inside a transform,
   * where Elysia's coercion of a parameter does not reach. A number or a boolean is then read
   * through `t.Numeric` / `t.BooleanString`, as in a form body.
   */
  readonly readsText?: true
  /**
   * The value arrives as text: a parameter, or a field of a form body. A number, a boolean or
   * `null` is then read from its spelling, where a JSON body would carry the value itself.
   */
  readonly text?: true
  /** The value is a part of one JSON document that arrives as text, a field of a multipart form. */
  readonly isJsonPart?: true
  /** The value is an additional property. */
  readonly isRest?: true
  /** On a branch of a union that arrives as text, the branches after it. */
  readonly later?: readonly Schema[] | undefined
}

/** Whether the value this schema describes reaches Elysia as text. */
export function isTextInput(context: TypeboxCtx) {
  return context.text === true
}

/**
 * Whether the schema describes a form body, whose every field reaches Elysia as text. A number or
 * a boolean there is read through `t.Numeric` / `t.BooleanString`, the way Elysia itself reads a
 * query or a header; a JSON body carries its own types and keeps the plain factories.
 */
export function isFormMedia(context: TypeboxCtx) {
  return (
    context.mediaType === 'multipart/form-data' ||
    context.mediaType === 'application/x-www-form-urlencoded'
  )
}

/** Whether a number or a boolean has to be read from text by the schema itself. */
export function readsTextItself(context: TypeboxCtx) {
  return isFormMedia(context) || context.readsText === true
}

/**
 * A literal of a number or a boolean, where the value arrives as text: the text of each member is
 * accepted beside the member itself and read into it, so `?level=2` reaches the handler as `2`
 * and is typed `1 | 2 | 3`. A string member needs no reading, and a value that is not text, a JSON
 * body, is left as it is.
 */
function readLiteralsFromText(expr: string, values: readonly unknown[], context: TypeboxCtx) {
  if (!isTextInput(context) || values.length === 0) return expr
  if (!values.every((v) => typeof v === 'number' || typeof v === 'boolean')) return expr
  const spelled = values.map((v) => `t.Literal(${JSON.stringify(String(v))})`)
  const asText = spelled.length === 1 ? spelled[0] : `t.Union([${spelled.join(',')}])`
  const type = values.map(String).join('|')
  return `t.Transform(t.Union([${asText},${expr}])).Decode((v):${type}=>(typeof v==='string'?JSON.parse(v):v)).Encode((v)=>v)`
}

/** `schema` as one of the types it lists; `null` among them goes around the union of those. */
function ofType(schema: Schema, type: Type): Schema {
  return { ...schema, type, nullable: undefined }
}

export function typebox(schema: Schema, context: TypeboxCtx = {}): string {
  const enabled = schema['x-readonly'] === true
  const rawTransform = schema['x-transform']
  if (typeof rawTransform === 'string' && rawTransform.length > 0) {
    return readonly(wrap(brand(rawTransform, schema), schema, context), enabled)
  }
  // A reference keeps its own `nullable`: `{ $ref, nullable: true }` also accepts `null`. Where
  // the value arrives as text, a scalar component is already copied in place (`inlineScalarRefs`),
  // so the reference left here is an object, which never reads the word `null`.
  if (schema.$ref) return wrap(ref(schema), schema, context)
  if (schema.allOf) {
    const read = isTextInput(context) ? withoutNot(schema) : undefined
    if (read) return typebox(read, context)
    return readonly(wrap(intersect(schema.allOf, schema), schema, context), enabled)
  }
  if (schema.oneOf) {
    return readonly(wrap(union(schema.oneOf, schema, context), schema, context), enabled)
  }
  if (schema.anyOf) {
    return readonly(wrap(union(schema.anyOf, schema, context), schema, context), enabled)
  }
  if (schema.not) {
    // Without a pattern the inner schema takes more, and its `not` refuses as much more.
    if (isUnread(schema.not)) {
      console.warn(
        `[asphodelos] a pattern in 'not' is no regular expression of JavaScript; the 'not' is left out`,
      )
      return typebox({ ...schema, not: undefined }, context)
    }
    return readonly(wrap(notType(schema.not, schema, context), schema, context), enabled)
  }
  if (schema.enum) {
    const literal = readLiteralsFromText(_enum(schema), schema.enum, context)
    return readonly(wrap(brand(literal, schema), schema, context), enabled)
  }
  if (schema.const !== undefined) {
    const opts = options([
      ...filterDefined([errorCallback(schema, 'composition')]),
      ...commonOpts(schema),
    ])
    // t.Literal only accepts string | number | boolean; `const: null` is t.Null()
    // and a composite const (array/object) is the structural literal.
    const optsPart = opts ? `,${opts}` : ''
    const literal =
      schema.const === null
        ? `t.Null(${opts})`
        : typeof schema.const === 'object'
          ? literalSchema(schema.const)
          : `t.Literal(${JSON.stringify(schema.const)}${optsPart})`
    const read = readLiteralsFromText(literal, [schema.const], context)
    return readonly(wrap(brand(read, schema), schema, context), enabled)
  }
  // `type: [integer, string]` is a union of the types it lists, each read with the constraints
  // that apply to it; `null` among them is added by `wrap`, as it is for a single type.
  const listed = isTypeArray(schema.type) ? schema.type.filter((kind) => kind !== 'null') : []
  if (listed.length > 1) {
    const members = listed.map((kind) => ofType(schema, kind))
    const branches = members.map((member, index) =>
      typebox(member, branchContext(context, members.slice(index + 1))),
    )
    return readonly(wrap(`t.Union([${branches.join(',')}])`, schema, context), enabled)
  }
  // Bound to a const so TypeScript can see the switch below is exhaustive over `Type`.
  const primary = schemaType(schema)
  switch (primary) {
    case 'string':
      return readonly(wrap(brand(string(schema, context), schema), schema, context), enabled)
    case 'integer':
      return readonly(wrap(brand(integer(schema, context), schema), schema, context), enabled)
    case 'number':
      return readonly(wrap(brand(number(schema, context), schema), schema, context), enabled)
    case 'boolean':
      return readonly(wrap(brand(boolean(schema, context), schema), schema, context), enabled)
    case 'array':
      return readonly(wrap(array(schema, context), schema, context), enabled)
    case 'object':
      return readonly(wrap(object(schema, context), schema, context), enabled)
    case 'null':
      return nullType()
    // `date` never arrives from a parsed document — OpenAPI spells dates as
    // `type: 'string', format: 'date'`, which the `string` arm handles — and `undefined` is a
    // schema with no type at all. Both are named rather than folded into a `default`, so that
    // adding a member to `Type` is a lint error here instead of silent `t.Unknown()`.
    case 'date':
    case undefined:
      return 't.Unknown()'
    default:
      return 't.Unknown()'
  }
}
