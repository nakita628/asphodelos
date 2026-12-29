import { isRecord, isSchemaArray, isTypeArray } from '../../guard/index.js'
import { flagsOf, isUnread } from '../../helper/pattern.js'
import { refSchemaName } from '../../helper/schema.js'
import type { Schema } from '../../openapi/index.js'
import { isDate, isFitting, isNullable, isOfFormat, isSame, patternsFor, plain } from './join.js'

/** Whether a schema takes a value, `undefined` where that is not told here. */
type Verdict = boolean | undefined

/** Tells whether a schema takes a value. */
export type Takes = (schema: Schema | boolean, value: unknown) => Verdict

function ofAll(verdicts: readonly Verdict[]): Verdict {
  if (verdicts.includes(false)) return false
  return verdicts.includes(undefined) ? undefined : true
}

function opposite(verdict: Verdict): Verdict {
  return verdict === undefined ? undefined : !verdict
}

function ofAny(verdicts: readonly Verdict[]) {
  return opposite(ofAll(verdicts.map(opposite)))
}

/** What an object says of the value of `key`: its declaration, the patterns, or any other property. */
function ofValue(key: string, value: unknown, schema: Schema, takes: Takes) {
  const { properties = {}, patternProperties = {}, additionalProperties: other = true } = schema
  const own = Object.hasOwn(properties, key) ? (properties[key] ?? []) : []
  const said = [own, patternsFor(key, schema).map(([, one]) => one)].flat()
  // One that JavaScript cannot read may match.
  const isHidden = Object.keys(patternProperties).some((pattern) => flagsOf(pattern) === undefined)
  const rest = said.length > 0 ? true : takes(other, value)
  return ofAll([...said.map((one) => takes(one, value)), isHidden ? undefined : rest])
}

function ofObject(value: { readonly [key: string]: unknown }, schema: Schema, takes: Takes) {
  const { propertyNames = true, dependentRequired = {} } = schema
  const { minProperties = 0, maxProperties = Infinity } = schema
  const keys = Object.keys(value)
  const beside = Object.entries(dependentRequired).flatMap(([key, names]) =>
    Object.hasOwn(value, key) ? names : [],
  )
  return ofAll([
    keys.length >= minProperties && keys.length <= maxProperties,
    schema.unevaluatedProperties === undefined ? true : undefined,
    beside.every((name) => Object.hasOwn(value, name)),
    ...keys.flatMap((key) => [ofValue(key, value[key], schema, takes), takes(propertyNames, key)]),
  ])
}

function ofList(value: readonly unknown[], schema: Schema, takes: Takes) {
  const { prefixItems = [], items = {}, uniqueItems = false } = schema
  // A list of them is a tuple of an older version.
  const isTuple = isSchemaArray(items)
  if (isTuple || schema.contains !== undefined || schema.unevaluatedItems !== undefined) {
    return undefined
  }
  const isRepeated = value.some((one, at) => value.slice(0, at).some((other) => isSame(one, other)))
  return ofAll([
    !(uniqueItems && isRepeated),
    ...value.map((one, at) => takes(prefixItems[at] ?? items, one)),
  ])
}

/** A text is told to be of a format for a date only, and nothing of a pattern that is not read. */
function ofText(value: string, { format, pattern }: Schema): Verdict {
  if (!isOfFormat(value, format)) return false
  const isTold = (format === undefined || isDate(format)) && !isUnread({ pattern })
  return isTold ? true : undefined
}

/** The generators take what fits several of a `oneOf`, where OpenAPI has it refused. */
function ofOne(verdicts: readonly Verdict[]): Verdict {
  return verdicts.filter((verdict) => verdict === true).length > 1 ? undefined : ofAny(verdicts)
}

type Schemas = { readonly [name: string]: Schema }

/** `known` is what was told of this very value so far, as components may lead to one in many ways. */
function verdictOf(
  written: Schema | boolean,
  value: unknown,
  schemas: Schemas,
  known = new Map<Schema, Verdict>(),
): Verdict {
  if (typeof written === 'boolean') return written
  // A nullable schema takes `null` whatever else it says.
  if (value === null && isNullable(written)) return true
  if (known.has(written)) return known.get(written)
  // One that leads back to itself says no more by that.
  known.set(written, true)
  const { const: constant, ...others } = written
  const schema = plain(others)
  const name = refSchemaName(schema)
  const isNamed = name !== null && Object.hasOwn(schemas, name)
  const isHidden = schema.if !== undefined || (schema.$ref !== undefined && !isNamed)
  const dependent = Object.entries(schema.dependentSchemas ?? {}).flatMap(([key, one]) =>
    isRecord(value) && Object.hasOwn(value, key) ? [one] : [],
  )
  const parts = [isNamed ? (schemas[name] ?? []) : [], schema.allOf ?? [], dependent].flat()
  const types = isTypeArray(schema.type) ? schema.type : schema.type && [schema.type]
  // Beside literals of its own a type or a format refuses none of them, wherever it is.
  const isListed = constant !== undefined || schema.enum !== undefined
  const read = (one: Schema) => verdictOf(one, value, schemas, known)
  const takes: Takes = (one, part) => verdictOf(one, part, schemas)
  const verdict = ofAll([
    isHidden ? undefined : true,
    isFitting(value, schema, isListed ? undefined : types),
    typeof value !== 'string' || ofText(value, isListed ? { pattern: schema.pattern } : schema),
    constant === undefined || isSame(constant, value),
    schema.enum?.some((one) => isSame(one, value)) ?? true,
    ...parts.map(read),
    schema.oneOf ? ofOne(schema.oneOf.map(read)) : true,
    schema.anyOf ? ofAny(schema.anyOf.map(read)) : true,
    schema.not === undefined ? true : opposite(read(schema.not)),
    isRecord(value) ? ofObject(value, schema, takes) : true,
    Array.isArray(value) ? ofList(value, schema, takes) : true,
  ])
  known.set(written, verdict)
  return verdict
}

/** Tells whether a schema takes a literal, with all that is in it, where `schemas` are the components. */
export function takesAmong(schemas: Schemas): Takes {
  return (schema, value) => verdictOf(schema, value, schemas)
}
