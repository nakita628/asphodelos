import type { TypeboxCtx } from '../generator/typebox/index.js'
import { isRecord, isReference, isSecurityArray } from '../guard/index.js'
import type {
  Components,
  OpenAPI,
  Operation,
  Parameter,
  PathItem,
  Reference,
  RequestBody,
  Responses,
  Schema,
} from '../openapi/index.js'
import { pascalCase, resourcePrefix, toSafeIdentifier } from '../utils/index.js'
import {
  canonicalParamNames,
  isElysiaRoutePath,
  isTreatyPath,
  normalizePath,
  renameOperationParams,
} from './path-params.js'
import { bodyInfo, makeParamsSchema, responseInfo } from './schema.js'

// The fields of a path item that hold one operation each.
const OPERATION_FIELDS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
  'query',
] as const

function mapValues<T, R>(map: { readonly [k: string]: T }, read: (value: T) => R) {
  return Object.fromEntries(Object.entries(map).map(([key, value]) => [key, read(value)]))
}

// A map the specification lets carry extensions beside its entries: an `x-` key there is one,
// whatever it holds (`null`, a number, an object with a `get`), and not an entry.
function withoutExtensions<T>(map: { readonly [k: string]: T }) {
  return Object.fromEntries(Object.entries(map).filter(([key]) => !key.startsWith('x-')))
}

// A path key written with nothing after it parses as `null`, which stays for the readers to skip.
function readPathItems<T extends PathItem | null>(map: { readonly [k: string]: T }) {
  return mapValues(map, (pathItem) => (isRecord(pathItem) ? readPathItem(pathItem) : pathItem))
}

type Callback = NonNullable<Operation['callbacks']>[string]

function readCallback(callback: Callback): Callback {
  if (!isRecord(callback) || isReference(callback)) return callback
  return readPathItems(withoutExtensions(callback))
}

function readOperation(operation: Operation): Operation {
  return {
    ...operation,
    ...(isRecord(operation.responses) ? { responses: withoutExtensions(operation.responses) } : {}),
    ...(isRecord(operation.callbacks)
      ? { callbacks: mapValues(operation.callbacks, readCallback) }
      : {}),
  }
}

function readPathItem(pathItem: PathItem): PathItem {
  const operations = OPERATION_FIELDS.flatMap((field) => {
    const operation = pathItem[field]
    return isRecord(operation) ? [[field, readOperation(operation)] as const] : []
  })
  return {
    ...pathItem,
    ...Object.fromEntries(operations),
    ...(isRecord(pathItem.additionalOperations)
      ? { additionalOperations: mapValues(pathItem.additionalOperations, readOperation) }
      : {}),
  }
}

/**
 * `openAPI` without the specification extensions its paths, responses and callbacks carry beside
 * their entries: a key that starts with `x-` there is an extension, not a path, a status or a
 * callback expression. Every generator walks these maps entry by entry, so an extension left in
 * would be routed as a path, answered as a status, or read as an object when it is `null`.
 *
 * The webhooks map and the sections of `components` keep every key: theirs are names, and `x-`
 * begins a name like any other.
 *
 * @see https://spec.openapis.org/oas/v3.1.1.html#specification-extensions
 */
export function withoutExtensionKeys(openAPI: OpenAPI): OpenAPI {
  const { components } = openAPI
  return {
    ...openAPI,
    ...(isRecord(openAPI.paths) ? { paths: readPathItems(withoutExtensions(openAPI.paths)) } : {}),
    ...(isRecord(openAPI.webhooks) ? { webhooks: readPathItems(openAPI.webhooks) } : {}),
    ...(isRecord(components)
      ? {
          components: {
            ...components,
            ...(isRecord(components.pathItems)
              ? { pathItems: readPathItems(components.pathItems) }
              : {}),
            ...(isRecord(components.callbacks)
              ? { callbacks: mapValues(components.callbacks, readCallback) }
              : {}),
          },
        }
      : {}),
  }
}

/**
 * Generates prefix-only query-key getters (`get<Prefix>Key() => ['<prefix>']`)
 * for each unique first path segment, mirroring hono-takibi. Used for
 * per-resource cache invalidation.
 */
function makePrefixKeyCode(prefix: string): string {
  return `export function get${pascalCase(prefix)}Key() {\n  return ['${prefix}'] as const\n}`
}

// Only the path keys the app routes have hooks, so only theirs name a prefix.
export function makePrefixKeyCodes(openAPI: OpenAPI, basePath: string): readonly string[] {
  const prefixes = new Set<string>()
  const hookPaths = Object.keys(openAPI.paths ?? {}).filter(
    (pathStr) => isElysiaRoutePath(pathStr) && isTreatyPath(pathStr),
  )
  for (const pathStr of hookPaths) {
    const seg = resourcePrefix(`${basePath}${pathStr}`)
    if (seg) prefixes.add(seg)
  }
  return [...prefixes].toSorted().map(makePrefixKeyCode)
}

function tagName(tag: string) {
  const cleaned = tag.replaceAll(/[^a-zA-Z0-9]+/gu, ' ').trim()
  if (!cleaned) return 'default'
  const parts = cleaned.split(/\s+/u)
  return parts
    .map((p, i) =>
      i === 0 ? p.toLowerCase() : p.charAt(0).toUpperCase() + p.slice(1).toLowerCase(),
    )
    .join('')
}

/**
 * Exported for its unit tests; nothing outside this module imports it.
 *
 * @internal
 */
export function resourceName(pathStr: string) {
  const first = pathStr.split('/').find((s) => s.length > 0 && !s.startsWith('{'))
  return first ? tagName(first) : 'root'
}

/**
 * Exported for its unit tests; nothing outside this module imports it.
 *
 * @internal
 */
export function makeOperationId(method: string, path: string) {
  const parts = path
    .replaceAll(/\{([^}]+)\}/gu, 'By-$1')
    .split('/')
    .filter(Boolean)
  const camel = parts
    .map((p, i) => (i === 0 ? p : p.charAt(0).toUpperCase() + p.slice(1)))
    .join('')
    .replaceAll(/-([a-z])/giu, (_, letter: string) => letter.toUpperCase())
  return camel ? `${method}${camel.charAt(0).toUpperCase()}${camel.slice(1)}` : method
}

export function resolveOperationId(
  operation: { readonly operationId?: unknown },
  method: string,
  path: string,
) {
  const id = operation.operationId
  return typeof id === 'string' && id.length > 0 ? id : makeOperationId(method, path)
}

function lookup<T>(ref: string, section: string, table: { readonly [k: string]: T } | undefined) {
  const m = new RegExp(`^#/components/${section}/(.+)$`, 'u').exec(ref)
  return m?.[1] && table ? table[decodeURIComponent(m[1])] : undefined
}

function resolveParameter(p: Parameter | Reference, components: Components | undefined) {
  if (isReference(p) && p.$ref) return lookup(p.$ref, 'parameters', components?.parameters)
  return 'name' in p && 'in' in p ? p : undefined
}

function resolveRequestBody(
  b: RequestBody | Reference | undefined,
  components: Components | undefined,
) {
  if (!b) return undefined
  if (isReference(b) && b.$ref) return lookup(b.$ref, 'requestBodies', components?.requestBodies)
  return b
}

function resolveResponse(response: Responses | Reference, components: Components | undefined) {
  if (isReference(response) && response.$ref) {
    return lookup(response.$ref, 'responses', components?.responses) ?? {}
  }
  return response
}

export function resolveOperation(operation: Operation, components: Components | undefined) {
  return {
    ...operation,
    parameters: (operation.parameters ?? [])
      .map((p) => resolveParameter(p, components))
      .filter((p): p is Parameter => p !== undefined),
    requestBody: resolveRequestBody(operation.requestBody, components),
    responses: Object.fromEntries(
      Object.entries(operation.responses ?? {}).map(([status, response]) => [
        status,
        resolveResponse(response, components),
      ]),
    ),
  }
}

export const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch'] as const

export type Route = {
  method: (typeof HTTP_METHODS)[number]
  path: string
  operationId: string
  summary?: string
  description?: string
  tags: readonly string[]
  paramsRef?: string
  queryRef?: string
  bodyRef?: string
  headersRef?: string
  cookieRef?: string
  responses: readonly { status: string; schema: { kind: 'ref'; name: string } | { kind: 'void' } }[]
  security: readonly { readonly [k: string]: readonly string[] }[]
  callbacks?: { readonly [k: string]: unknown }
}

/**
 * Exported for its unit tests; nothing outside this module imports it.
 *
 * @internal
 */
export function makeRoute(
  method: (typeof HTTP_METHODS)[number],
  path: string,
  operation: Operation,
  components?: OpenAPI['components'],
) {
  const operationId = resolveOperationId(operation, method, path)
  const tags = operation.tags ?? []
  const params = makeParamsSchema(operation.parameters ?? [], 'path', components)
  const query = makeParamsSchema(operation.parameters ?? [], 'query', components)
  const headers = makeParamsSchema(operation.parameters ?? [], 'header', components)
  const cookie = makeParamsSchema(operation.parameters ?? [], 'cookie', components)
  const body = bodyInfo(operation, components)
  const synth = (kind: string) => `${toSafeIdentifier(operationId)}${kind}`

  const responsesAndInline = Object.entries(operation.responses ?? {}).map(([status, response]) => {
    const info = responseInfo(response)
    if (info.ref) return { entry: { status, schema: { kind: 'ref' as const, name: info.ref } } }
    if (info.inline) {
      const name = synth(`Response${status}`)
      return {
        entry: { status, schema: { kind: 'ref' as const, name } },
        inline: { name, schema: info.inline },
      }
    }
    return { entry: { status, schema: { kind: 'void' as const } } }
  })

  const inlineSchemas: { name: string; schema: Schema; context?: TypeboxCtx }[] = [
    ...(params ? [{ name: synth('Params'), schema: params.schema, context: params.context }] : []),
    ...(query ? [{ name: synth('Query'), schema: query.schema, context: query.context }] : []),
    ...(headers
      ? [{ name: synth('Headers'), schema: headers.schema, context: headers.context }]
      : []),
    ...(cookie ? [{ name: synth('Cookie'), schema: cookie.schema, context: cookie.context }] : []),
    ...(body.inline ? [{ name: synth('Body'), schema: body.inline, context: body.context }] : []),
    ...responsesAndInline.flatMap((item) => ('inline' in item && item.inline ? [item.inline] : [])),
  ]

  const security = isSecurityArray(operation.security) ? operation.security : []

  const route: Route = {
    method,
    path,
    operationId,
    summary: operation.summary,
    description: operation.description,
    tags,
    paramsRef: params ? synth('Params') : undefined,
    queryRef: query ? synth('Query') : undefined,
    headersRef: headers ? synth('Headers') : undefined,
    cookieRef: cookie ? synth('Cookie') : undefined,
    bodyRef: body.ref ?? (body.inline ? synth('Body') : undefined),
    responses: responsesAndInline.map((item) => item.entry),
    security,
    callbacks:
      operation.callbacks && Object.keys(operation.callbacks).length > 0
        ? operation.callbacks
        : undefined,
  }
  return { route, inlineSchemas }
}

function resolvePathItem(pathItem: PathItem, api: OpenAPI) {
  if (!pathItem.$ref) return pathItem
  const m = /^#\/components\/pathItems\/(.+)$/u.exec(pathItem.$ref)
  const target = m?.[1] ? api.components?.pathItems?.[decodeURIComponent(m[1])] : undefined
  return target ?? pathItem
}

/**
 * The operation with the parameters its path item declares for every operation under it.
 *
 * A parameter the operation declares itself, by name and location, replaces the path item's; the
 * rest are inherited, ahead of the operation's own.
 */
function withPathItemParameters(
  operation: Operation,
  inherited: readonly (Parameter | Reference)[],
  components: Components | undefined,
) {
  if (inherited.length === 0) return operation
  const own = operation.parameters ?? []
  const declared = new Set(
    own
      .map((p) => resolveParameter(p, components))
      .filter((p): p is Parameter => p !== undefined)
      .map((p) => `${p.in}:${p.name}`),
  )
  const added = inherited.filter((p) => {
    const parameter = resolveParameter(p, components)
    return parameter !== undefined && !declared.has(`${parameter.in}:${parameter.name}`)
  })
  return { ...operation, parameters: [...added, ...own] }
}

function walk(
  path: string,
  resource: string,
  pathItem: PathItem,
  api: OpenAPI,
  canonical: ReadonlyMap<string, string>,
) {
  const resolved = resolvePathItem(pathItem, api)
  const { path: normalizedPath, renames } = normalizePath(path, canonical)
  return HTTP_METHODS.flatMap((method) => {
    const operation = resolved[method]
    if (!operation) return []
    const resolvedOperation = renameOperationParams(
      resolveOperation(
        withPathItemParameters(operation, resolved.parameters ?? [], api.components),
        api.components,
      ),
      renames,
    )
    return [
      [resource, makeRoute(method, normalizedPath, resolvedOperation, api.components)] as const,
    ]
  })
}

export function operationsByResource(api: OpenAPI) {
  const canonical = canonicalParamNames([
    ...Object.keys(api.paths ?? {}).filter(isElysiaRoutePath),
    ...Object.keys(api.webhooks ?? {}).map((event) => `/webhooks/${event}`),
  ])
  const grouped = new Map<
    string,
    { route: Route; inlineSchemas: { name: string; schema: Schema; context?: TypeboxCtx }[] }[]
  >()
  const collect = (
    resource: string,
    item: { route: Route; inlineSchemas: { name: string; schema: Schema; context?: TypeboxCtx }[] },
  ) => {
    const bucket = grouped.get(resource) ?? []
    bucket.push(item)
    grouped.set(resource, bucket)
  }
  for (const [path, pathItem] of Object.entries(api.paths ?? {})) {
    if (!pathItem || !isElysiaRoutePath(path)) continue
    for (const [resource, route] of walk(path, resourceName(path), pathItem, api, canonical)) {
      collect(resource, route)
    }
  }
  for (const [event, pathItem] of Object.entries(api.webhooks ?? {})) {
    if (!pathItem) continue
    for (const [resource, route] of walk(
      `/webhooks/${event}`,
      'webhooks',
      pathItem,
      api,
      canonical,
    )) {
      collect(resource, route)
    }
  }
  return grouped
}

// Whether a path item of the map declares a parameter for its operations.
function declaresParameters(map: { readonly [k: string]: PathItem | null } | undefined) {
  return Object.values(map ?? {}).some((pathItem) => (pathItem?.parameters?.length ?? 0) > 0)
}

// Every path item of a map with its operations carrying the parameters it declares for them all.
function inheritIn<T extends PathItem | null | undefined>(
  map: { readonly [k: string]: T } | undefined,
  components: Components | undefined,
) {
  if (!map) return map
  return Object.fromEntries(
    Object.entries(map).map(([key, pathItem]) => {
      const inherited = pathItem?.parameters ?? []
      if (!pathItem || inherited.length === 0) return [key, pathItem]
      const operations = HTTP_METHODS.flatMap((method) => {
        const operation = pathItem[method]
        return operation
          ? [[method, withPathItemParameters(operation, inherited, components)] as const]
          : []
      })
      return [key, { ...pathItem, ...Object.fromEntries(operations) }]
    }),
  )
}

/**
 * `openAPI` with every operation carrying the parameters its path item declares for every
 * operation under it, as the app routes it: a parameter the operation declares itself, by name and
 * location, replaces the path item's. The path items under `paths`, `webhooks` and
 * `components.pathItems` are read so; the path item's own list is kept, inheriting it again
 * changing nothing. Every generator that reads an operation — the hooks, the app's type, the mock
 * — then reads the parameters the app validates, a required query or header declared beside the
 * operations included. A document whose path items declare no parameter is returned as it is.
 */
export function inheritPathItemParameters(openAPI: OpenAPI): OpenAPI {
  const pathItems = openAPI.components?.pathItems
  if (
    !declaresParameters(openAPI.paths) &&
    !declaresParameters(openAPI.webhooks) &&
    !declaresParameters(pathItems)
  ) {
    return openAPI
  }
  const { components } = openAPI
  return {
    ...openAPI,
    ...(openAPI.paths ? { paths: inheritIn(openAPI.paths, components) } : {}),
    ...(openAPI.webhooks ? { webhooks: inheritIn(openAPI.webhooks, components) } : {}),
    ...(components && pathItems
      ? { components: { ...components, pathItems: inheritIn(pathItems, components) } }
      : {}),
  }
}
