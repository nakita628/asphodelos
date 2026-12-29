import { isRecord } from '../../guard/index.js'
import { refSchemaName } from '../../helper/schema.js'
import type { Schema } from '../../openapi/index.js'
import { isAsserting, isSame } from './join.js'

type Schemas = { readonly [name: string]: Schema }

/** What a schema becomes for what it is said of, `read` for its members and branches. */
type Said = (schema: Schema, read: (one: Schema) => Schema) => Schema

/**
 * `schema` as `said` has it, the same one where that says no more. A component is copied where it
 * becomes another schema.
 */
function reading(
  schema: Schema,
  said: Said,
  schemas: Schemas,
  from: readonly string[] = [],
): Schema {
  const read = (one: Schema): Schema => {
    const name = refSchemaName(one)
    if (name === null) return reading(one, said, schemas, from)
    const target = from.includes(name) ? undefined : schemas[name]
    const found = target && reading(target, said, schemas, [...from, name])
    return found === undefined || found === target ? one : found
  }
  const found = refSchemaName(schema) === null ? said(schema, read) : read(schema)
  return isSame(found, schema) ? schema : found
}

/** The members and the branches of a schema, each as `read` has it. */
function combined({ allOf, anyOf, oneOf, not }: Schema, read: (one: Schema) => Schema): Schema {
  return {
    ...(allOf ? { allOf: allOf.map(read) } : {}),
    ...(anyOf ? { anyOf: anyOf.map(read) } : {}),
    ...(oneOf ? { oneOf: oneOf.map(read) } : {}),
    ...(not ? { not: read(not) } : {}),
  }
}

function textOf(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/**
 * What is said of a name, which is a text whatever the type is: a number is there as it is spelled.
 * Python tools write a map by an `IntEnum` with the numbers.
 */
const ofText: Said = (schema, read) => {
  const { type: _type, nullable: _nullable, format, enum: members, const: only, ...others } = schema
  return {
    ...others,
    type: 'string',
    ...(format === undefined || format === 'binary' ? {} : { format }),
    ...(members ? { enum: members.map(textOf) } : {}),
    ...(only === undefined ? {} : { const: textOf(only) }),
    ...combined(schema, read),
  }
}

/** What is said of an object: the generators read no keyword without a type. */
const ofObject: Said = (schema, read) => {
  const { allOf, anyOf, oneOf, not } = schema
  if (allOf ?? anyOf ?? oneOf) return { ...schema, ...combined({ allOf, anyOf, oneOf }, read) }
  if (not || schema.enum || schema.const !== undefined || schema.type !== undefined) return schema
  return { ...schema, type: 'object' }
}

// The keywords of an object that are checked in a transform around it.
const CHECKS = ['propertyNames', 'dependentRequired', 'dependentSchemas'] as const

/** The checks of an object that a transform around it makes, by keyword. */
export function checksIn(schema: Schema): readonly string[] {
  const { patternProperties, additionalProperties, dependentRequired = {} } = schema
  const isPatterned =
    patternProperties &&
    additionalProperties === false &&
    schema['x-patternProperties-message'] !== undefined
  // A list without a name requires nothing.
  const isRequiring = Object.values(dependentRequired).some((names) => names.length > 0)
  return [
    ...(isPatterned ? ['patternProperties'] : []),
    ...CHECKS.filter((key) => key in schema && (key !== 'dependentRequired' || isRequiring)),
  ]
}

/** `schema` without those checks. The patterns stay, as they say what a property is too. */
export function withoutChecks(schema: Schema): Schema {
  const checks = checksIn(schema)
  const left = new Set([...CHECKS, ...checks.map((key) => `x-${key}-message`)])
  const entries = Object.entries(schema).filter(([key]) => !left.has(key))
  return checks.length === 0 ? schema : Object.fromEntries(entries)
}

/** What is said of an object once its `dates` are read: nothing of those, as they are no text then. */
function besideDates(dates: readonly string[]): Said {
  return (schema, read) => {
    const { properties = {}, additionalProperties, allOf, anyOf, oneOf } = schema
    const isRest = isRecord(additionalProperties)
    const names = dates.filter((name) => isRest || Object.hasOwn(properties, name))
    const open = Object.fromEntries(names.map((name): [string, Schema] => [name, {}]))
    return {
      ...schema,
      ...(names.length > 0 ? { properties: { ...properties, ...open } } : {}),
      ...combined({ allOf, anyOf, oneOf }, read),
    }
  }
}

/** An object whose dependent schemas say nothing of its `dates`, as they are checked after those. */
export function withReadDates(object: Schema, dates: readonly string[], schemas: Schemas): Schema {
  const { dependentSchemas = {} } = object
  const said = besideDates(dates)
  const entries = Object.entries(dependentSchemas).map(
    ([name, one]) => [name, reading(one, said, schemas)] as const,
  )
  const isAsWritten = entries.every(([name, one]) => one === dependentSchemas[name])
  return isAsWritten ? object : { ...object, dependentSchemas: Object.fromEntries(entries) }
}

/** The entries of a map whose value is what it has to be, `undefined` where there are none. */
function entriesOf<T>(map: unknown, is: (value: unknown) => value is T) {
  const entries = Object.entries(isRecord(map) ? map : {}).filter((entry): entry is [string, T] =>
    is(entry[1]),
  )
  return entries.length > 0 ? entries : undefined
}

function isList(value: unknown): value is readonly string[] {
  return Array.isArray(value)
}

/**
 * An object with what it says of its names, and of what others depend on, as the generators read it.
 * What says nothing goes, as an object with a check is generated in another way.
 */
export function withNames(schema: Schema, schemas: Schemas): Schema {
  const { propertyNames, dependentRequired, dependentSchemas, ...others } = schema
  if ([propertyNames, dependentRequired, dependentSchemas].every((one) => one === undefined)) {
    return schema
  }
  const names: Schema = isRecord(propertyNames) ? reading(propertyNames, ofText, schemas) : {}
  const isSaying = names.$ref !== undefined || isAsserting(names)
  const required = entriesOf(dependentRequired, isList)
  const dependent = entriesOf<Schema>(dependentSchemas, isRecord)?.map(
    ([name, one]) => [name, reading(one, ofObject, schemas)] as const,
  )
  const found: Schema = {
    ...others,
    ...(isSaying ? { propertyNames: names } : {}),
    ...(required ? { dependentRequired: Object.fromEntries(required) } : {}),
    ...(dependent ? { dependentSchemas: Object.fromEntries(dependent) } : {}),
  }
  return isSame(found, schema) ? schema : found
}
