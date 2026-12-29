import { commonOpts, errorCallback, options, raw, transformWrap } from '../../../helper/typebox.js'
import type { Schema } from '../../../openapi/index.js'
import { filterDefined } from '../../../utils/index.js'
import { isFormMedia, typebox } from '../index.js'
import type { TypeboxCtx } from '../index.js'

function pickObjectFactory(context: TypeboxCtx) {
  if (context.elysiaKind === 'object-string' || context.elysiaKind === 'json-string') {
    return 'ObjectString'
  }
  if (context.elysiaKind === 'cookie') return 'Cookie'
  if (context.mediaType === 'multipart/form-data') return 'Form'
  return 'Object'
}

/**
 * The context of a property. The properties of a parameter container and of a form body arrive as
 * text, so each is marked `text` and keeps the location it is read from; an object nested in one
 * of those is a single JSON document, whose own properties carry their types and are left alone.
 */
function childCtxFor(parentCtx: TypeboxCtx, propSchema: Schema, key?: string): TypeboxCtx {
  const media: TypeboxCtx = {
    ...(parentCtx.mediaType ? { mediaType: parentCtx.mediaType } : {}),
    ...(parentCtx.text === true || parentCtx.isJsonPart ? { isJsonPart: true } : {}),
  }
  if (parentCtx.text === true) return media
  const location = parentCtx.parameterLocation
  if (location === undefined && !isFormMedia(parentCtx)) return media
  const text: TypeboxCtx = {
    ...media,
    text: true,
    ...(location === undefined ? {} : { parameterLocation: location }),
  }
  if (key !== undefined && parentCtx.jsonProperties?.includes(key)) {
    return { ...text, elysiaKind: 'json-string' }
  }
  const delimiter = key === undefined ? undefined : parentCtx.delimitedProperties?.[key]
  if (delimiter !== undefined) return { ...text, delimiter }
  if (location === 'query' && propSchema.type === 'object') {
    return { ...text, elysiaKind: 'object-string' }
  }
  return text
}

/** The context of an additional property. */
function restCtxFor(parentCtx: TypeboxCtx, additional: Schema): TypeboxCtx {
  return { ...childCtxFor(parentCtx, additional), isRest: true }
}

/**
 * A schema that is said of an object. One without a type is read as that of an object, with the names
 * that it requires, as the generators read no keyword without a type.
 */
function ofObject(schema: Schema): Schema {
  const { oneOf, anyOf, allOf, properties = {}, required = [] } = schema
  if (schema.$ref !== undefined || schema.not || schema.enum || 'const' in schema) return schema
  if (oneOf) return { ...schema, oneOf: oneOf.map(ofObject) }
  if (anyOf) return { ...schema, anyOf: anyOf.map(ofObject) }
  if (allOf) return { ...schema, allOf: allOf.map(ofObject) }
  if (schema.type !== undefined) return schema
  const missing = required.filter((name) => !Object.hasOwn(properties, name))
  const names = Object.fromEntries(missing.map((name): [string, Schema] => [name, {}]))
  return { ...schema, type: 'object', properties: { ...properties, ...names } }
}

// Any value but none. Elysia fills in `undefined` for a property that is not there, and TypeBox takes
// that for a `t.Unknown`. The options keep Elysia from reading the `not` as a list, which throws, and
// the default is for the value that it shows as `expected` in an error.
const PRESENT = 't.Not(t.Undefined(),{someOf:[],elysiaMeta:"Not",default:undefined})'

export function object(schema: Schema, context: TypeboxCtx = {}) {
  const properties = schema.properties ?? {}
  const required = new Set(schema.required)
  const propEntries = Object.entries(properties).map(([key, propSchema]) => {
    const isRequired = required.has(key)
    const written = typebox(propSchema, childCtxFor(context, propSchema, key))
    const inner = isRequired && written === 't.Unknown()' ? PRESENT : written
    const isReadOnly = propSchema.readOnly === true
    const wrapped = isReadOnly
      ? isRequired
        ? `t.Readonly(${inner})`
        : `t.ReadonlyOptional(${inner})`
      : isRequired
        ? inner
        : `t.Optional(${inner})`
    return `${JSON.stringify(key)}:${wrapped}`
  })

  const additional = schema.additionalProperties
  if (Object.keys(properties).length === 0 && typeof additional === 'object') {
    const additionalCtx = restCtxFor(context, additional)
    const valueExpr = typebox(additional, additionalCtx)
    const opts = options([
      ['minProperties', schema.minProperties],
      ['maxProperties', schema.maxProperties],
      ...filterDefined([errorCallback(schema, 'object')]),
      ...commonOpts(schema),
    ])
    const recordExpr = opts
      ? `t.Record(t.String(),${valueExpr},${opts})`
      : `t.Record(t.String(),${valueExpr})`
    return transformWrap(recordExpr, schema, (one) => typebox(ofObject(one), additionalCtx))
  }

  // What is said of any other property types every other key. Where nothing is, Elysia removes them,
  // so an object that allows them says it: with `true`, or as it says nothing of any property.
  const { unevaluatedProperties: unevaluated = true } = schema
  const isOpen = additional === true || (propEntries.length === 0 && unevaluated === true)
  const other = typeof additional === 'object' ? additional : {}
  const additionalOption =
    additional === false
      ? false
      : typeof additional === 'object' || isOpen
        ? raw(typebox(other, restCtxFor(context, other)))
        : undefined
  const factory = pickObjectFactory(context)
  // Elysia's `t.Form` has the default `{}`, which is for the body: a field that was not sent stays
  // out, as `default: undefined` says.
  const isField = context.text === true || context.isJsonPart === true
  const opts = options([
    ['minProperties', schema.minProperties],
    ['maxProperties', schema.maxProperties],
    ['additionalProperties', additionalOption],
    ...filterDefined([errorCallback(schema, 'object')]),
    ...commonOpts(schema),
    ...(factory === 'Form' && isField && schema.default === undefined
      ? [['default', raw('undefined')] as const]
      : []),
  ])
  const body = `{${propEntries.join(',')}}`
  const objectExpr = opts ? `t.${factory}(${body},${opts})` : `t.${factory}(${body})`
  const subCtx: TypeboxCtx = context.mediaType ? { mediaType: context.mediaType } : {}
  return transformWrap(objectExpr, schema, (one) => typebox(ofObject(one), subCtx))
}
