import type { TypeboxCtx } from '../generator/typebox/index.js'
import { isMediaWithSchema, isReference, isSchemaArray, isTypeArray } from '../guard/index.js'
import type {
  Components,
  Operation,
  Parameter,
  Reference,
  RequestBody,
  Responses,
  Schema,
  Type,
} from '../openapi/index.js'
import { VENDOR_EXT_KEYS } from '../openapi/vendor-ext.js'
import { filterDefined, pascalCase } from '../utils/index.js'

function pickVendorExtensions(source: { readonly [k: string]: unknown } | undefined): {
  readonly [K in (typeof VENDOR_EXT_KEYS)[number]]?: string
} {
  if (!source) return {}
  const picked: { [K in (typeof VENDOR_EXT_KEYS)[number]]?: string } = {}
  for (const key of VENDOR_EXT_KEYS) {
    const value = source[key]
    if (typeof value === 'string') picked[key] = value
  }
  return picked
}

/**
 * Whether OpenAPI tells consumers to ignore this parameter definition: a header named `Accept`,
 * `Content-Type` or `Authorization` (case-insensitively), which the media types and the security
 * schemes describe instead.
 */
export function isIgnoredParameter(p: { readonly in?: string; readonly name?: string }) {
  return (
    p.in === 'header' &&
    typeof p.name === 'string' &&
    ['accept', 'content-type', 'authorization'].includes(p.name.toLowerCase())
  )
}

/** A media type without its parameters, in lower case: `application/json; charset=utf-8` → `application/json`. */
function mediaEssence(type: string) {
  return (type.split(';')[0] ?? '').trim().toLowerCase()
}

type Content =
  | { readonly [k: string]: { readonly schema?: Schema; readonly $ref?: string } | undefined }
  | undefined

// What a string is written as that stands for bytes.
const BYTES: ReadonlySet<string | undefined> = new Set(['binary', 'byte'])

/** Whether a schema or a part of it stands for bytes, so that what a handler has may be no text. */
function isBytes(schema: Schema, components?: Components, seen: readonly Schema[] = []): boolean {
  const { format, contentEncoding, contentMediaType, oneOf = [], anyOf = [], allOf = [] } = schema
  if (seen.includes(schema)) return false
  if (BYTES.has(format) || contentEncoding !== undefined || contentMediaType !== undefined) {
    return true
  }
  const target = components?.schemas?.[refSchemaName(schema) ?? '']
  const parts = [target ? [target] : [], oneOf, anyOf, allOf].flat()
  return parts.some((part) => isBytes(part, components, [...seen, schema]))
}

/**
 * The JSON media types of a content map, best first: `application/json`, then any structured
 * `+json` suffix (`application/problem+json`, `application/vnd.api+json`). A range that names no type
 * (`*\/*`) is one where it is alone, as its schema is that of the value then. A key is compared
 * without its parameters, so `application/json; charset=utf-8` still ranks as `application/json`.
 */
function jsonMediaTypes(content: Content, components?: Components) {
  const types = Object.keys(content ?? {})
  const isAlone = types.every((type) => /^(?:\*|application)\/\*$/u.test(mediaEssence(type)))
  const ranges = types.filter((type) => {
    const schema = content?.[type]?.schema
    return schema && !isBytes(schema, components)
  })
  return [
    ...types.filter((type) => mediaEssence(type) === 'application/json'),
    ...types.filter((type) => /^application\/[\w.-]+\+json$/u.test(mediaEssence(type))),
    ...(isAlone ? ranges : []),
  ]
}

/** The best JSON media type of a content map; see `jsonMediaTypes` for the order. */
export function jsonMediaType(content: Content, components?: Components) {
  return jsonMediaTypes(content, components)[0]
}

/**
 * The schema of a response's JSON content: that of the best JSON media type that declares one. A
 * response declared only as a `+json` subtype carries JSON as much as `application/json` does.
 */
function jsonResponseSchema(content: Content, components?: Components) {
  for (const mediaType of jsonMediaTypes(content, components)) {
    const schema = content?.[mediaType]?.schema
    if (schema) return schema
  }
  return undefined
}

/** What tells how the content of a response is read: the components, and whether it is ever sent. */
type Reading = { readonly components?: Components | undefined; readonly isBodiless?: boolean }

/** Whether an answer never has a body, so that a handler may return nothing for the content it has. */
export function isBodiless(method: string, status: string) {
  return method === 'head' || /^(?:1\d\d|204|205|304)$/u.test(status)
}

/**
 * The schema of what a handler returns for a response, `undefined` for one without content: that of
 * its JSON, or the string that it is where all of its content is such a text. For what is left, a file,
 * XML or JSON without a schema, it is `{}`, as the document does not tell what a handler has of it.
 */
export function responseSchema(
  content: Content,
  { components, isBodiless: isUnsent = false }: Reading = {},
): Schema | undefined {
  const entries = Object.entries(content ?? {})
  const [first] = entries
  if (!first) return undefined
  if (isUnsent) return {}
  const texts = entries.flatMap(([type, media]) => {
    const isText = /^text\/(?!event-stream$)/u.test(mediaEssence(type))
    const schema = media?.schema
    return isText && schema?.type === 'string' && !isBytes(schema) ? [schema] : []
  })
  const versions = new Set(texts.map((text) => JSON.stringify(text)))
  const text = texts.length === entries.length && versions.size === 1 ? texts[0] : undefined
  return jsonResponseSchema(content, components) ?? text ?? {}
}

const BODY_MEDIA_PRIORITY = [
  'application/json',
  'multipart/form-data',
  'application/x-www-form-urlencoded',
  'application/octet-stream',
] as const

/**
 * The entry of a request body that is read, with its media type: the best of those that declare a
 * schema. A key is compared without its parameters. The plain `application/json` goes before
 * `application/json; charset=utf-8`, and without it a body can be either of two versions,
 * `application/json;version=1` and `application/json;version=2`.
 */
export function pickBodyMedia(
  content:
    | {
        readonly [k: string]: { readonly schema?: Schema; readonly $ref?: string } | undefined
      }
    | undefined,
) {
  for (const mediaType of BODY_MEDIA_PRIORITY) {
    const keys = Object.keys(content ?? {}).filter((key) => mediaEssence(key) === mediaType)
    const written = keys.flatMap((key) => content?.[key] ?? []).filter(({ schema }) => schema)
    const plain = content?.[mediaType]
    const media = plain?.schema ? plain : written[0]
    if (!media?.schema) continue
    const versions = new Map(written.map(({ schema }) => [JSON.stringify(schema), schema]))
    const anyOf = filterDefined([...versions.values()])
    const schema = media === plain || anyOf.length < 2 ? media.schema : { anyOf }
    return { mediaType, media, schema }
  }
  return undefined
}

/** The schema of the JSON content of a request body. */
export function jsonSchema(content: Parameters<typeof pickBodyMedia>[0]) {
  const picked = pickBodyMedia(content)
  return picked?.mediaType === 'application/json' ? picked.schema : undefined
}

/** What the constants of the components end in, by their section. */
export const SUFFIXES = {
  schemas: 'Schema',
  responses: 'ResponseSchema',
  parameters: 'ParamsSchema',
  requestBodies: 'RequestBodySchema',
  headers: 'HeaderSchema',
  mediaTypes: 'MediaTypeSchema',
} as const

const SECTIONS = [
  'schemas',
  'responses',
  'parameters',
  'requestBodies',
  'headers',
  'mediaTypes',
] as const

/** The constants that the components of a document are exported as, all of them in a single file. */
export function constantsOf(components: Components) {
  return SECTIONS.flatMap((section) =>
    Object.keys(components[section] ?? {}).map((name) => `${pascalCase(name)}${SUFFIXES[section]}`),
  )
}

/** The name of the component a schema refers to, `null` when it refers to none. */
export function refSchemaName(s: Schema | undefined) {
  if (!s?.$ref) return null
  const m = /^#\/components\/schemas\/([^/]+)$/u.exec(s.$ref)
  return m?.[1] ? decodeURIComponent(m[1]) : null
}

/**
 * The component a body or a response is, when the schema is nothing but a reference to it. A
 * nullable reference is not: it also accepts `null`, so it is generated inline, around the
 * component.
 */
function wholeRefName(s: Schema | undefined) {
  return s?.nullable === true ? null : refSchemaName(s)
}

/**
 * The schema and media type of the request body, and how the body is read. A body that is a
 * component is referenced by name — except a form body, whose fields arrive as text: the
 * component is written for typed values, so the form takes a copy of its schema inlined and read
 * from text, and the component stays as it is for the JSON bodies that share it.
 */
/** A component schema is an object, which its users read as a whole rather than from text. */
function isObjectLike(schema: Schema) {
  return (
    schema.type === 'object' ||
    schema.properties !== undefined ||
    schema.additionalProperties !== undefined
  )
}

/**
 * A schema that arrives as text, with every `$ref` to a component that is not an object replaced
 * by a copy of the component: the component is written for a typed value, and the copy is read
 * from text where it is used. Arrays, combinators and chains of references are followed; an object
 * component stays a reference.
 *
 * @internal
 */
export function inlineScalarRefs(
  schema: Schema,
  components: Components | undefined,
  depth = 0,
): Schema {
  if (depth > 16) return schema
  const name = refSchemaName(schema)
  const target = name ? components?.schemas?.[name] : undefined
  if (target && !isObjectLike(target)) {
    const { $ref: _ref, ...site } = schema
    return inlineScalarRefs({ ...target, ...site }, components, depth + 1)
  }
  if (target) return schema
  const items = schema.items
  return {
    ...schema,
    ...(items && !isSchemaArray(items)
      ? { items: inlineScalarRefs(items, components, depth + 1) }
      : {}),
    ...(schema.oneOf
      ? { oneOf: schema.oneOf.map((s) => inlineScalarRefs(s, components, depth + 1)) }
      : {}),
    ...(schema.anyOf
      ? { anyOf: schema.anyOf.map((s) => inlineScalarRefs(s, components, depth + 1)) }
      : {}),
    ...(schema.allOf
      ? { allOf: schema.allOf.map((s) => inlineScalarRefs(s, components, depth + 1)) }
      : {}),
  }
}

/** Each property of an object read from text, its scalar references inlined. */
function inlinePropertyRefs(schema: Schema, components: Components | undefined): Schema {
  if (!components || !schema.properties) return schema
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(schema.properties).map(([key, value]) => [
        key,
        inlineScalarRefs(value, components),
      ]),
    ),
  }
}

/** A schema with what it is made of: its component, the members of an `allOf`, the branches of a union. */
function piecesOf(
  schema: Schema,
  components: Components | undefined,
  seen = new Set<Schema>(),
): readonly Schema[] {
  if (seen.has(schema)) return []
  seen.add(schema)
  const target = components?.schemas?.[refSchemaName(schema) ?? '']
  const { allOf = [], oneOf = [], anyOf = [] } = schema
  const inner = [target ?? [], allOf, oneOf, anyOf].flat()
  return [schema, ...inner.flatMap((one) => piecesOf(one, components, seen))]
}

/** Whether a default is of the type of its schema and among the members of an `enum`. */
function isFitting(
  schema: Schema,
  value: unknown,
  components: Components | undefined,
  seen: readonly Schema[] = [],
): boolean {
  if (seen.includes(schema)) return true
  const { type, enum: members, nullable, allOf = [], oneOf, anyOf } = schema
  const isIn = (one: Schema) => isFitting(one, value, components, [...seen, schema])
  const types = [type ?? []].flat()
  const isTyped = types.some((one) =>
    one === 'string' || one === 'boolean'
      ? typeof value === one
      : (one === 'null') === (value === null),
  )
  const target = components?.schemas?.[refSchemaName(schema) ?? '']
  const branches = oneOf ?? anyOf ?? []
  return (
    (types.length === 0 || isTyped || (value === null && nullable === true)) &&
    members?.some((member) => member === value) !== false &&
    [target ?? [], allOf].flat().every(isIn) &&
    (branches.length === 0 || branches.some(isIn))
  )
}

/**
 * Whether Elysia makes a body of its defaults where nothing is sent: an object that requires nothing
 * else. It fills none in where it has a choice, as for a form or for `null`, and refuses the body for
 * one that does not fit.
 */
function isMadeOfDefaults(content: RequestBody['content'], components: Components | undefined) {
  const picked = pickBodyMedia(content)
  if (!picked || picked.mediaType === 'multipart/form-data') return false
  const { allOf = [], ...own } = picked.schema
  const written: Schema = allOf.length === 1 ? { ...allOf[0], ...own } : picked.schema
  const target = components?.schemas?.[refSchemaName(written) ?? '']
  const { properties = {}, required = [], ...said } = { ...target, ...written }
  const isChoice = [said.oneOf, said.anyOf].some((branches) => branches !== undefined)
  if (isChoice || isTypeArray(said.type) || said.nullable === true) return false
  const given = Object.entries(properties).flatMap(([name, property]) => {
    const pieces = piecesOf(property, components)
    const value = pieces.find((piece) => piece.default !== undefined)?.default
    return value === undefined ? [] : [{ name, isFit: isFitting(property, value, components) }]
  })
  const names = new Set(given.map(({ name }) => name))
  return (
    given.length > 0 &&
    given.every(({ isFit }) => isFit) &&
    required.every((name) => names.has(name))
  )
}

/** Whether a client may leave out a body, whose handler gets `undefined` then. */
export function isOptionalBody(body: RequestBody | Reference | undefined, components?: Components) {
  if (!body || isReference(body) || body.required !== false) return false
  return !isMadeOfDefaults(body.content, components)
}

export function bodyInfo(operation: Operation, components?: Components) {
  const body = operation.requestBody
  if (!body || isReference(body)) return {}
  const picked = pickBodyMedia(body.content)
  if (!picked) return {}
  const { mediaType } = picked
  const ref = wholeRefName(picked.schema)
  const isForm =
    mediaType === 'multipart/form-data' || mediaType === 'application/x-www-form-urlencoded'
  const component = ref && isForm ? components?.schemas?.[ref] : undefined
  if (ref && !component) {
    return isOptionalBody(body, components) ? { inline: picked.schema } : { ref }
  }
  const schema = isForm ? inlinePropertyRefs(component ?? picked.schema, components) : picked.schema
  const mediaExt = isReference(picked.media) ? {} : pickVendorExtensions(picked.media)
  const bodyExt = pickVendorExtensions(body)
  const schemaExt = pickVendorExtensions(schema)
  const inline: Schema = {
    ...mediaExt,
    ...bodyExt,
    ...schema,
    ...schemaExt,
  }
  if (mediaType === 'application/json') return { inline }
  return { inline, context: { mediaType } }
}

export function responseInfo(response: Responses, reading: Reading = {}) {
  const schema = responseSchema(response.content, reading)
  // Where no value fits there is none to answer with.
  if (!schema || schema.enum?.length === 0) return { void: true }
  const ref = wholeRefName(schema)
  return ref ? { ref } : { inline: schema }
}

export function makeParamsSchema(
  params: readonly (Parameter | Reference)[],
  where: 'path' | 'query' | 'header' | 'cookie',
  components?: Components,
): { schema: Schema; context?: TypeboxCtx } | undefined {
  const filtered = params.filter((p): p is Parameter => !isReference(p) && p.in === where)
  if (filtered.length === 0) return undefined
  // A parameter declares its schema directly, or under `content` as one document of a media
  // type; the document's schema is the parameter's, and a JSON document is read as one.
  const withSchema = filtered.flatMap((p) => {
    if (p.schema) return [{ p, schema: inlineScalarRefs(p.schema, components), json: false }]
    const content = contentSchema(p)
    if (!content) return []
    const json = content.mediaType === 'application/json'
    return [
      { p, schema: json ? content.schema : inlineScalarRefs(content.schema, components), json },
    ]
  })
  if (withSchema.length === 0) return undefined
  // A header name is case-insensitive on the wire and Elysia hands every header over in lower
  // case, so a header declared as `X-Request-Id` is keyed `x-request-id`: the spelling that
  // reaches the handler.
  const keyOf = (p: Parameter) => (where === 'header' ? p.name.toLowerCase() : p.name)
  const properties = Object.fromEntries(withSchema.map(({ p, schema }) => [keyOf(p), schema]))
  const required = withSchema.filter(({ p }) => p.required).map(({ p }) => keyOf(p))
  const jsonProperties = withSchema.filter(({ json }) => json).map(({ p }) => keyOf(p))
  // `pipeDelimited` and `spaceDelimited` join the elements of an array with `|` or a space.
  const delimitedProperties = Object.fromEntries(
    withSchema.flatMap(({ p, schema }) => {
      const isArray = schema.type === 'array' || schema.items !== undefined
      if (!isArray || (p.style !== 'pipeDelimited' && p.style !== 'spaceDelimited')) return []
      return [[keyOf(p), p.style === 'pipeDelimited' ? '|' : ' '] as const]
    }),
  )
  // First parameter to declare a given extension wins; the parameter's own value takes
  // precedence over the one on its schema.
  const hoisted: { [K in (typeof VENDOR_EXT_KEYS)[number]]?: string } = {}
  for (const { p, schema: paramSchema } of withSchema) {
    const fromParam = pickVendorExtensions(p)
    const fromSchema = pickVendorExtensions(paramSchema)
    for (const key of VENDOR_EXT_KEYS) {
      if (hoisted[key] !== undefined) continue
      const value = fromParam[key] ?? fromSchema[key]
      if (value !== undefined) hoisted[key] = value
    }
  }
  const schema: Schema = {
    type: 'object' as const,
    properties,
    ...(required.length > 0 ? { required } : {}),
    ...hoisted,
  }
  const context: TypeboxCtx = {
    parameterLocation: where,
    ...(where === 'cookie' ? { elysiaKind: 'cookie' } : {}),
    ...(jsonProperties.length > 0 ? { jsonProperties } : {}),
    ...(Object.keys(delimitedProperties).length > 0 ? { delimitedProperties } : {}),
  }
  return { schema, context }
}

/**
 * The type a schema is read as: the first it names besides `null`, or without one the type that
 * its keywords are about.
 */
export function schemaType(schema: Schema): Type | undefined {
  const { type, properties, additionalProperties, items, prefixItems } = schema
  if (isTypeArray(type)) return type.find((kind) => kind !== 'null') ?? type[0]
  // A `type` left empty in YAML names none.
  if (typeof type === 'string') return type
  if (properties !== undefined || additionalProperties !== undefined) return 'object'
  return items === undefined && prefixItems === undefined ? undefined : 'array'
}

/** A list whose first elements have a schema each. */
export type Places = {
  readonly first: readonly Schema[]
  /** What any other element is, `undefined` where there is none. */
  readonly rest: Schema | undefined
  readonly least: number
  readonly most: number | undefined
  /** Whether it is a `t.Tuple`: just one element for each of the `first`, and no other check. */
  readonly isTuple: boolean
}

/**
 * How long a list is whose first elements have a schema each, `undefined` for any other. One that says
 * nothing of its length and of other elements has one for each, as the tools that write such a schema
 * mean a tuple. Of a longer one Elysia removes the others, as it does with the keys that an object does
 * not declare.
 */
export function placesOf(schema: Schema): Places | undefined {
  const { prefixItems, items, unevaluatedItems, minItems, maxItems } = schema
  const isListed = isSchemaArray(items)
  const first = prefixItems ?? (isListed ? items : undefined)
  const said = isListed ? undefined : items
  const unsaid = typeof unevaluatedItems === 'object' ? unevaluatedItems : undefined
  const other = said ?? unsaid
  if (!first || (first.length === 0 && other)) return undefined
  const isAlone = 'additionalItems' in schema && schema.additionalItems === false
  const isEnded = !said && (unevaluatedItems === false || (isListed && isAlone))
  const isClosed = isEnded || other?.enum?.length === 0 || (maxItems ?? Infinity) <= first.length
  const isUnsaid = other === undefined && maxItems === undefined && !isEnded
  const most = isClosed ? Math.min(maxItems ?? first.length, first.length) : maxItems
  const least = minItems ?? (isUnsaid ? first.length : 0)
  const isFixed = least === first.length && (isUnsaid || most === first.length)
  return {
    first,
    rest: isClosed ? undefined : (other ?? {}),
    least,
    most,
    isTuple: isFixed && !schema.uniqueItems && !schema.contains,
  }
}

/** Whether a list is read by the places of its elements, in a transform, and is no `t.Tuple`. */
export function isReadByPlace(schema: Schema) {
  return placesOf(schema)?.isTuple === false
}

/** The one document a parameter declares under `content`, with its media type. */
function contentSchema(p: Parameter): { mediaType: string; schema: Schema } | undefined {
  for (const [mediaType, media] of Object.entries(p.content ?? {})) {
    if (isMediaWithSchema(media)) return { mediaType, schema: media.schema }
  }
  return undefined
}

/** The schema a parameter declares, directly or as the one document under `content`. */
export function parameterSchema(p: Parameter): Schema | undefined {
  return p.schema ?? contentSchema(p)?.schema
}

export function collectSchemaRefs(schema: Schema, acc = new Set<string>()) {
  if (schema.properties) {
    for (const v of Object.values(schema.properties)) {
      collectSchemaRefs(v, acc)
    }
  }
  if (schema.items) {
    const items = schema.items
    if (isSchemaArray(items)) {
      for (const i of items) {
        collectSchemaRefs(i, acc)
      }
    } else collectSchemaRefs(items, acc)
  }
  if (schema.prefixItems) {
    for (const i of schema.prefixItems) {
      collectSchemaRefs(i, acc)
    }
  }
  if (typeof schema.additionalProperties === 'object') {
    collectSchemaRefs(schema.additionalProperties, acc)
  }
  if (schema.$ref) {
    const m = /^#\/components\/schemas\/([^/]+)$/u.exec(schema.$ref)
    if (m?.[1]) acc.add(decodeURIComponent(m[1]))
  }
  if (schema.oneOf) {
    for (const s of schema.oneOf) {
      collectSchemaRefs(s, acc)
    }
  }
  if (schema.allOf) {
    for (const s of schema.allOf) {
      collectSchemaRefs(s, acc)
    }
  }
  if (schema.anyOf) {
    for (const s of schema.anyOf) {
      collectSchemaRefs(s, acc)
    }
  }
  if (schema.not) collectSchemaRefs(schema.not, acc)
  if (schema.patternProperties) {
    for (const v of Object.values(schema.patternProperties)) {
      collectSchemaRefs(v, acc)
    }
  }
  if (schema.propertyNames) collectSchemaRefs(schema.propertyNames, acc)
  if (schema.dependentSchemas) {
    for (const v of Object.values(schema.dependentSchemas)) {
      collectSchemaRefs(v, acc)
    }
  }
  if (schema.contains) collectSchemaRefs(schema.contains, acc)
  return acc
}

/**
 * Exported for its unit tests; nothing outside this module imports it.
 *
 * @internal
 */
export function topoSortSchemas<T extends { name: string; schema: Schema }>(
  schemas: readonly T[],
): T[] {
  const byName = new Map(schemas.map((s) => [s.name, s] as const))
  const visited = new Set<string>()
  const result: T[] = []
  const visit = (name: string, stack: Set<string>) => {
    if (visited.has(name) || stack.has(name)) return
    const def = byName.get(name)
    if (!def) return
    stack.add(name)
    for (const dep of collectSchemaRefs(def.schema)) {
      visit(dep, stack)
    }
    stack.delete(name)
    visited.add(name)
    result.push(def)
  }
  for (const { name } of schemas) {
    visit(name, new Set())
  }
  return result
}

export function sccSchemas(
  schemas: readonly { name: string; schema: Schema }[],
): readonly (readonly { name: string; schema: Schema }[])[] {
  const byName = new Map(schemas.map((s) => [s.name, s] as const))
  const refsOf = (name: string): string[] => {
    const def = byName.get(name)
    if (!def) return []
    return [...collectSchemaRefs(def.schema)].filter((ref) => byName.has(ref))
  }
  const index = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const groups: { name: string; schema: Schema }[][] = []
  const counter = { value: 0 }
  const strongconnect = (v: string) => {
    index.set(v, counter.value)
    lowlink.set(v, counter.value)
    counter.value += 1
    stack.push(v)
    onStack.add(v)
    for (const next of refsOf(v)) {
      if (!index.has(next)) {
        strongconnect(next)
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, lowlink.get(next) ?? 0))
      } else if (onStack.has(next)) {
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, index.get(next) ?? 0))
      }
    }
    if ((lowlink.get(v) ?? 0) === (index.get(v) ?? 0)) {
      const group: { name: string; schema: Schema }[] = []
      // Pop the component off the stack, down to and including its root `v`.
      for (
        let member = stack.pop();
        member !== undefined;
        member = member === v ? undefined : stack.pop()
      ) {
        onStack.delete(member)
        const def = byName.get(member)
        if (def) group.push(def)
      }
      groups.push(group)
    }
  }
  for (const { name } of schemas) {
    if (!index.has(name)) strongconnect(name)
  }
  return groups
}

const REF_SUFFIX: { readonly [k: string]: string } = {
  schemas: 'Schema',
  parameters: 'ParamsSchema',
  headers: 'HeaderSchema',
  securitySchemes: 'SecurityScheme',
  requestBodies: 'RequestBodySchema',
  responses: 'ResponseSchema',
  examples: 'Example',
  links: 'Link',
  callbacks: 'Callback',
  pathItems: 'PathItem',
  mediaTypes: 'MediaTypeSchema',
}

const REF_PATTERN = new RegExp(`^#/components/(${Object.keys(REF_SUFFIX).join('|')})/(.+)$`, 'u')

export function refIdent(ref: string): string | undefined {
  const m = REF_PATTERN.exec(ref)
  if (!m?.[1] || !m[2]) return undefined
  const suffix = REF_SUFFIX[m[1]]
  if (!suffix) return undefined
  return `${pascalCase(decodeURIComponent(m[2]))}${suffix}`
}

/** `refIdent`, or nothing for a `$ref` whose name is not valid percent-encoding. */
function decodedRefIdent(ref: string) {
  try {
    return refIdent(ref)
  } catch {
    return undefined
  }
}

function stringifiedRefEntries(
  value: unknown,
): readonly (readonly [ident: string, kind: string])[] {
  if (Array.isArray(value)) return value.flatMap(stringifiedRefEntries)
  if (typeof value !== 'object' || value === null) return []
  if (isReference(value) && value.$ref) {
    const kind = REF_PATTERN.exec(value.$ref)?.[1]
    const ident = decodedRefIdent(value.$ref)
    if (kind && ident) return [[ident, kind]]
  }
  return Object.values(value).flatMap(stringifiedRefEntries)
}

/**
 * The identifier `stringifyRefs(value)` renders each `$ref` as, keyed to the kind of component the
 * `$ref` names. The identifier's suffix cannot tell: `#/components/schemas/ErrorResponse` renders
 * as `ErrorResponseSchema`, as `#/components/responses/Error` does.
 */
export function stringifiedRefKinds(value: unknown): ReadonlyMap<string, string> {
  return new Map(stringifiedRefEntries(value))
}

function schemaRefNames(schema: Schema | undefined): readonly string[] {
  if (schema === undefined) return []
  try {
    return [...collectSchemaRefs(schema)]
  } catch {
    return []
  }
}

/**
 * The identifier `typebox` renders each `$ref` in `schemas` as, keyed to `schemas`: the only kind a
 * schema refers to. A schema whose `$ref`s cannot be decoded contributes nothing, and its
 * identifiers are classified by their suffix.
 */
export function schemaRefKinds(
  schemas: readonly (Schema | undefined)[],
): ReadonlyMap<string, string> {
  return new Map(
    schemas
      .flatMap(schemaRefNames)
      .map((name) => [`${pascalCase(name)}Schema`, 'schemas'] as const),
  )
}

export function stringifyRefs(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(stringifyRefs).join(',')}]`
  if (typeof value === 'object') {
    if (isReference(value) && value.$ref) {
      const ident = refIdent(value.$ref)
      if (ident) return ident
    }
    // A key holding `undefined` is left out, as `JSON.stringify` does: the TypeSpec emitter
    // writes an absent field (a security scheme's `description`) as `undefined`.
    const entries = Object.entries(value).flatMap(([k, v]) =>
      v === undefined ? [] : [`${JSON.stringify(k)}:${stringifyRefs(v)}`],
    )
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

export function moduleInlineSchemas<T extends { name: string; schema: Schema }>(
  inline: readonly T[],
): T[] {
  return topoSortSchemas(inline)
}

export function moduleComponentRefs(
  routes: readonly {
    readonly bodyRef?: string
    readonly responses: readonly { schema: { kind: 'ref'; name: string } | { kind: 'void' } }[]
  }[],
  inline: readonly { name: string; schema: Schema }[],
  componentNames: ReadonlySet<string>,
  componentSchemas: { readonly [k: string]: Schema } = {},
) {
  const direct = new Set<string>()
  for (const route of routes) {
    if (route.bodyRef && componentNames.has(route.bodyRef)) direct.add(route.bodyRef)
    for (const response of route.responses) {
      if (response.schema.kind === 'ref' && componentNames.has(response.schema.name)) {
        direct.add(response.schema.name)
      }
    }
  }
  for (const { schema } of inline) {
    for (const n of collectSchemaRefs(schema)) {
      if (componentNames.has(n)) direct.add(n)
    }
  }
  const closure = new Set(direct)
  const queue = [...direct]
  while (queue.length > 0) {
    const name = queue.shift()
    if (name === undefined) break
    const def = componentSchemas[name]
    if (!def) continue
    for (const dep of collectSchemaRefs(def)) {
      if (componentNames.has(dep) && !closure.has(dep)) {
        closure.add(dep)
        queue.push(dep)
      }
    }
  }
  return closure
}
