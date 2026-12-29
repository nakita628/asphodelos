import { isRecord } from '../../guard/index.js'
import type { OpenAPI } from '../../openapi/index.js'
import { DATA_KEYS, DATA_MAPS, NAMED_KEYS } from './schemas.js'

// The keywords whose value is a schema or a list of them.
const SCHEMA_KEYS = new Set([
  'schema',
  'itemSchema',
  'items',
  'prefixItems',
  'contains',
  'propertyNames',
  'allOf',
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

/** What a value is: a schema or a list of them, a map of schemas or of anything else, or neither. */
type Kind = 'schema' | 'schemas' | 'names' | 'other'

function kindOf(key: string): Kind {
  if (SCHEMA_KEYS.has(key)) return 'schema'
  if (SCHEMA_MAPS.has(key)) return 'schemas'
  return NAMED_KEYS.has(key) ? 'names' : 'other'
}

/** A schema in keywords that the generators read, where those in it already are. */
function plain(schema: unknown) {
  if (typeof schema !== 'boolean') return schema
  return schema ? {} : { enum: [] }
}

function read<T>(value: T, kind: Kind): T
function read(value: unknown, kind: Kind): unknown {
  if (Array.isArray(value)) {
    const list: readonly unknown[] = value
    // A list of what is a map elsewhere, the `parameters` of an operation, holds no names.
    const items = list.map((item) => read(item, kind === 'schema' ? kind : 'other'))
    return items.some((item, index) => item !== list[index]) ? items : list
  }
  if (!isRecord(value)) return kind === 'schema' ? plain(value) : value
  // A `not` that is `false` refuses nothing. The generators read no other keyword beside a `not`.
  const members = Object.entries(value).filter(
    ([key, member]) => !(kind === 'schema' && key === 'not' && member === false),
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
  return kind === 'schema' ? plain(node) : node
}

/**
 * `openAPI` with every schema written in keywords that the generators read. They would take a schema
 * that is `false` for one that is not there. OpenAPI 3.1 has it as one that no value fits, which is
 * an `enum` without a member, and `true` as one that any value does.
 */
export function withPlainSchemas(openAPI: OpenAPI): OpenAPI {
  return read(openAPI, 'other')
}
