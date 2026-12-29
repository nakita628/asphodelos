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
  colonProblems,
  elysiaPath,
  isElysiaRoutePath,
  isTreatyPath,
  normalizePath,
  readParams,
  renameOperationParams,
  warnLeftOut,
} from './path-params.js'
import {
  bodyInfo,
  isBodiless,
  isIgnoredParameter,
  isOptionalBody,
  makeParamsSchema,
  responseInfo,
} from './schema.js'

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
 * per-resource cache invalidation. The suffix keeps the name unique in its file
 * (`getServiceTypes2Key`, for `service_types` beside `service-types`).
 */
function makePrefixKeyCode(prefix: string, suffix: string): string {
  return `export function get${pascalCase(prefix)}${suffix}Key() {\n  return ['${prefix}'] as const\n}`
}

// Only the path keys the app routes have hooks, so only theirs name a prefix. Each getter is
// written by the suffix its file gives it.
export function makePrefixKeyCodes(
  openAPI: OpenAPI,
  basePath: string,
): readonly ((suffix: string) => string)[] {
  const prefixes = new Set<string>()
  const isRouted = elysiaRouted(openAPI)
  const reachable = treatyReachable(openAPI, basePath)
  const hookPaths = Object.keys(openAPI.paths ?? {}).filter(
    (pathStr) => isRouted(pathStr) && isTreatyPath(pathStr) && reachable(pathStr),
  )
  for (const pathStr of hookPaths) {
    const seg = resourcePrefix(`${basePath}${pathStr}`)
    if (seg) prefixes.add(seg)
  }
  return [...prefixes]
    .toSorted()
    .map((prefix) => (suffix: string) => makePrefixKeyCode(prefix, suffix))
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

/**
 * Warns about a header definition OpenAPI says to ignore, once per header with the first operation
 * that declares it: a document tends to declare `Authorization` on every operation. A required one
 * is no longer checked, and Elysia leaves it out of `headers` beside a declared header, so the
 * warning says where the handler reads it.
 */
function warnIgnoredParameters(
  method: string,
  path: string,
  operation: Operation,
  components: Components | undefined,
  warned: Set<string>,
) {
  for (const p of operation.parameters ?? []) {
    const parameter = resolveParameter(p, components)
    if (!parameter || !isIgnoredParameter(parameter)) continue
    const name = parameter.name.toLowerCase()
    if (warned.has(name)) continue
    warned.add(name)
    console.warn(
      `[asphodelos] the '${parameter.name}' header parameter (first on ${method.toUpperCase()} ${path}) is ignored, as OpenAPI specifies: it is neither validated nor typed. Read the header from request.headers`,
    )
  }
}

export function resolveOperation(operation: Operation, components: Components | undefined) {
  return {
    ...operation,
    parameters: (operation.parameters ?? [])
      .map((p) => resolveParameter(p, components))
      .filter((p): p is Parameter => p !== undefined && !isIgnoredParameter(p)),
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
 * The statuses Elysia names (its `StatusMap`) that a response range is expanded into. The
 * informational statuses and those that never carry a body (204, 205, 304) are left out, since a
 * range's body schema does not describe them, and so is 422, which answers Elysia's own validation
 * error.
 */
const RANGE_STATUSES = [
  200, 201, 202, 203, 206, 207, 208, 300, 301, 302, 303, 307, 308, 400, 401, 402, 403, 404, 405,
  406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417, 418, 420, 421, 423, 424, 425, 426,
  428, 429, 431, 451, 500, 501, 502, 503, 504, 505, 506, 507, 508, 510, 511,
] as const

/**
 * Replaces a `2XX`…`5XX` response range with one entry per status in it, since Elysia validates a
 * response by its exact status and reads a `'2XX'` key as no status at all. A status the operation
 * declares itself keeps its own schema, and a second spelling of a range (`2xx` beside `2XX`) adds
 * nothing. A range `expandable` turns down is kept as it is. The generated types expand it the
 * same way.
 */
export function expandStatusRanges<T extends { readonly status: string }>(
  entries: readonly T[],
  expandable: (entry: T) => boolean = () => true,
) {
  const taken = new Set(entries.map((entry) => entry.status))
  return entries.flatMap((entry) => {
    const range = /^([1-5])XX$/iu.exec(entry.status)?.[1]
    if (range === undefined || !expandable(entry)) return [entry]
    const expanded: T[] = []
    for (const status of RANGE_STATUSES.map(String)) {
      if (!status.startsWith(range) || taken.has(status)) continue
      taken.add(status)
      expanded.push({ ...entry, status })
    }
    return expanded
  })
}

/**
 * The path parameters of an operation. Elysia closes the model, and refuses every request to a route
 * whose path has a parameter that it lacks. So it stays open where the document does not declare
 * them all, and one that is always there is a string. What Elysia reads in static text can be
 * nothing but this text, or empty where Bun's own router has matched the path:
 * `/documents:batchGet` is a request to `/documents:search` as well.
 */
function pathParams(path: string, { parameters = [] }: Operation, components?: Components) {
  const declared = makeParamsSchema(parameters, 'path', components)
  const { properties = {}, required = [] } = declared?.schema ?? {}
  const { names, texts, isOpen } = readParams(path)
  const isMissing = (name: string) => !Object.hasOwn(properties, name)
  const missing = names.filter(isMissing)
  // Without a model Elysia takes every parameter as it is.
  if (declared ? missing.length === 0 && !isOpen : texts.length === 0) return declared
  const strings = missing.map((name): [string, Schema] => [name, { type: 'string' }])
  const literals = texts
    .filter(isMissing)
    // Not an `enum`: Elysia gives one a default, and compiles code for the defaults then.
    .map((name): [string, Schema] => [name, { anyOf: [{ const: '' }, { const: `:${name}` }] }])
  const schema: Schema = {
    type: 'object',
    ...declared?.schema,
    properties: { ...properties, ...Object.fromEntries([...strings, ...literals]) },
    required: [...required, ...missing],
    additionalProperties: {},
  }
  return { ...declared, schema }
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
  const params = pathParams(path, operation, components)
  const query = makeParamsSchema(operation.parameters ?? [], 'query', components)
  const headers = makeParamsSchema(operation.parameters ?? [], 'header', components)
  const cookie = makeParamsSchema(operation.parameters ?? [], 'cookie', components)
  const body = bodyInfo(operation, components)
  // The app looks a model up by its name, where a component may have the same.
  const synth = (kind: string) => {
    const name = `${toSafeIdentifier(operationId)}${kind}`
    return Object.hasOwn(components?.schemas ?? {}, name) ? `${name}Model` : name
  }

  const responsesAndInline = Object.entries(operation.responses ?? {}).map(([status, response]) => {
    const info = responseInfo(response, { components, isBodiless: isBodiless(method, status) })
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

  const inlineSchemas: {
    name: string
    schema: Schema
    context?: TypeboxCtx
    isOptional?: boolean
  }[] = [
    ...(params ? [{ name: synth('Params'), schema: params.schema, context: params.context }] : []),
    ...(query ? [{ name: synth('Query'), schema: query.schema, context: query.context }] : []),
    ...(headers
      ? [{ name: synth('Headers'), schema: headers.schema, context: headers.context }]
      : []),
    ...(cookie ? [{ name: synth('Cookie'), schema: cookie.schema, context: cookie.context }] : []),
    ...(body.inline
      ? [
          {
            name: synth('Body'),
            schema: body.inline,
            context: body.context,
            isOptional: isOptionalBody(operation.requestBody, components),
          },
        ]
      : []),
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
    // A range with no content is left as Elysia ignores it, rather than refusing every body in it as
    // void.
    responses: expandStatusRanges(
      responsesAndInline.map((item) => item.entry),
      (entry) => entry.schema.kind === 'ref',
    ),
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
 * A test of whether the app routes a path key, or a webhook by its `/webhooks/<event>`. Some keys
 * cannot become a route by themselves ({@link isElysiaRoutePath}), and some not for a colon in their
 * text ({@link colonProblems}). A path is left out for either with a warning once per key.
 */
export function elysiaRouted(openAPI: OpenAPI) {
  const routes = [
    ...Object.entries(openAPI.paths ?? {}),
    ...Object.entries(openAPI.webhooks ?? {}).map(
      ([event, pathItem]) => [`/webhooks/${event}`, pathItem] as const,
    ),
  ].flatMap(([path, pathItem]) => {
    if (!isElysiaRoutePath(path)) return []
    const resolved = pathItem ? resolvePathItem(pathItem, openAPI) : undefined
    return [{ path, methods: HTTP_METHODS.filter((method) => resolved?.[method]) }]
  })
  const problems = colonProblems(routes)
  return (path: string) => {
    const reason = problems.get(path)
    if (reason !== undefined) warnLeftOut(path, reason)
    return reason === undefined && isElysiaRoutePath(path)
  }
}

// The keys of treaty's route tree a path key walks, one per segment, under the app's prefix; a
// trailing slash adds none, as Elysia registers `/users/` as `/users`.
function treatySegments(pathKey: string, basePath: string) {
  return elysiaPath(`${basePath}${pathKey}`).split('/').filter(Boolean)
}

// A node of treaty's route tree, its parameters folded together: treaty calls one whatever its name.
function treatyNode(segments: readonly string[]) {
  return segments.map((segment) => (segment.startsWith(':') ? ':' : segment)).join('/')
}

// The methods the app answers at each node of treaty's tree: its paths and its webhooks.
function treatyMethods(openAPI: OpenAPI, basePath: string) {
  const isRouted = elysiaRouted(openAPI)
  const routes = [
    ...Object.entries(openAPI.paths ?? {}),
    ...Object.entries(openAPI.webhooks ?? {}).map(
      ([event, item]) => [`/webhooks/${event}`, item] as const,
    ),
  ].filter(([path]) => isRouted(path))
  return routes.reduce((methods, [pathKey, pathItem]) => {
    if (!pathItem) return methods
    const resolved = resolvePathItem(pathItem, openAPI)
    const node = treatyNode(treatySegments(pathKey, basePath))
    const answered = methods.get(node) ?? new Set<string>()
    for (const method of HTTP_METHODS) if (resolved[method]) answered.add(method)
    return methods.set(node, answered)
  }, new Map<string, Set<string>>())
}

// Why treaty has no chain of properties to a route, or `null` when it has one.
function treatyShadow(
  segments: readonly string[],
  methods: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const segment = segments.find(
    (seg, i) =>
      !seg.startsWith(':') &&
      (seg === 'subscribe' || methods.get(treatyNode(segments.slice(0, i)))?.has(seg) === true),
  )
  if (segment === undefined) return null
  return segment === 'subscribe'
    ? "has a segment named 'subscribe', which Eden treaty reads as its WebSocket"
    : `has a segment named '${segment}' under a path that answers ${segment.toUpperCase()}, which Eden treaty reads as that method`
}

const warnedShadowKeys = new Set<string>()

/**
 * A test of whether Eden treaty reaches a path key through its chain of properties.
 *
 * Treaty types a key named `subscribe` as its WebSocket, whatever the route behind it, and a key
 * spelled like a method the path above it answers (`post` under `POST /things/{id}`, `get` under
 * `GET /`) as that method, so a route at or under such a segment (`/accounts/{account}/subscribe`,
 * `/things/{id}/post`) has no chain of properties to it, and its wrapper and hooks would not
 * type-check. The app routes such a key, but it is left out of the Eden wrappers and the hooks,
 * with a warning once per key.
 */
export function treatyReachable(openAPI: OpenAPI, basePath: string) {
  const methods = treatyMethods(openAPI, basePath)
  return (pathKey: string) => {
    const reason = treatyShadow(treatySegments(pathKey, basePath), methods)
    if (reason === null) return true
    if (!warnedShadowKeys.has(pathKey)) {
      warnedShadowKeys.add(pathKey)
      console.warn(
        `[asphodelos] path '${pathKey}' ${reason}; it is left out of the Eden wrappers and the hooks`,
      )
    }
    return false
  }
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
  warned: Set<string>,
) {
  const resolved = resolvePathItem(pathItem, api)
  const { path: normalizedPath, renames } = normalizePath(path, canonical)
  return HTTP_METHODS.flatMap((method) => {
    const operation = resolved[method]
    if (!operation) return []
    const merged = withPathItemParameters(operation, resolved.parameters ?? [], api.components)
    warnIgnoredParameters(method, path, merged, api.components, warned)
    const resolvedOperation = renameOperationParams(
      resolveOperation(merged, api.components),
      renames,
    )
    return [
      [resource, makeRoute(method, normalizedPath, resolvedOperation, api.components)] as const,
    ]
  })
}

export function operationsByResource(api: OpenAPI) {
  const isRouted = elysiaRouted(api)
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
  const warned = new Set<string>()
  for (const [path, pathItem] of Object.entries(api.paths ?? {})) {
    if (!pathItem || !isRouted(path)) continue
    const resource = resourceName(path)
    for (const [key, route] of walk(path, resource, pathItem, api, canonical, warned)) {
      collect(key, route)
    }
  }
  for (const [event, pathItem] of Object.entries(api.webhooks ?? {})) {
    const path = `/webhooks/${event}`
    if (!pathItem || !isRouted(path)) continue
    for (const [resource, route] of walk(path, 'webhooks', pathItem, api, canonical, warned)) {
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
