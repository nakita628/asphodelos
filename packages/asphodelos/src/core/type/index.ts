import path from 'node:path'

import { Effect } from 'effect'

import { emit } from '../../emit/index.js'
import {
  isMediaWithSchema,
  isRecord,
  isSchemaArray,
  isStringRef,
  isTypeArray,
} from '../../guard/index.js'
import { HTTP_METHODS } from '../../helper/index.js'
import { elysiaRouted, expandStatusRanges } from '../../helper/openapi.js'
import { elysiaPath, renameOperationParams, routedPaths } from '../../helper/path-params.js'
import {
  collectSchemaRefs,
  isIgnoredParameter,
  jsonResponseSchema,
  parameterSchema,
  refSchemaName,
  schemaType,
} from '../../helper/schema.js'
import type {
  Media,
  OpenAPI,
  Operation,
  Parameter,
  Reference,
  RequestBody,
  Responses,
  Schema,
} from '../../openapi/index.js'
import { isReservedWord, pascalCase } from '../../utils/index.js'

function primitiveTypeToTs(type: string) {
  if (type === 'string') return 'string'
  if (type === 'number' || type === 'integer') return 'number'
  if (type === 'boolean') return 'boolean'
  if (type === 'null') return 'null'
  return 'unknown'
}

// What a type is not called here besides the reserved words: a type or an operator of TypeScript,
// or what the file itself is written with.
const TAKEN = new Set([
  'any',
  'bigint',
  'boolean',
  'never',
  'number',
  'object',
  'string',
  'symbol',
  'undefined',
  'unknown',
  'infer',
  'intrinsic',
  'keyof',
  'readonly',
  'unique',
  'App',
  'ArrayBuffer',
  'Blob',
  'Elysia',
  'File',
  'Record',
])

/** The alias a component is declared under. No other alias ends in the `$` a taken name gets. */
function tsName(name: string) {
  const alias = /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ? name : pascalCase(name)
  return isReservedWord(alias) || TAKEN.has(alias) ? `${alias}$` : alias
}

function literalToTs(v: unknown) {
  if (v === null) return 'null'
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

function isNullable(s: Schema) {
  if (s.nullable === true) return true
  if (Array.isArray(s.type)) return s.type.some((kind) => kind === 'null')
  return false
}

/** What the type of a schema is put together with, where nothing holds it together. */
function operatorOf(schema: Schema) {
  if (schema.$ref !== undefined || isNullable(schema)) return undefined
  const choices = [schema.enum, schema.oneOf, schema.anyOf]
  if (choices.some((list) => list !== undefined) || isTypeArray(schema.type)) return '|'
  const members = [schema.allOf, schema.additionalProperties]
  return members.some((member) => member !== undefined) ? '&' : undefined
}

/** The type of a member of an intersection, which binds tighter than a union. */
function memberToTs(schema: Schema) {
  const type = schemaToTs(schema)
  return operatorOf(schema) === '|' && type.includes(' | ') ? `(${type})` : type
}

/** The type of a list, which binds tighter than a union and an intersection. */
function listToTs(items: Schema | undefined) {
  const type = schemaToTs(items)
  const isLoose = isRecord(items) && operatorOf(items) !== undefined && / [|&] /u.test(type)
  return isLoose ? `(${type})[]` : `${type}[]`
}

/**
 * Exported for its unit tests; nothing outside this module imports it.
 *
 * @internal
 */
export function schemaToTs(schema: Schema | undefined): string {
  // The schema `true` allows any value, as does one left empty in YAML.
  if (!isRecord(schema)) return 'unknown'
  if (schema.$ref) {
    // Only a component has an alias; a pointer into one is unknown to the model as well.
    const name = refSchemaName(schema)
    if (name === null) return 'unknown'
    return isNullable(schema) ? `(${tsName(name)} | null)` : tsName(name)
  }
  const wrap = (inner: string) => (isNullable(schema) ? `(${inner} | null)` : inner)
  if ('const' in schema && schema.const !== undefined) return wrap(literalToTs(schema.const))
  if (schema.enum && schema.enum.length > 0) {
    return wrap(schema.enum.map(literalToTs).join(' | '))
  }
  if (schema.oneOf) return wrap(schema.oneOf.map(schemaToTs).join(' | ') || 'unknown')
  if (schema.anyOf) return wrap(schema.anyOf.map(schemaToTs).join(' | ') || 'unknown')
  if (schema.allOf) return wrap(schema.allOf.map(memberToTs).join(' & ') || 'unknown')
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.filter((type) => type !== 'null')
    const isObj = schema.properties !== undefined || schema.additionalProperties !== undefined
    const isArr = nonNull.includes('array')
    if (nonNull.length > 1 && !isObj && !isArr) {
      return wrap(nonNull.map(primitiveTypeToTs).join(' | '))
    }
  }
  const primary = schemaType(schema)
  if (primary === 'array') {
    const { prefixItems, items } = schema
    // A tuple is a `prefixItems` or, before JSON Schema 2020-12, a list of `items`.
    const places = prefixItems ?? (isSchemaArray(items) ? items : undefined)
    if (places) return wrap(`[${places.map(schemaToTs).join(', ')}]`)
    return wrap(listToTs(isSchemaArray(items) ? undefined : items))
  }
  if (primary === 'object' || schema.properties || schema.additionalProperties !== undefined) {
    const props = schema.properties ?? {}
    const required = new Set(schema.required)
    const entries = Object.entries(props).map(([key, value]) => {
      const opt = required.has(key) ? '' : '?'
      return `${JSON.stringify(key)}${opt}: ${schemaToTs(value)}`
    })
    const additional = schema.additionalProperties
    const propsTs = entries.length === 0 ? '' : `{ ${entries.join('; ')} }`
    if (typeof additional === 'object') {
      const valueTs = schemaToTs(additional)
      const recordTs = `Record<string, ${valueTs}>`
      return wrap(propsTs === '' ? recordTs : `${propsTs} & ${recordTs}`)
    }
    if (additional === true) {
      const recordTs = 'Record<string, unknown>'
      return wrap(propsTs === '' ? recordTs : `${propsTs} & ${recordTs}`)
    }
    return wrap(propsTs === '' ? '{}' : propsTs)
  }
  if (primary === 'null') return 'null'
  // The model reads it as `t.File()`.
  if (primary === 'string' && schema.format === 'binary') return wrap('File')
  if (primary !== undefined) return wrap(primitiveTypeToTs(primary))
  return wrap('unknown')
}

// Keyed as the app registers the route ({@link elysiaPath}), so `treaty<App>` walks the same tree as
// `treaty<typeof app>`: `/v{version}` is the key `v:version`, as Elysia spells it.
function pathToKeys(pathStr: string) {
  return elysiaPath(pathStr)
    .split('/')
    .filter((s) => s.length > 0)
}

/** The schema of a response's JSON content, through a `$ref` to a component response. */
function responseJsonSchema(
  resp: Responses,
  components: OpenAPI['components'],
): Schema | undefined {
  if (isStringRef(resp) && resp.$ref) {
    const name = resp.$ref.split('/').pop()
    const resolved = name ? components?.responses?.[decodeURIComponent(name)] : undefined
    return resolved ? responseJsonSchema(resolved, components) : undefined
  }
  return jsonResponseSchema(resp.content)
}

function responseContentTs(resp: Responses, components: OpenAPI['components']) {
  const schema = responseJsonSchema(resp, components)
  if (!schema) return 'unknown'
  return schemaToTs(schema)
}

function isMedia(entry: Media | Reference | undefined): entry is Media {
  return entry !== undefined && !isStringRef(entry)
}

function requestBodyTs(
  body: RequestBody | Reference | undefined,
  components: OpenAPI['components'],
) {
  if (!body) return 'unknown'
  if (isStringRef(body) && body.$ref) {
    const name = body.$ref.split('/').pop()
    const resolved = name ? components?.requestBodies?.[decodeURIComponent(name)] : undefined
    if (!resolved) return 'unknown'
    return requestBodyTs(resolved, components)
  }
  const content = 'content' in body ? body.content : undefined
  if (!content) return 'unknown'
  const PRIORITY = [
    'application/json',
    'multipart/form-data',
    'application/x-www-form-urlencoded',
    'application/octet-stream',
  ] as const
  for (const mediaType of PRIORITY) {
    const entry = content[mediaType]
    if (!isMedia(entry)) continue
    if (!entry.schema) continue
    if (mediaType === 'application/octet-stream') {
      const schema = entry.schema
      if (!schema.$ref && (schema.format === 'binary' || schema.type === 'string')) {
        return 'Blob | File | ArrayBuffer'
      }
      return schemaToTs(schema)
    }
    return schemaToTs(entry.schema)
  }
  for (const [, entry] of Object.entries(content)) {
    if (!isMedia(entry) || !entry.schema) continue
    return schemaToTs(entry.schema)
  }
  return 'unknown'
}

function resolveParameter(p: Parameter | Reference, components: OpenAPI['components']) {
  if (isStringRef(p) && p.$ref) {
    const name = p.$ref.split('/').pop()
    if (!name) return undefined
    return components?.parameters?.[decodeURIComponent(name)]
  }
  return 'name' in p && 'in' in p ? p : undefined
}

function paramsTs(
  params: readonly (Parameter | Reference)[],
  where: Parameter['in'],
  components: OpenAPI['components'],
) {
  const resolved = params
    .map((p) => resolveParameter(p, components))
    .filter((p): p is Parameter => p?.in === where && !isIgnoredParameter(p))
  if (resolved.length === 0) return '{}'
  const entries = resolved.map((p) => {
    const opt = p.required ? '' : '?'
    // A header is keyed by its lower-case name, as the generated model keys it.
    const name = where === 'header' ? p.name.toLowerCase() : p.name
    return `${JSON.stringify(name)}${opt}: ${schemaToTs(parameterSchema(p))}`
  })
  return `{ ${entries.join('; ')} }`
}

const VALIDATION_ERROR_TS = `{ type: "validation"; on: string; summary?: string; message?: string; found?: unknown; property?: string; expected?: string }`

function makeResponseTs(operation: Operation, components: OpenAPI['components']) {
  // A `2XX` range is one entry per status in it, as the generated route declares it; a range
  // with no JSON schema, which the route does not validate, has no status to type.
  const declared = expandStatusRanges(
    Object.entries(operation.responses ?? {})
      .filter(([status]) => status !== 'default')
      .map(([status, resp]) => ({ status, resp })),
    ({ resp }) => responseJsonSchema(resp, components) !== undefined,
  ).filter(({ status }) => !/^[1-5]XX$/iu.test(status))
  const entries = declared.map(({ status, resp }) => {
    const ts = responseContentTs(resp, components)
    return `${status}: ${ts}`
  })
  if (!declared.some(({ status }) => status === '422')) {
    entries.push(`422: ${VALIDATION_ERROR_TS}`)
  }
  return `{ ${entries.join('; ')} }`
}

function makeOperationTs(operation: Operation, components: OpenAPI['components']) {
  const params = operation.parameters ?? []
  const body = requestBodyTs(operation.requestBody, components)
  const pathParams = paramsTs(params, 'path', components)
  const queryParams = paramsTs(params, 'query', components)
  const headerParams = paramsTs(params, 'header', components)
  const headers = headerParams === '{}' ? 'unknown' : headerParams
  const response = makeResponseTs(operation, components)
  return `{ body: ${body}; params: ${pathParams}; query: ${queryParams === '{}' ? 'unknown' : queryParams}; headers: ${headers}; response: ${response} }`
}

function nestRoute(keys: readonly string[], method: string, opTs: string) {
  const leaf = `{ ${method}: ${opTs} }`
  return keys.reduceRight((acc, key) => `{ ${JSON.stringify(key)}: ${acc} }`, leaf)
}

function makeRoutes(openAPI: OpenAPI, prefix?: string) {
  const out: string[] = []
  // The app is built with `new Elysia({ prefix })`, which registers the prefix as written.
  const prefixKeys: readonly string[] =
    prefix && prefix !== '/' ? prefix.split('/').filter((s) => s.length > 0) : []
  const { components } = openAPI
  const isRouted = elysiaRouted(openAPI)
  for (const { path: routed, renames, item: pathItem } of routedPaths(openAPI.paths, isRouted)) {
    if (!pathItem) continue
    const keys = [...prefixKeys, ...pathToKeys(routed)]
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method]
      if (!operation) continue
      const declared = (operation.parameters ?? []).flatMap(
        (parameter) => resolveParameter(parameter, components) ?? [],
      )
      const named = renameOperationParams({ ...operation, parameters: declared }, renames)
      out.push(nestRoute(keys, method, makeOperationTs(named, components)))
    }
  }
  return out
}

function collectRefs(openAPI: OpenAPI) {
  const seen = new Set<string>()
  const queue: string[] = []
  const components = openAPI.components
  const enqueue = (s: Schema | undefined) => {
    if (!s) return
    for (const name of collectSchemaRefs(s)) {
      if (!seen.has(name)) {
        seen.add(name)
        queue.push(name)
      }
    }
  }
  const walkContentMap = (content: {
    readonly [k: string]: { readonly schema?: Schema } | Reference
  }) => {
    for (const media of Object.values(content)) {
      if (isMediaWithSchema(media)) enqueue(media.schema)
    }
  }
  const walkRequestBody = (rb: RequestBody | Reference | undefined) => {
    if (!rb) return
    if (isStringRef(rb) && rb.$ref) {
      const name = rb.$ref.split('/').pop()
      const resolved = name ? components?.requestBodies?.[decodeURIComponent(name)] : undefined
      if (resolved?.content) walkContentMap(resolved.content)
      return
    }
    if ('content' in rb && rb.content) walkContentMap(rb.content)
  }
  const walkResponse = (resp: Responses) => {
    if (isStringRef(resp) && resp.$ref) {
      const name = resp.$ref.split('/').pop()
      const resolved = name ? components?.responses?.[decodeURIComponent(name)] : undefined
      if (resolved?.content) walkContentMap(resolved.content)
      return
    }
    if (resp.content) walkContentMap(resp.content)
  }
  const walkParameter = (p: Parameter | Reference) => {
    if (isStringRef(p) && p.$ref) {
      const name = p.$ref.split('/').pop()
      const resolved = name ? components?.parameters?.[decodeURIComponent(name)] : undefined
      if (resolved) enqueue(parameterSchema(resolved))
      return
    }
    if ('in' in p) enqueue(parameterSchema(p))
  }
  const isRouted = elysiaRouted(openAPI)
  for (const [pathStr, pathItem] of Object.entries(openAPI.paths ?? {})) {
    if (!pathItem || !isRouted(pathStr)) continue
    for (const method of HTTP_METHODS) {
      const op = pathItem[method]
      if (!op) continue
      walkRequestBody(op.requestBody)
      for (const p of op.parameters ?? []) walkParameter(p)
      for (const resp of Object.values(op.responses ?? {})) walkResponse(resp)
    }
  }
  while (queue.length > 0) {
    const name = queue.shift()
    if (!name) continue
    enqueue(components?.schemas?.[name])
  }
  return [...seen]
}

/**
 * Exported for its unit tests; nothing outside this module imports it.
 *
 * @internal
 */
export function makeAppType(openAPI: OpenAPI, prefix?: string) {
  const refNames = collectRefs(openAPI)
  const refAliases = refNames.map((name) => {
    const schema = openAPI.components?.schemas?.[name]
    return `type ${tsName(name)} = ${schemaToTs(schema)}`
  })
  const routes = makeRoutes(openAPI, prefix)
  const routesTs = routes.length === 0 ? '{}' : routes.join(' & ')
  const SINGLETON = `{ decorator: {}; store: {}; derive: {}; resolve: {} }`
  const EPHEMERAL = `{ typebox: {}; error: {} }`
  const VOLATILE = `{ schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} }`
  const TAIL = `{ derive: {}; resolve: {}; schema: {}; standaloneSchema: {}; response: {} }`
  const appType = `export type App = Elysia<"", ${SINGLETON}, ${EPHEMERAL}, ${VOLATILE}, ${routesTs}, ${TAIL}, ${TAIL}>`
  return { refAliases, appType, routes }
}

export function types(openAPI: OpenAPI, output: string, prefix?: string) {
  return Effect.gen(function* () {
    const { refAliases, appType } = makeAppType(openAPI, prefix)
    const code = [`import type { Elysia } from "elysia"`, refAliases.join('\n'), appType]
      .filter((s) => s.length > 0)
      .join('\n\n')
    yield* emit(`${code}\n`, path.dirname(output), output)
    return `Generated app type written to ${output}`
  })
}
