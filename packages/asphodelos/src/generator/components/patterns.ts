import { isDeepStrictEqual } from 'node:util'

import { flagsOf, isMatching } from '../../helper/pattern.js'
import type { Schema, Type } from '../../openapi/index.js'
import { isAsserting, isAssertion, isSame, join, typesOf } from './join.js'
import { flatten, withoutNotes } from './together.js'

type Schemas = { readonly [name: string]: Schema }

const TYPES = new Set<Type>(['string', 'number', 'integer', 'boolean'])

const KEYWORDS = new Set([
  'enum',
  'format',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
])

/** Whether a schema says nothing but of a text, a number or a boolean. A file is none of them. */
function isScalar(schema: Schema) {
  return (
    schema['x-transform'] === undefined &&
    schema.format !== 'binary' &&
    Object.entries(schema).every((entry) => !isAssertion(entry) || KEYWORDS.has(entry[0])) &&
    (typesOf(schema) ?? []).every((type) => TYPES.has(type))
  )
}

/** The schemas that a scalar one is made of, `undefined` for any other. */
function scalarsIn(schema: Schema, schemas: Schemas) {
  const found = flatten(schema, schemas, { from: [], isNull: false }, new Map())
  const parts = found?.parts.map((part) => part.schema)
  return parts?.every(isScalar) === true ? parts : undefined
}

function asOne(scalars: readonly Schema[]) {
  return join(scalars, false, () => undefined)
}

/** Whether a schema says nothing of the value. */
function isSilent(schema: Schema) {
  return !isAsserting(schema) && !('type' in schema || '$ref' in schema || 'x-transform' in schema)
}

/**
 * `property` held to what a pattern says of it, `undefined` where the two are no one schema. Only
 * scalars are written as one: an intersection would take more from an object, a list or a union than
 * the pattern adds. What a pattern says of itself, a `default` or a description, is not said of the
 * property.
 */
function heldTo(property: Schema, said: Schema, schemas: Schemas): Schema | undefined {
  if (isSilent(said) || isSame(property, said)) return property
  const own = scalarsIn(property, schemas)
  const more = scalarsIn(said, schemas)?.map(withoutNotes)
  // Of two that say the same the last one counts, with its message.
  const joined = own && more && asOne([...more, ...own])
  return own && isDeepStrictEqual(joined, asOne(own)) ? property : joined
}

type Pattern = readonly [pattern: string, said: Schema]

/** The patterns of an object that match a name, those that JavaScript can read. */
function patternsFor(name: string, { patternProperties = {} }: Schema): readonly Pattern[] {
  return Object.entries(patternProperties).filter(
    ([pattern]) => flagsOf(pattern) !== undefined && isMatching(name, pattern),
  )
}

type Context = {
  readonly schemas: Schemas
  /** The names that a pattern is left out for, by the pattern. */
  readonly left: Map<string, Set<string>>
}

/** `property` held to `patterns`, but for those that are no one schema with it. */
function heldToAll(
  name: string,
  property: Schema,
  patterns: readonly Pattern[],
  { schemas, left }: Context,
) {
  return patterns.reduce((own, [pattern, said]) => {
    const held = heldTo(own, said, schemas)
    if (held) return held
    left.set(pattern, (left.get(pattern) ?? new Set()).add(name))
    return own
  }, property)
}

/** An object whose patterns hold for the properties that it declares, too. */
export function withPatterns(object: Schema, context: Context): Schema {
  const { properties, patternProperties } = object
  if (!properties || !patternProperties) return object
  const entries = Object.entries(properties).map(([name, property]) => {
    const patterns = patternsFor(name, object)
    return [name, heldToAll(name, property, patterns, context)] as const
  })
  const isAsWritten = entries.every(([name, property]) => property === properties[name])
  return isAsWritten ? object : { ...object, properties: Object.fromEntries(entries) }
}

/** What the patterns of an object say of a name that it does not declare. */
export function saidByPatterns(name: string, object: Schema, context: Context) {
  const patterns = patternsFor(name, object)
  const first = patterns.find(([, said]) => !isSilent(said)) ?? patterns[0]
  if (!first) return undefined
  const others = patterns.filter((one) => one !== first)
  return heldToAll(name, first[1], others, context)
}
