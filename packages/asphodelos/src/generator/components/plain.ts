import { isRecord } from '../../guard/index.js'
import { isMatching } from '../../helper/pattern.js'
import { schemaType } from '../../helper/schema.js'
import type { OpenAPI, Schema } from '../../openapi/index.js'
import { requiredOf } from './join.js'
import { DATA_KEYS, DATA_MAPS, NAMED_KEYS } from './schemas.js'

// The keywords whose value is a schema or a list of them.
const SCHEMA_KEYS = new Set([
  'schema',
  'itemSchema',
  'items',
  'prefixItems',
  'contains',
  'propertyNames',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'additionalProperties',
  'unevaluatedProperties',
])

// Those that the generators read as `true` and `false` too.
const FLAGS = new Set(['additionalProperties', 'unevaluatedProperties'])

/** Those whose value is a map of schemas. */
const SCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  '$defs',
  'definitions',
  'schemas',
])

/**
 * What a value is: a schema or a list of them, `part` in an `allOf`, a map of schemas or of anything
 * else, or neither.
 */
type Kind = 'schema' | 'part' | 'schemas' | 'names' | 'other'

function kindOf(key: string): Kind {
  if (key === 'allOf') return 'part'
  if (SCHEMA_KEYS.has(key)) return 'schema'
  if (SCHEMA_MAPS.has(key)) return 'schemas'
  return NAMED_KEYS.has(key) ? 'names' : 'other'
}

// Keywords beside which the generators read no property.
const BESIDE = ['$ref', 'allOf', 'oneOf', 'anyOf', 'not', 'enum', 'const'] as const

/**
 * An object with a declaration of every name it requires, as the generators read a `required` with
 * the property it names. What the object says of any other property holds for one that it does not
 * declare. One that declares none allows any other still, which it says as it declares some now. As a
 * part of an `allOf` it leaves that to the others.
 */
function withRequired(schema: Schema, isPart: boolean): Schema {
  const { properties = {}, patternProperties, additionalProperties: other } = schema
  const names = requiredOf(schema).filter((name) => !Object.hasOwn(properties, name))
  const isObject = schemaType(schema) === 'object' && BESIDE.every((key) => !(key in schema))
  if (names.length === 0 || !isObject) return schema
  const patterns = Object.entries(patternProperties ?? {})
  const added = names.map((name): readonly [string, Schema] => {
    const said = patterns.find(([pattern]) => isMatching(name, pattern))?.[1] ?? other
    if (typeof said === 'object') return [name, said]
    return [name, said === false ? { enum: [] } : {}]
  })
  const isOpen = !isPart && other === undefined && Object.keys(properties).length === 0
  return {
    ...schema,
    properties: { ...properties, ...Object.fromEntries(added) },
    ...(isOpen ? { additionalProperties: true } : {}),
  }
}

/** A schema in keywords that the generators read, where those in it already are. */
function plain(schema: unknown, isPart: boolean) {
  if (typeof schema === 'boolean') return schema ? {} : { enum: [] }
  return isRecord(schema) ? withRequired(schema, isPart) : schema
}

function read<T>(value: T, kind: Kind): T
function read(value: unknown, kind: Kind): unknown {
  if (Array.isArray(value)) {
    const list: readonly unknown[] = value
    // A list of what is a map elsewhere, the `parameters` of an operation, holds no names.
    const isList = kind === 'schema' || kind === 'part'
    const items = list.map((item) => read(item, isList ? kind : 'other'))
    return items.some((item, index) => item !== list[index]) ? items : list
  }
  const isSchema = kind === 'schema' || kind === 'part'
  if (!isRecord(value)) return isSchema ? plain(value, kind === 'part') : value
  // A `not` that is `false` refuses nothing. The generators read no other keyword beside a `not`.
  const members = Object.entries(value).filter(
    ([key, member]) => !(isSchema && key === 'not' && member === false),
  )
  const entries = members.map(([key, member]) => {
    if (kind === 'schemas') return [key, read(member, 'schema')] as const
    if (kind === 'names') return [key, read(member, 'other')] as const
    const isData = DATA_KEYS.has(key) || DATA_MAPS.has(key) || key.startsWith('x-')
    const isFlag = typeof member === 'boolean' && FLAGS.has(key)
    return [key, isData || isFlag ? member : read(member, kindOf(key))] as const
  })
  const isSame =
    entries.length === Object.keys(value).length &&
    entries.every(([key, member]) => member === value[key])
  const node = isSame ? value : Object.fromEntries(entries)
  return isSchema ? plain(node, kind === 'part') : node
}

/**
 * `openAPI` with every schema written in keywords that the generators read. They would take a schema
 * that is `false` for one that is not there. OpenAPI 3.1 has it as one that no value fits, which is
 * an `enum` without a member, and `true` as one that any value does.
 */
export function withPlainSchemas(openAPI: OpenAPI): OpenAPI {
  return read(openAPI, 'other')
}
