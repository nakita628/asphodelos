import { isRecord, isSchemaArray } from '../../guard/index.js'
import { refSchemaName, schemaType } from '../../helper/schema.js'
import type { OpenAPI, Schema } from '../../openapi/index.js'
import {
  ASSERTIONS,
  isAsserting,
  isAssertion,
  isDate,
  isSame,
  requiredOf,
  typesOf,
} from './join.js'
import { eachSchema } from './walk.js'

type Schemas = { readonly [name: string]: Schema }

type Context = { readonly schemas: Schemas; readonly warnings: Set<string> }

/** `value` where it is a list, and none where it is left empty or written as anything else. */
function listOf(value: readonly Schema[] | undefined): readonly Schema[] {
  return isSchemaArray(value) ? value.filter(isRecord) : []
}

/** A schema with all that it is made of: the component it refers to, its members, its branches. */
export function partsOf(
  schema: Schema,
  schemas: Schemas,
  seen = new Set<Schema>(),
): ReadonlySet<Schema> {
  if (seen.has(schema)) return seen
  seen.add(schema)
  const target = schemas[refSchemaName(schema) ?? '']
  const { allOf, oneOf, anyOf } = schema
  for (const part of [target ? [target] : [], ...[allOf, oneOf, anyOf].map(listOf)].flat()) {
    partsOf(part, schemas, seen)
  }
  return seen
}

/** What a schema becomes for what it is said of, `read` for a schema in it. */
type Said = (schema: Schema, read: Read) => Schema

/** What a schema in another becomes: as that one does, or as `said`. */
type Read = (one: Schema, said?: Said) => Schema

/** A schema without the keywords that say nothing, as they are left empty or `required: true`. */
function withoutSlips(schema: Schema): Schema {
  const entries = Object.entries(schema)
  const said = entries.filter((entry) => !ASSERTIONS.has(entry[0]) || isAssertion(entry))
  return said.length === entries.length ? schema : Object.fromEntries(said)
}

/**
 * `schema` as `said` has it, the same one where that says no more. A component is copied where it
 * becomes another schema, and always where it `isInPlace`.
 */
function reading(schema: Schema, said: Said, schemas: Schemas, isInPlace = false): Schema {
  const visit = (one: Schema, as: Said, from: readonly string[]): Schema => {
    const name = refSchemaName(one)
    if (name !== null) {
      const target = from.includes(name) ? undefined : schemas[name]
      const found = target && visit(target, as, [...from, name])
      return found === undefined || (found === target && !isInPlace) ? one : found
    }
    const found = as(withoutSlips(one), (inner, other = as) => visit(inner, other, from))
    return isSame(found, one) ? one : found
  }
  return visit(schema, said, [])
}

/** The members and the branches of a schema, each as `read` has it. */
function combined({ allOf, anyOf, oneOf }: Schema, read: (one: Schema) => Schema): Schema {
  const each = (list: readonly Schema[]) => list.map((one) => read(one))
  return {
    ...(allOf ? { allOf: each(allOf) } : {}),
    ...(anyOf ? { anyOf: each(anyOf) } : {}),
    ...(oneOf ? { oneOf: each(oneOf) } : {}),
  }
}

function textOf(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

// What says nothing of a text: the keywords and the formats of a number, the format of a file.
const NUMERIC = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']
const OF_OTHERS = new Set(['type', 'nullable', ...NUMERIC])
const FORMATS = new Set<unknown>(['binary', 'int32', 'int64', 'float', 'double'])

/**
 * What is said of a name, which is a text whatever the type is: a number is there as it is spelled.
 * Python tools write a map by an `IntEnum` with the numbers.
 */
function ofText(schema: Schema, read: Read): Schema {
  const entries = Object.entries(schema).filter(
    ([key, value]) => !OF_OTHERS.has(key) && !(key === 'format' && FORMATS.has(value)),
  )
  const { enum: members, const: only, not } = schema
  return {
    ...Object.fromEntries(entries),
    type: 'string',
    ...(members ? { enum: members.map(textOf) } : {}),
    ...(only === undefined ? {} : { const: textOf(only) }),
    ...combined(schema, read),
    ...(not ? { not: read(not, ofRefused) } : {}),
  }
}

/** What a `not` says of a name, which one of another type never fits. */
function ofRefused(schema: Schema, read: Read): Schema {
  const { enum: members, const: only, not } = schema
  const literals = members ?? (only === undefined ? undefined : [only])
  const isOther =
    typesOf(schema)?.includes('string') === false ||
    literals?.every((value) => typeof value !== 'string') === true
  const said = ofText(schema, read)
  return isOther ? { enum: [] } : { ...said, ...(not ? { not: read(not, ofText) } : {}) }
}

/** The entries of a map whose value is what it has to be. */
function entriesOf<T>(map: unknown, is: (value: unknown) => value is T) {
  return Object.entries(isRecord(map) ? map : {}).filter((entry): entry is [string, T] =>
    is(entry[1]),
  )
}

function isList(value: unknown): value is readonly string[] {
  return Array.isArray(value)
}

// The keywords of an object that are checked in a transform around it.
const CHECKS = ['propertyNames', 'dependentRequired', 'dependentSchemas'] as const

type Check = (typeof CHECKS)[number] | 'patternProperties'

/** The checks of an object that a transform around it makes, by keyword. */
function checksIn(schema: Schema): readonly Check[] {
  const { patternProperties, additionalProperties, dependentRequired } = schema
  const isPatterned =
    patternProperties !== undefined &&
    additionalProperties === false &&
    schema['x-patternProperties-message'] !== undefined
  // A list without a name requires nothing.
  const isRequiring = entriesOf(dependentRequired, isList).some(([, names]) => names.length > 0)
  return [
    ...(isPatterned ? (['patternProperties'] as const) : []),
    ...CHECKS.filter((key) => key in schema && (key !== 'dependentRequired' || isRequiring)),
  ]
}

/** `schema` without those checks. The patterns stay, as they say what a property is too. */
function withoutChecks(schema: Schema): Schema {
  const checks = checksIn(schema)
  const left = new Set<string>([...CHECKS, ...checks.map((key) => `x-${key}-message`)])
  const entries = Object.entries(schema).filter(([key]) => !left.has(key))
  return checks.length === 0 ? schema : Object.fromEntries(entries)
}

function unchecked(schema: Schema, read: Read): Schema {
  return { ...withoutChecks(schema), ...combined(schema, read) }
}

/** What is said of an object: the generators read no keyword without a type. */
function ofObject(schema: Schema, read: Read): Schema {
  const { allOf, anyOf, oneOf, not, enum: members, const: only, type } = schema
  const isTyped = [allOf, anyOf, oneOf, not, members, only, type].some((one) => one !== undefined)
  return { ...schema, ...combined(schema, read), ...(isTyped ? {} : { type: 'object' }) }
}

// What changes a text as it is read.
const STEPS = ['trim', 'toLowerCase', 'toUpperCase', 'normalize', 'lowercase', 'uppercase']
const CHANGES = ['x-transform', ...STEPS.map((step) => `x-${step}`)]

/** Whether a scalar is another value once it is read: a date, a file, a text that is changed. */
function isConverted(part: Schema) {
  return isDate(part.format) || part.format === 'binary' || CHANGES.some((key) => key in part)
}

/**
 * Whether Elysia may have filled in a property before the check, with what cannot be told from a value
 * that was sent: a default of its component or a branch, or one that is another value once it is read.
 */
function isFilledIn(property: Schema, schemas: Schemas) {
  const parts = [...partsOf(property, schemas)]
  const isPlain = typeof property.default !== 'object' && !parts.some(isConverted)
  return property.default === undefined
    ? parts.some((part) => part.default !== undefined)
    : !isPlain
}

/** Whether a rule for names refuses any: a type does not, and so neither does a union of them. */
function isRefusing(names: Schema, schemas: Schemas) {
  return [...partsOf(names, schemas)].some((part) => {
    const { allOf: _allOf, anyOf: _anyOf, oneOf: _oneOf, ...own } = part
    return isAsserting(own)
  })
}

/**
 * An object with what it says of its names as said of a text, and with what others in it depend on where
 * the check can tell. What says nothing goes, as an object with a check is generated in another way.
 */
function withRules(schema: Schema, { schemas, warnings }: Context): Schema {
  const { propertyNames, dependentRequired, dependentSchemas, ...others } = schema
  if ([propertyNames, dependentRequired, dependentSchemas].every((one) => one === undefined)) {
    return schema
  }
  const isKnown = ([name]: readonly [string, unknown]) => {
    const property = Object.hasOwn(schema.properties ?? {}, name)
      ? schema.properties?.[name]
      : undefined
    if (!property || !isFilledIn(property, schemas)) return true
    warnings.add(
      `[asphodelos] what depends on '${name}' is not checked, as Elysia fills in its default before`,
    )
    return false
  }
  const names = isRecord(propertyNames) ? reading(propertyNames, ofText, schemas) : {}
  const required = entriesOf(dependentRequired, isList).filter(isKnown)
  const dependent = entriesOf<Schema>(dependentSchemas, isRecord).filter(isKnown)
  const found: Schema = {
    ...others,
    ...(isRefusing(names, schemas) ? { propertyNames: names } : {}),
    ...(required.length > 0 ? { dependentRequired: Object.fromEntries(required) } : {}),
    ...(dependent.length > 0 ? { dependentSchemas: Object.fromEntries(dependent) } : {}),
  }
  return isSame(found, schema) ? schema : found
}

/** The checks that are made where a value is read as `schema`: by its component, or by a branch. */
function checksOf(
  schema: Schema,
  schemas: Schemas,
  seen = new Set<Schema>(),
): readonly (readonly [Check, unknown])[] {
  if (seen.has(schema)) return []
  seen.add(schema)
  const target = schemas[refSchemaName(schema) ?? '']
  const { allOf, oneOf, anyOf } = schema
  const members = listOf(allOf)
  // None is made in an intersection.
  const inner = [target ?? [], members.length > 1 ? [] : members, listOf(oneOf), listOf(anyOf)]
  return [
    ...checksIn(schema).map((key) => [key, schema[key]] as const),
    ...inner.flat().flatMap((one) => checksOf(one, schemas, seen)),
  ]
}

/** `schema` without the checks that are made where a value is read as it is, with a warning. */
function leaveOut(schema: Schema, why: string, { schemas, warnings }: Context): Schema {
  const checks = checksOf(schema, schemas)
  if (checks.length === 0) return schema
  const keywords = [...new Set(checks.map(([key]) => key))].join(', ')
  warnings.add(
    `[asphodelos] ${keywords} of ${refSchemaName(schema) ?? 'an object'} is left out: ${why}`,
  )
  return reading(schema, unchecked, schemas)
}

/** An object with what others in it depend on written in place, as the check runs no other one. */
function withDependents(schema: Schema, context: Context): Schema {
  const entries = Object.entries(schema.dependentSchemas ?? {}).map(([name, one]) => {
    const alone = leaveOut(one, 'none is made in another check', context)
    return [name, reading(alone, ofObject, context.schemas, true)] as const
  })
  if (entries.every(([name, one]) => one === schema.dependentSchemas?.[name])) return schema
  return { ...schema, dependentSchemas: Object.fromEntries(entries) }
}

/** Whether a value that is an object may fit a schema. */
function isForObject(schema: Schema, schemas: Schemas) {
  return [...partsOf(schema, schemas)].some((part) => {
    const type = schemaType(part)
    return typesOf(part)?.includes('object') ?? (type === undefined || type === 'object')
  })
}

/**
 * The branches of a union, without the checks that only some of its objects have. TypeBox takes the
 * first branch that a value fits, and looks at no other once the check of that one fails.
 */
function inUnion(branches: readonly Schema[], context: Context): readonly Schema[] {
  const objects = branches.filter((one) => isForObject(one, context.schemas))
  const [first, ...others] = objects.map((one) => checksOf(one, context.schemas))
  if (others.every((checks) => isSame(checks, first))) return branches
  return branches.map((one) => leaveOut(one, 'another branch of the union may fit', context))
}

/** Whether a check is made anywhere in a part of a document, or in a component that it refers to. */
function isChecking(document: unknown, schemas: Schemas, seen = new Set<string>()): boolean {
  const found: Schema[] = []
  eachSchema(document, (schema) => {
    if (!isRecord(schema)) return schema
    const name = refSchemaName(schema)
    const isNew = name !== null && !seen.has(name)
    if (isNew) seen.add(name)
    const isInside = isNew && isChecking({ schema: schemas[name] }, schemas, seen)
    if (isInside || checksIn(schema).length > 0) found.push(schema)
    return schema
  })
  return found.length > 0
}

/** A schema with the checks in it where they are made, and without the others. */
function placed(schema: Schema, context: Context): Schema {
  const { allOf, oneOf, anyOf, not, ...others } = schema
  if ([allOf, oneOf, anyOf, not].every((one) => one === undefined)) return schema
  const isIntersected = isSchemaArray(allOf) && allOf.length > 1
  const members = isIntersected
    ? allOf.map((one) => leaveOut(one, 'none is made in an intersection', context))
    : allOf
  const [one, any] = [oneOf, anyOf].map((branches) =>
    isSchemaArray(branches) ? inUnion(branches, context) : branches,
  )
  const isLost = isChecking({ schema: not }, context.schemas)
  if (isLost) {
    context.warnings.add(
      '[asphodelos] a not is left out with the checks in it, as it would refuse more without them',
    )
  }
  const pairs = [
    [members, allOf],
    [one, oneOf],
    [any, anyOf],
  ] as const
  const isAsWritten = pairs.every(([now, before]) =>
    isSchemaArray(now) ? now.every((part, at) => part === before?.[at]) : now === before,
  )
  if (isAsWritten && !isLost) return schema
  return {
    ...others,
    ...(members ? { allOf: members } : {}),
    ...(one ? { oneOf: one } : {}),
    ...(any ? { anyOf: any } : {}),
    ...(not === undefined || isLost ? {} : { not }),
  }
}

/**
 * `openAPI` with the checks that a transform around an object makes: those that TypeBox has no keyword
 * for. Elysia runs it once it has read the value, so what cannot be told by then is left out.
 */
export function withChecks(openAPI: OpenAPI): OpenAPI {
  const warnings = new Set<string>()
  const each = (document: OpenAPI, write: (schema: Schema, context: Context) => Schema) => {
    const context = { schemas: document.components?.schemas ?? {}, warnings }
    return eachSchema(document, (schema) => (isRecord(schema) ? write(schema, context) : schema))
  }
  const ruled = each(openAPI, withRules)
  // The copy of a component has what is in it as it was, so that is placed once more.
  const document = isChecking(ruled, {})
    ? each(each(each(ruled, withDependents), placed), placed)
    : ruled
  for (const warning of warnings) console.warn(warning)
  return document
}

/**
 * Whether the check gets another value of a property than was sent: a date is read, an object is without
 * the keys that it does not declare, a list without those of its items, and a default is there.
 */
function isRead(property: Schema, schemas: Schemas) {
  return [...partsOf(property, schemas)].some((part) => {
    const types = [typesOf(part) ?? schemaType(part) ?? []].flat()
    const isNested = types.some((type) => type === 'object' || type === 'array')
    return isNested || isConverted(part) || part.default !== undefined
  })
}

/** The names that a schema of an object speaks of. */
function namesOf(schema: Schema, schemas: Schemas) {
  return [...partsOf(schema, schemas)].flatMap((part) =>
    [Object.keys(part.properties ?? {}), requiredOf(part)].flat(),
  )
}

/**
 * An object whose dependent schemas say nothing of what Elysia has changed by the time of the check: a
 * property that is read as another value, and how many there are.
 */
export function withReadProperties(object: Schema, { schemas, warnings }: Context): Schema {
  const { dependentSchemas, properties = {}, additionalProperties: rest } = object
  if (!dependentSchemas) return object
  const isRestRead = isRecord(rest) && isRead(rest, schemas)
  const read = Object.keys(properties).filter((name) => isRead(properties[name] ?? {}, schemas))
  const filledIn = read.filter((name) =>
    [...partsOf(properties[name] ?? {}, schemas)].some((part) => part.default !== undefined),
  )
  const isOpened = (name: string) =>
    Object.hasOwn(properties, name) ? read.includes(name) : isRestRead
  const left = (what: string) =>
    warnings.add(
      `[asphodelos] what a dependentSchemas says of ${what} is left out, as Elysia has changed it by then`,
    )
  const opened: Said = (schema, visit) => {
    const { minProperties, maxProperties, not, ...others } = schema
    const { properties: said = {}, additionalProperties: other } = schema
    const names = Object.keys(said).filter((name) => isOpened(name) && isSaying(said[name]))
    for (const name of names) left(`'${name}'`)
    const refused = not ? namesOf(not, schemas).filter(isOpened) : []
    for (const name of refused) left(`'${name}'`)
    if (minProperties !== undefined || maxProperties !== undefined) left('the number of properties')
    // What it says of any other property is said of those that it does not name.
    const isOther = isRecord(other)
    const unnamed = (isOther ? read : other === false ? filledIn : []).filter(
      (name) => !(name in said),
    )
    const open = [...names, ...unnamed].map((name): [string, Schema] => [name, {}])
    return {
      ...others,
      ...(open.length > 0 ? { properties: { ...said, ...Object.fromEntries(open) } } : {}),
      ...(isOther && isRestRead ? { additionalProperties: true } : {}),
      ...(not && refused.length === 0 ? { not } : {}),
      ...combined(schema, visit),
    }
  }
  const entries = Object.entries(dependentSchemas).map(
    ([name, one]) => [name, reading(one, opened, schemas)] as const,
  )
  const isAsWritten = entries.every(([name, one]) => one === dependentSchemas[name])
  return isAsWritten ? object : { ...object, dependentSchemas: Object.fromEntries(entries) }
}

function isSaying(schema: Schema | undefined) {
  return Object.keys(schema ?? {}).length > 0
}
