import { isRecord } from '../../guard/index.js'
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

/** What a schema becomes, when those in it have, and as it is `written` in the document. */
type Write = (schema: unknown, written: unknown) => unknown

function walk<T>(value: T, kind: Kind, write: Write): T
function walk(value: unknown, kind: Kind, write: Write): unknown {
  const isSchema = kind === 'schema'
  if (Array.isArray(value)) {
    const list: readonly unknown[] = value
    // A list of what is a map elsewhere, the `parameters` of an operation, holds no names.
    const items = list.map((item) => walk(item, isSchema ? kind : 'other', write))
    return items.some((item, index) => item !== list[index]) ? items : list
  }
  if (!isRecord(value)) return isSchema ? write(value, value) : value
  const entries = Object.entries(value).map(([key, member]) => {
    if (kind === 'schemas') return [key, walk(member, 'schema', write)] as const
    if (kind === 'names') return [key, walk(member, 'other', write)] as const
    const isData = DATA_KEYS.has(key) || DATA_MAPS.has(key) || key.startsWith('x-')
    const isFlag = typeof member === 'boolean' && FLAGS.has(key)
    return [key, isData || isFlag ? member : walk(member, kindOf(key), write)] as const
  })
  const isSame = entries.every(([key, member]) => member === value[key])
  const node = isSame ? value : Object.fromEntries(entries)
  return isSchema ? write(node, value) : node
}

/** A document with every schema in it as `write` has it, the same one where none changes. */
export function eachSchema<T>(document: T, write: Write): T {
  return walk(document, 'other', write)
}
