import { isReference } from '../guard/index.js'
import type { Operation } from '../openapi/index.js'

/**
 * The parameter a segment ends with: the text before it, its name, and the `?` that Elysia reads as
 * optional. A path with text after one is left out beforehand ({@link isElysiaRoutePath}).
 */
function paramOf(segment: string) {
  const [, before = '', name, optional = ''] = /^([^{]*)\{(.+?)(\??)\}$/u.exec(segment) ?? []
  return name === undefined ? null : { before, name, optional }
}

/** Whether a segment is a parameter as a whole, and so one place whatever it is named. */
function isPlace(segment: string) {
  return paramOf(segment)?.before === ''
}

/**
 * The places that have a parameter in a path, outermost first: `users/{}`, `users/{}/posts/{}`. One
 * with text before it, `v{version}`, is a place of its own for each name.
 */
function placesOf(path: string) {
  const segments = path.split('/').filter(Boolean)
  const spelled = segments.map((segment) => (isPlace(segment) ? '{}' : segment))
  return segments.flatMap((segment, index) => {
    const param = paramOf(segment)
    return param ? [{ place: spelled.slice(0, index + 1).join('/'), name: param.name }] : []
  })
}

function depthOf(place: string) {
  return place.split('/').length
}

function isIdentifier(name: string) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name)
}

/**
 * The most specific of several spellings: the longest, and the first in the alphabet of those. An
 * identifier, which a handler reads as `params.id`, goes before a name that is none.
 */
function mostSpecific(names: readonly string[]) {
  const identifiers = names.filter(isIdentifier)
  return (identifiers.length > 0 ? identifiers : names).reduce((a, b) =>
    b.length > a.length || (b.length === a.length && b < a) ? b : a,
  )
}

/** `name` with a number after it that sets it apart from the names in `taken`. */
function setApart(name: string, taken: ReadonlySet<string>, count = 2): string {
  const numbered = `${name}${count}`
  return taken.has(numbered) ? setApart(name, taken, count + 1) : numbered
}

// Elysia takes one parameter name for a place in the paths, and Eden treaty keys its path-tree type
// on that name: two routes that spell a dynamic segment differently (e.g. `/audiences/{id}` vs
// `/audiences/{audience_id}/contacts`) keep the server from starting, and collapse
// `app.audiences(...)` to a union whose branches expose disjoint children. Pick one canonical name
// per place so the server registers a single node. No path may get a name twice, so a place leaves
// a name to a later one that has it: `/teams/{year}/{page}` beside `/teams/{page}` is
// `/teams/{year}`. The places further in are named first, as they often have only one spelling.
export function canonicalParamNames(paths: readonly string[]): ReadonlyMap<string, string> {
  const spellings = new Map<string, Set<string>>()
  const later = new Map<string, Set<string>>()
  for (const path of paths) {
    const places = placesOf(path)
    for (const [index, { place, name }] of places.entries()) {
      spellings.set(place, (spellings.get(place) ?? new Set()).add(name))
      const further = later.get(place) ?? new Set()
      for (const other of places.slice(index + 1)) further.add(other.place)
      later.set(place, further)
    }
  }
  const chosen = new Map<string, string>()
  for (const place of [...spellings.keys()].toSorted((a, b) => depthOf(b) - depthOf(a))) {
    const names = [...(spellings.get(place) ?? [])]
    const taken = new Set([...(later.get(place) ?? [])].map((other) => chosen.get(other) ?? ''))
    const free = place.endsWith('{}') ? names.filter((name) => !taken.has(name)) : names
    const written = placesOf(place).map(({ name }) => name)
    chosen.set(
      place,
      free.length > 0
        ? mostSpecific(free)
        : setApart(mostSpecific(names), new Set([...taken, ...names, ...written])),
    )
  }
  return new Map(
    [...chosen].filter(([place, name]) =>
      [...(spellings.get(place) ?? [])].some((n) => n !== name),
    ),
  )
}

// Rewrites a path's dynamic segments to their canonical names and reports the
// per-path `oldName -> canonicalName` map so the operation's path parameters can
// follow. OpenAPI guarantees param names are unique within a path, so the rename
// map is unambiguous.
export function normalizePath(path: string, canonical: ReadonlyMap<string, string>) {
  const norm: string[] = []
  const renames = new Map<string, string>()
  const segments = path.split('/').filter(Boolean)
  const out = segments.map((segment) => {
    const param = isPlace(segment) ? paramOf(segment) : null
    if (param === null) {
      norm.push(segment)
      return segment
    }
    norm.push('{}')
    const representative = canonical.get(norm.join('/')) ?? param.name
    if (representative === param.name) return segment
    renames.set(param.name, representative)
    return `{${representative}${param.optional}}`
  })
  return { path: `/${out.join('/')}`, renames }
}

export function renameOperationParams(operation: Operation, renames: ReadonlyMap<string, string>) {
  if (renames.size === 0 || !operation.parameters) return operation
  const parameters = operation.parameters.map((p) =>
    !isReference(p) && p.in === 'path' && renames.has(p.name)
      ? { ...p, name: renames.get(p.name) ?? p.name }
      : p,
  )
  return { ...operation, parameters }
}

/**
 * A path key as the app registers it with Elysia: `/users/{userId}` is `/users/:userId`. Elysia
 * reads a parameter from its `:` to the end of the segment, so a key with static text after a
 * parameter (`/{Sid}.json`) is left out beforehand ({@link isElysiaRoutePath}); the Eden chain is
 * read off this spelling too, so a hook calls what the app routes. A key with static text before a
 * parameter (`/v{version}`) is routed, but gets no Eden wrapper or hook ({@link isTreatyPath}).
 */
export function elysiaPath(pathKey: string) {
  return pathKey.replaceAll(/\{([^}]+)\}/gu, ':$1')
}

const warnedKeys = new Set<string>()

/** Says why the app does not route a path, once per path. */
export function warnLeftOut(pathKey: string, reason: string) {
  if (warnedKeys.has(pathKey)) return
  warnedKeys.add(pathKey)
  console.warn(
    `[asphodelos] path '${pathKey}' ${reason}; it is left out of the app, its types, the mock, the Eden wrappers and the hooks`,
  )
}

function routeProblem(pathKey: string) {
  if (/\{[^/{}]+\}\?/u.test(pathKey)) {
    return 'has a query string after a path parameter, which Elysia reads as an optional parameter'
  }
  if (/\{[^/{}]+\}[^/?]/u.test(pathKey)) {
    return 'has static text after a path parameter in its segment, which Elysia reads as part of the parameter name'
  }
  return null
}

/**
 * Whether a path key can become an Elysia route path.
 *
 * A key with a query string right after a `{param}` segment, such as `/jobs/{id}?beta=true`, cannot:
 * Elysia reads `:id?` as an optional parameter, so the route tree Eden types would lose the routes
 * beside it (`/jobs/{id}/cancel`). Nor can a key with static text after a `{param}` in its segment,
 * such as `/Accounts/{Sid}.json`: Elysia reads `:Sid.json` as the parameter `Sid.json`, so the
 * params model rejects every request, and a route that names the same position with another
 * parameter (`/Accounts/{AccountSid}/Calls.json`) keeps the app from starting. Such a key is left
 * out of the app, its types, the mock, the Eden wrappers and the hooks, with a warning once per key.
 */
export function isElysiaRoutePath(pathKey: string) {
  const reason = routeProblem(pathKey)
  if (reason !== null) warnLeftOut(pathKey, reason)
  return reason === null
}

/**
 * Where Elysia reads a parameter in a path, and the name it takes there: from a `:` to the end of
 * the segment, but for the `?` of an optional one. It does so in static text as well, and
 * `/documents:search` is a parameter `search` after `/documents`.
 */
function elysiaParams(path: string) {
  const segments = path.split('/')
  const read = segments.map((segment) =>
    /^([^:]*:)(.+)$/u.exec(elysiaPath(segment).replace(/^(:\w+)\?$/u, '$1')),
  )
  const spelled = segments.map((segment, index) => read[index]?.[1] ?? segment)
  return segments.flatMap((segment, index) => {
    const name = read[index]?.[2]
    if (name === undefined) return []
    const place = spelled.slice(0, index + 1).join('/')
    const param = paramOf(segment)
    // In `/users/:id` the segment is a parameter as a whole.
    const isText = param === null && !place.endsWith('/:')
    return [{ place, name, param, isText, isOptional: /\?\}?$/u.test(segment) }]
  })
}

/** Whether the code that Elysia compiles from a model can have a property of this name. */
function isNameable(name: string) {
  return /^[\w .-]+$/u.test(name) && !(name in {})
}

/**
 * The parameters that Elysia reads in a path: the `names` of those that are always there, and as
 * `texts` the names that it takes from static text, `search` of `/documents:search`. It can have
 * more, and `isOpen` then: beside a text, as a prefix of the app may have a parameter too, and where
 * one is optional, a wildcard or has a name that no model can have.
 */
export function readParams(path: string) {
  const params = elysiaParams(path)
  const named = params.filter(({ name }) => isNameable(name))
  const isPlain = params.every(({ isText, isOptional }) => !isText && !isOptional)
  const names = named
    .filter(({ isText, isOptional }) => !isText && !isOptional)
    .map(({ name }) => name)
  return {
    names,
    // Of a parameter and a text with one name it hands over the parameter.
    texts: named
      .filter(({ name, isText }) => isText && !names.includes(name))
      .map(({ name }) => name),
    isOpen: !isPlain || named.length < params.length || path.includes('*'),
  }
}

/** Whether a URL escapes a name. Elysia adds a route a second time as it is escaped then. */
function isEscaped(name: string) {
  return encodeURIComponent(name).replaceAll('%3A', ':').replaceAll('%3F', '?') !== name
}

/**
 * Why Elysia cannot route some of `routes`, for a colon in their static text.
 *
 * It has no way to write a colon that begins no parameter, and takes one parameter name for a place
 * in the routes of a method. Two paths that differ after a colon, `/documents:batchGet` and
 * `/documents:search`, or one with a text that a URL escapes, `/beans:type=Cache`, keep the app from
 * starting, and the parameter of `/documents:{method}` is `:method`, which refuses every request.
 * Behind `listen`, Bun's own router fills in the parameters in order, and leaves out the text: of
 * `/documents:batch/{id}` it hands the `id` over as `batch`. Of the paths that clash all are left
 * out, as any one routed alone would answer for the others.
 */
export function colonProblems(
  routes: readonly { readonly path: string; readonly methods: readonly string[] }[],
): ReadonlyMap<string, string> {
  const canonical = canonicalParamNames(routes.map(({ path }) => path))
  const params = routes.flatMap(({ path, methods }) =>
    elysiaParams(normalizePath(path, canonical).path).flatMap(
      ({ place, name, param, isText }, index, read) => {
        const isBefore =
          isText &&
          // Bun leaves a path with a text before a parameter, or with a wildcard, to Elysia.
          !/[^/]\{|\*/u.test(path) &&
          read.slice(index + 1).some((next) => next.place.endsWith('/:'))
        return methods.map((method) => ({
          path,
          place: `${method} ${place}`,
          name,
          param,
          isBefore,
        }))
      },
    ),
  )
  const byPlace = Map.groupBy(params, ({ place }) => place)
  return new Map(
    params.flatMap((read): readonly (readonly [string, string])[] => {
      const { path, place, name, param, isBefore } = read
      if (param?.before.includes(':')) {
        return [
          [
            path,
            'has a colon before a path parameter in its segment, which Elysia reads as part of the parameter name',
          ],
        ]
      }
      if (param) return []
      const reason = `has '${name}' after a colon, which Elysia reads as a parameter`
      if (isEscaped(name)) return [[path, `${reason}, and cannot route as a URL escapes it`]]
      const other = byPlace.get(place)?.find((one) => one.name !== name)
      if (other) return [[path, `${reason}, and cannot route beside '${other.path}'`]]
      return isBefore ? [[path, `${reason}, and cannot route before a path parameter`]] : []
    }),
  )
}

const warnedTreatyKeys = new Set<string>()

function treatyProblem(pathKey: string) {
  const queryStart = pathKey.indexOf('?')
  const pathPart = queryStart === -1 ? pathKey : pathKey.slice(0, queryStart)
  if (/[^/]\{[^/{}]+\}/u.test(pathPart)) {
    return 'has static text before a path parameter in its segment'
  }
  if (queryStart !== -1 && /\{[^{}]+\}/u.test(pathKey.slice(queryStart))) {
    return 'has a path parameter in its query string'
  }
  return null
}

/**
 * Whether Eden treaty can call a route path with its parameters filled.
 *
 * Treaty calls a segment as a parameter only when it starts with `:`, so a key with static text
 * before a `{param}` in its segment, such as `/v{version}/items`, is the property `v:version`: a
 * call sends the literal `/v:version/items`, and there is no argument to pass the version with. A
 * parameter in a query string inside the key (`/search?q={term}`) is likewise sent literally. The
 * app routes such a key, but it is left out of the Eden wrappers and the hooks, with a warning once
 * per key.
 */
export function isTreatyPath(pathKey: string) {
  const reason = treatyProblem(pathKey)
  if (reason === null) return true
  if (!warnedTreatyKeys.has(pathKey)) {
    warnedTreatyKeys.add(pathKey)
    console.warn(
      `[asphodelos] path '${pathKey}' ${reason}, which Eden treaty cannot fill; it is left out of the Eden wrappers and the hooks`,
    )
  }
  return false
}

/**
 * The paths of a document that the app routes (`isRouted`), spelled as it routes them: with one name
 * for each place a parameter has ({@link canonicalParamNames}). `renames` leads from the names a
 * path is written with to those, for the parameters of its operations.
 */
export function routedPaths<T>(
  paths: { readonly [pathKey: string]: T } | undefined,
  isRouted: (pathKey: string) => boolean,
) {
  const entries = Object.entries(paths ?? {})
  const canonical = canonicalParamNames(entries.map(([path]) => path).filter(isElysiaRoutePath))
  const routed = entries.filter(([pathKey]) => isRouted(pathKey))
  return routed.map(([pathKey, item]) => {
    const { path, renames } = normalizePath(pathKey, canonical)
    return { path, renames, item }
  })
}
