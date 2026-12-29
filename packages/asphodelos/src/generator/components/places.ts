import { isRecord, isSchemaArray } from '../../guard/index.js'
import { isReadByPlace, placesOf, refSchemaName, schemaType } from '../../helper/schema.js'
import type { OpenAPI, Schema } from '../../openapi/index.js'
import { partsOf } from './checks.js'
import { typesOf } from './join.js'
import { DATA_KEYS, DATA_MAPS, namesInModules } from './schemas.js'
import { eachSchema } from './walk.js'

type Schemas = { readonly [name: string]: Schema }

/** What a schema is a part of, and the schemas there. */
type Place = readonly [where: string, schemas: readonly unknown[]]

/** Whether a list or an object may fit a schema. */
function isOpenTo(type: 'array' | 'object', schema: Schema, schemas: Schemas) {
  return [...partsOf(schema, schemas)].some((part) => {
    const own = schemaType(part)
    return typesOf(part)?.includes(type) ?? (own === undefined || own === type)
  })
}

/** The branches of a union, where more than one may take the same value: TypeBox tries only one. */
function branchesIn({ oneOf, anyOf }: Schema, schemas: Schemas): readonly Schema[] {
  const branches = oneOf ?? anyOf
  if (!isSchemaArray(branches)) return []
  return (['array', 'object'] as const).flatMap((type) => {
    const some = branches.filter((one) => isOpenTo(type, one, schemas))
    return some.length > 1 ? some : []
  })
}

/** Where in a schema Elysia looks for no transform, or TypeBox checks a value without one. */
function placesIn(schema: Schema, schemas: Schemas): readonly Place[] {
  const { additionalProperties, patternProperties, allOf, not, contains, dependentSchemas } = schema
  const places = placesOf(schema)
  return [
    ['a map', [additionalProperties, ...Object.values(patternProperties ?? {})]],
    ['a tuple', places?.isTuple ? places.first : []],
    ['a union', branchesIn(schema, schemas)],
    ['an allOf', isSchemaArray(allOf) && allOf.length > 1 ? allOf : []],
    ['a not', [not]],
    ['a contains', [contains]],
    ['a dependentSchemas', Object.values(dependentSchemas ?? {})],
  ]
}

function isForm(mediaType: string) {
  return /^\s*(?:multipart\/form-data|application\/x-www-form-urlencoded)\s*(?:;|$)/iu.test(
    mediaType,
  )
}

/** The parameters and the forms of a document, whose values arrive as text. */
function textsIn(value: unknown): readonly Place[] {
  if (Array.isArray(value)) return value.flatMap(textsIn)
  if (!isRecord(value)) return []
  const { in: location, schema, content } = value
  const isParameter = typeof location === 'string' && (schema ?? content) !== undefined
  const forms = Object.entries(isRecord(content) ? content : {}).filter(([key]) => isForm(key))
  const inner = Object.entries(value).filter(([key]) => !DATA_KEYS.has(key) && !DATA_MAPS.has(key))
  return [
    ...(isParameter ? [['a parameter', [schema, content]] as const] : []),
    ...(forms.length > 0 ? [['a form', forms.map(([, media]) => media)] as const] : []),
    ...inner.flatMap(([, one]) => textsIn(one)),
  ]
}

/** Calls `found` for every schema in a part of a document, those in its components too. */
function eachWithin(
  value: unknown,
  schemas: Schemas,
  found: (schema: Schema) => void,
  seen = new Set<string>(),
) {
  eachSchema({ schema: value }, (schema) => {
    if (!isRecord(schema)) return schema
    const name = refSchemaName(schema)
    if (name !== null && !seen.has(name)) {
      seen.add(name)
      eachWithin(schemas[name], schemas, found, seen)
    }
    found(schema)
    return schema
  })
}

/**
 * Why the elements of a list cannot be read in a transform: cleaned by TypeBox, an object loses what
 * only a later branch declares, and one with a transform of its own has no schema to be checked by.
 */
function reasonIn(schema: Schema, schemas: Schemas) {
  const { first = [], rest } = placesOf(schema) ?? {}
  const elements = [...first, rest ?? []].flat()
  const isEither = elements.some((one) =>
    [...partsOf(one, schemas)].some((part) => branchesIn(part, schemas).length > 0),
  )
  const own: Schema[] = []
  eachWithin(elements, schemas, (one) => {
    if (one['x-transform'] !== undefined) own.push(one)
  })
  if (own.length > 0) return 'a list with an x-transform'
  return isEither ? 'a list of unions' : undefined
}

/** A list as a tuple of its first elements, as it is read where nothing else is. */
function asTuple(schema: Schema): Schema {
  const {
    items: _items,
    minItems: _least,
    maxItems: _most,
    uniqueItems: _unique,
    contains: _contains,
    minContains: _few,
    maxContains: _many,
    unevaluatedItems: _others,
    ...list
  } = schema
  return { ...list, prefixItems: placesOf(schema)?.first ?? [] }
}

/**
 * `openAPI` with every list whose first elements have a schema each as a tuple of those, where Elysia
 * would not read the others by a transform. It cuts a longer list then, and refuses a shorter one, so a
 * warning names the list. Such a list is one everywhere, as its component is.
 */
export function withPlaces(openAPI: OpenAPI): OpenAPI {
  const schemas = openAPI.components?.schemas ?? {}
  const lists: Schema[] = []
  eachSchema(openAPI, (schema) => {
    if (isRecord(schema) && isReadByPlace(schema)) lists.push(schema)
    return schema
  })
  if (lists.length === 0) return openAPI
  const tuples = new Map<Schema, string>()
  const hide = ([where, inner]: Place) => {
    eachWithin(inner, schemas, (schema) => {
      if (isReadByPlace(schema) && !tuples.has(schema)) tuples.set(schema, where)
    })
  }
  for (const list of lists) {
    const reason = reasonIn(list, schemas)
    if (reason) tuples.set(list, reason)
  }
  eachSchema(openAPI, (schema) => {
    if (isRecord(schema)) for (const place of placesIn(schema, schemas)) hide(place)
    return schema
  })
  for (const place of textsIn(openAPI)) hide(place)
  hide(['a cycle of components', namesInModules(schemas).map((name) => schemas[name])])
  // What is in a tuple is hidden as well.
  for (const list of tuples.keys()) {
    if (isRecord(list)) hide(['a tuple', placesOf(list)?.first ?? []])
  }
  const names = new Map<unknown, string>(
    Object.entries(schemas).map(([name, schema]) => [schema, name]),
  )
  for (const [list, where] of tuples) {
    const { length } = placesOf(list)?.first ?? []
    console.warn(
      `[asphodelos] ${names.get(list) ?? 'a list with prefixItems'} is a tuple of ${length}, as Elysia reads no longer or shorter one in ${where}`,
    )
  }
  return eachSchema(openAPI, (schema, written) =>
    isRecord(schema) && isRecord(written) && tuples.has(written) ? asTuple(schema) : schema,
  )
}
