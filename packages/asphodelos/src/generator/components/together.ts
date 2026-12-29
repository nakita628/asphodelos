import { isRecord, isSchemaArray, isTypeArray } from '../../guard/index.js'
import { refSchemaName } from '../../helper/schema.js'
import { normalizeBounds, stringPatternFrom } from '../../helper/typebox.js'
import type { OpenAPI, Schema, Type } from '../../openapi/index.js'
import { DATA_KEYS, DATA_MAPS, NAMED_KEYS } from './schemas.js'

type Context = {
  readonly schemas: { readonly [name: string]: Schema }
  /** The components whose copy this schema is in: a copy never holds itself. */
  readonly within: ReadonlySet<string>
  /** How many copies this schema is in, one inside another. */
  readonly depth: number
  readonly warned: Set<string>
}

// A copy inside a copy is written out along every way that leads to it, so components that all
// name one another with keywords would grow without end.
const MAX_DEPTH = 3

function isNumber(value: unknown) {
  return typeof value === 'number'
}

function isString(value: unknown) {
  return typeof value === 'string'
}

function isBoolean(value: unknown) {
  return typeof value === 'boolean'
}

function isNames(value: unknown): value is readonly string[] {
  return Array.isArray(value)
}

function isSchema(value: unknown) {
  return isRecord(value) || isBoolean(value)
}

// What a schema says of the value, as far as the generators check it: the keywords, with what each
// is written as. Written as anything else it says nothing: `required: true` on a property, a
// keyword left empty in YAML. `type` is not listed, as alone beside a `$ref` it only repeats the
// type of the component.
const ASSERTIONS: ReadonlyMap<string, (value: unknown) => boolean> = new Map(
  [
    { is: () => true, keywords: ['const'] },
    { is: isBoolean, keywords: ['uniqueItems'] },
    { is: isString, keywords: ['format', 'pattern', 'x-startsWith', 'x-includes', 'x-endsWith'] },
    { is: isNumber, keywords: ['minLength', 'maxLength', 'minimum', 'maximum', 'multipleOf'] },
    { is: isNumber, keywords: ['minItems', 'maxItems', 'minContains', 'maxContains'] },
    { is: isNumber, keywords: ['minProperties', 'maxProperties'] },
    {
      is: (value: unknown) => isNumber(value) || isBoolean(value),
      keywords: ['exclusiveMinimum', 'exclusiveMaximum'],
    },
    { is: isNames, keywords: ['enum', 'required', 'prefixItems', 'allOf', 'anyOf', 'oneOf'] },
    { is: isRecord, keywords: ['properties', 'patternProperties'] },
    { is: isRecord, keywords: ['dependentRequired', 'dependentSchemas'] },
    { is: isSchema, keywords: ['additionalProperties', 'propertyNames', 'contains', 'not'] },
    { is: (value: unknown) => isSchema(value) || isNames(value), keywords: ['items'] },
  ].flatMap(({ is, keywords }) => keywords.map((keyword) => [keyword, is] as const)),
)

/** Whether an entry of a schema is something it says of the value. */
function isAssertion([key, value]: readonly [string, unknown]) {
  return ASSERTIONS.get(key)?.(value) === true
}

function isAsserting(schema: Schema) {
  return Object.entries(schema).some(isAssertion)
}

function isSame(a: unknown, b: unknown) {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

const NULLABLE = { nullable: true } as const

function isNullable(schema: Schema) {
  return schema.nullable === true || (isTypeArray(schema.type) && schema.type.includes('null'))
}

/** Whether `null` fails a schema that does not say it is nullable. */
function isRefusingNull(schema: Schema) {
  return schema.type !== undefined || (schema.enum !== undefined && !schema.enum.includes(null))
}

/** The types a schema names, without `null`, which {@link isNullable} answers for. */
function typesOf(schema: Schema): readonly Type[] | undefined {
  if (schema.type === undefined) return undefined
  const listed = isTypeArray(schema.type) ? schema.type : [schema.type]
  return listed.filter((type) => type !== 'null')
}

/** The types two schemas both allow, `undefined` when neither names one. */
function commonTypes(a: readonly Type[] | undefined, b: readonly Type[] | undefined) {
  if (a === undefined || b === undefined) return a ?? b
  const numbers = new Set<Type>(['integer', 'number'])
  const common = a.flatMap((type): readonly Type[] => {
    if (b.includes(type)) return [type]
    // An integer is a number, so one of each leaves the integers.
    return numbers.has(type) && b.some((other) => numbers.has(other)) ? ['integer'] : []
  })
  return [...new Set(common)]
}

function ofNumbers(pick: (a: number, b: number) => number) {
  return (a: unknown, b: unknown) =>
    typeof a === 'number' && typeof b === 'number' ? pick(a, b) : undefined
}

function ofLists(pick: (a: readonly unknown[], b: readonly unknown[]) => readonly unknown[]) {
  return (a: unknown, b: unknown) => (Array.isArray(a) && Array.isArray(b) ? pick(a, b) : undefined)
}

/** `int32` is a range inside `int64`; any other two formats are not one format. */
function bothFormats(a: unknown, b: unknown) {
  const widths = new Set<unknown>(['int32', 'int64'])
  return widths.has(a) && widths.has(b) ? 'int32' : undefined
}

/** Joins what two schemas say of one nested value, `undefined` when it cannot be one schema. */
type Nest = (a: unknown, b: unknown) => unknown

/** Whether a nested schema allows any value. */
function isOpen(schema: unknown) {
  return schema === true || (isRecord(schema) && Object.keys(schema).length === 0)
}

const bothLists = ofLists((a, b) => [...new Set([...a, ...b])])

/** The entries of two maps, those under one key made one by `pick`. */
function bothMaps(a: unknown, b: unknown, pick: Nest) {
  if (!isRecord(a) || !isRecord(b)) return undefined
  const entries = [...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => {
    if (!Object.hasOwn(a, key)) return [key, b[key]] as const
    return [key, Object.hasOwn(b, key) ? pick(a[key], b[key]) : a[key]] as const
  })
  return entries.some(([, value]) => value === undefined) ? undefined : Object.fromEntries(entries)
}

/** What an object says of a property: its declaration, or else what any other property may be. */
function saidOf(schema: Schema, name: string): unknown {
  if (Object.hasOwn(schema.properties ?? {}, name)) return schema.properties?.[name]
  const others = schema.additionalProperties ?? true
  return others === true ? {} : others
}

/** The properties of either object, each held to what both say of it: a closed one allows no more. */
function bothProperties(a: Schema, b: Schema, nest: Nest) {
  const names = new Set([...Object.keys(a.properties ?? {}), ...Object.keys(b.properties ?? {})])
  const entries = [...names].map((key) => [key, nest(saidOf(a, key), saidOf(b, key))] as const)
  return entries.some(([, value]) => value === undefined) ? undefined : Object.fromEntries(entries)
}

const larger = ofNumbers(Math.max)
const smaller = ofNumbers(Math.min)

// How two values of a keyword are written as one that holds a value to both, `undefined` when they
// cannot be. Two values of a keyword that is not listed never are.
const COMBINE: ReadonlyMap<string, (a: unknown, b: unknown, nest: Nest) => unknown> = new Map([
  ['minimum', larger],
  ['exclusiveMinimum', larger],
  ['minLength', larger],
  ['minItems', larger],
  ['minProperties', larger],
  ['maximum', smaller],
  ['exclusiveMaximum', smaller],
  ['maxLength', smaller],
  ['maxItems', smaller],
  ['maxProperties', smaller],
  ['uniqueItems', () => true],
  ['format', bothFormats],
  ['enum', ofLists((a, b) => a.filter((value) => b.some((other) => isSame(value, other))))],
  ['required', bothLists],
  ['dependentRequired', (a, b) => bothMaps(a, b, bothLists)],
  ['dependentSchemas', bothMaps],
  ['propertyNames', (a, b, nest) => nest(a, b)],
  ['items', (a, b, nest) => nest(a, b)],
  ['additionalProperties', (a, b, nest) => a !== false && b !== false && nest(a, b)],
] satisfies [string, (a: unknown, b: unknown, nest: Nest) => unknown][])

/** One schema that holds a value to both, `undefined` when it cannot be written. */
function both(a: Schema, b: Schema, nest: Nest): Schema | undefined {
  const left: { readonly [keyword: string]: unknown } = a
  const right: { readonly [keyword: string]: unknown } = b
  const shared = Object.keys(a).filter((key) => ASSERTIONS.has(key) && right[key] !== undefined)
  const hasProperties = a.properties !== undefined || b.properties !== undefined
  const keywords = new Set([...shared, ...(hasProperties ? ['properties'] : [])])
  const combined = [...keywords].map((key) => {
    const value =
      key === 'properties'
        ? bothProperties(a, b, nest)
        : isSame(left[key], right[key])
          ? right[key]
          : COMBINE.get(key)?.(left[key], right[key], nest)
    return { key, value, message: `x-${key}-message` }
  })
  if (combined.some(({ value }) => value === undefined)) return undefined
  // The message written for a keyword goes with the value it was written for. A value made of two
  // has that of either.
  const texts = combined
    .filter(({ message }) => message in left || message in right)
    .map(({ key, value, message }) => {
      const kept = [right, left].find((side) => isSame(side[key], value))
      return [message, kept ? kept[message] : (right[message] ?? left[message])] as const
    })
  const joined = {
    ...a,
    ...b,
    ...Object.fromEntries(combined.map(({ key, value }) => [key, value])),
    ...Object.fromEntries(texts),
  }
  return Object.fromEntries(Object.entries(joined).filter(([, value]) => value !== undefined))
}

/** The JSON type of a literal; a whole number is an `integer`. */
function jsonType(value: unknown): Type {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  if (typeof value === 'string') return 'string'
  return typeof value === 'boolean' ? 'boolean' : 'object'
}

function isMatching(value: string, pattern: string) {
  try {
    return new RegExp(pattern, 'u').test(value)
  } catch {
    // A pattern written for another dialect says nothing here.
    return true
  }
}

/** Whether a number is whole, but for what a division of fractions leaves (`0.3 / 0.1`). */
function isWhole(value: number) {
  return Math.abs(value - Math.round(value)) < 1e-9
}

function requiredOf(schema: Schema) {
  return isNames(schema.required) ? schema.required : []
}

/** Whether a literal is inside the bounds a schema sets for a value of its type. */
function isInBounds(value: unknown, schema: Schema) {
  if (typeof value === 'number') {
    const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = normalizeBounds(schema)
    return (
      value >= (minimum ?? -Infinity) &&
      value <= (maximum ?? Infinity) &&
      value > (exclusiveMinimum ?? -Infinity) &&
      value < (exclusiveMaximum ?? Infinity) &&
      (schema.multipleOf === undefined || isWhole(value / schema.multipleOf))
    )
  }
  if (typeof value === 'string') {
    // Characters, as JSON Schema counts them, not the code units of `value.length`.
    const length = value.match(/./gsu)?.length ?? 0
    return (
      length >= (schema.minLength ?? 0) &&
      length <= (schema.maxLength ?? Infinity) &&
      (schema.pattern === undefined || isMatching(value, schema.pattern))
    )
  }
  if (Array.isArray(value)) {
    return value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity)
  }
  return !isRecord(value) || requiredOf(schema).every((key) => Object.hasOwn(value, key))
}

/**
 * Whether a literal one schema gives — a member of its `enum`, its `default`, its `example` —
 * still fits the schema it is joined into, which `types` are the types of.
 */
function isFitting(value: unknown, schema: Schema, types: readonly Type[] | undefined) {
  const type = jsonType(value)
  const isTyped =
    types === undefined || types.includes(type) || (type === 'integer' && types.includes('number'))
  return isTyped && isInBounds(value, schema)
}

// Enough of a string format to tell a literal that is not one.
const FORMATS: ReadonlyMap<unknown, RegExp> = new Map([
  ['date', /^\d{4}-\d{2}-\d{2}$/u],
  ['date-time', /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/iu],
  ['time', /^\d{2}:\d{2}:\d{2}/u],
  ['email', /@/u],
  ['uuid', /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu],
  ['uri', /^[a-z][a-z\d+.-]*:/iu],
])

function isOfFormat(value: unknown, format: Schema['format']) {
  return typeof value !== 'string' || FORMATS.get(format)?.test(value) !== false
}

/**
 * `schema` with each check in one spelling: a `const` as an `enum` of one, boolean exclusive bounds
 * as numbers, what a string starts with, includes and ends with as a `pattern`.
 */
function plain(written: Schema): Schema {
  const entries = Object.entries(written)
  const schema: Schema = Object.fromEntries(
    entries.filter((entry) => !ASSERTIONS.has(entry[0]) || isAssertion(entry)),
  )
  const { const: literal, pattern: _pattern, minimum: _min, maximum: _max, ...rest } = schema
  const message = schema['x-const-message']
  const { exclusiveMinimum: _over, exclusiveMaximum: _under, ...unbounded } = rest
  const { 'x-startsWith': _start, 'x-includes': _part, 'x-endsWith': _end, ...own } = unbounded
  const checks = { ...normalizeBounds(schema), pattern: stringPatternFrom(schema) }
  return {
    ...own,
    ...Object.fromEntries(Object.entries(checks).filter(([, check]) => check !== undefined)),
    ...(literal === undefined ? {} : Object.fromEntries([['enum', [literal]]])),
    ...(literal === undefined || message === undefined ? {} : { 'x-enum-message': message }),
  }
}

/** One of the schemas that hold together, and the components it was reached through. */
type Part = { readonly schema: Schema; readonly from: readonly string[] }

/**
 * `own`, written beside `held`. What it says of any other property, `additionalProperties`, starts
 * past the properties declared there: read apart, it would refuse the component's own.
 */
function beyond(own: Schema, held: readonly Part[]): Schema {
  const names = held.flatMap(({ schema }) => Object.keys(schema.properties ?? {}))
  if (own.additionalProperties === undefined || names.length === 0) return own
  const declared = Object.fromEntries(names.map((name): [string, Schema] => [name, {}]))
  return { ...own, properties: { ...declared, ...own.properties } }
}

/**
 * The schemas that hold together in `schema`, none with a `$ref` or an `allOf` of its own: the
 * component a `$ref` names, the members of an `allOf`, and what is written beside them. `undefined`
 * when a `$ref` names no component, or one on the way to it. A component `seen` before says nothing
 * new, unless only now it refuses `null`.
 */
function flatten(
  schema: Schema,
  schemas: Context['schemas'],
  { from, isNull }: { readonly from: readonly string[]; readonly isNull: boolean },
  seen: Map<string, boolean>,
): readonly Part[] | undefined {
  const { $ref, allOf, ...own } = schema
  const name = refSchemaName(schema)
  const target = name !== null && Object.hasOwn(schemas, name) ? schemas[name] : undefined
  if ($ref !== undefined && (name === null || !target || from.includes(name))) return undefined
  // `nullable` beside a reference is said of all it stands for.
  const isHeldNull = isNull || isNullable(own)
  const isSeen = name !== null && seen.has(name) && (isHeldNull || seen.get(name) === false)
  const groups = [
    ...(target && name !== null && !isSeen
      ? [flatten(target, schemas, { from: [...from, name], isNull: isHeldNull }, seen)]
      : []),
    ...membersOf(allOf).map((member) =>
      flatten(member, schemas, { from, isNull: isHeldNull }, seen),
    ),
  ]
  if (name !== null && !isSeen) seen.set(name, isHeldNull)
  if (!groups.every((group) => group !== undefined)) return undefined
  const held = groups.flat()
  const part = beyond(plain(own), held)
  return [...held, { schema: isNull ? { ...part, ...NULLABLE } : part, from }]
}

/** The members of an `allOf` that say anything: a boolean, or one left empty, does not. */
function membersOf(allOf: Schema['allOf']): readonly Schema[] {
  return isSchemaArray(allOf) ? allOf.filter(isRecord) : []
}

function isUnion(schema: Schema) {
  return [schema.oneOf, schema.anyOf, schema.not].some((value) => value !== undefined)
}

/** Whether the generators read a schema by one keyword, past the others written beside it. */
function isOpaque(schema: Schema) {
  return isUnion(schema) || schema['x-transform'] !== undefined
}

function isDate(format: unknown) {
  return format === 'date' || format === 'date-time'
}

// The checks that a schema is rendered without, for what it is rendered from: a `t.Date`, a
// `t.File`, a `t.Tuple`.
const HIDDEN: readonly {
  readonly isHiding: (schema: Schema) => boolean
  readonly keywords: readonly string[]
}[] = [
  { isHiding: ({ format }) => isDate(format), keywords: ['pattern', 'minLength', 'maxLength'] },
  { isHiding: ({ format }) => format === 'binary', keywords: ['pattern'] },
  {
    isHiding: ({ prefixItems }) => prefixItems !== undefined,
    keywords: ['items', 'minItems', 'maxItems', 'uniqueItems', 'contains'],
  },
]

/** Whether a check that one part is rendered with goes with what another makes of the schema. */
function isHidden(parts: readonly Schema[], joined: Schema) {
  return HIDDEN.some(
    ({ isHiding, keywords }) =>
      isHiding(joined) &&
      parts.some((part) => !isHiding(part) && keywords.some((keyword) => keyword in part)),
  )
}

/** One schema for `parts`, which all hold for a value, `undefined` when it cannot be written. */
function join(parts: readonly Schema[], isNull: boolean, nest: Nest): Schema | undefined {
  const types = parts.map(typesOf).reduce(commonTypes)
  const joined = parts
    .map(({ type: _type, nullable: _nullable, ...part }): Schema => part)
    .reduce<Schema | undefined>((acc, part) => acc && both(acc, part, nest), {})
  if (!joined || types?.length === 0) return undefined
  if (joined.enum === undefined && isHidden(parts, joined)) return undefined
  const isNullKept =
    isNull ||
    (parts.some(isNullable) && parts.every((part) => isNullable(part) || !isRefusingNull(part)))
  // A literal is all the generators check where there is one, so it answers to the rest here.
  const { enum: listed, default: fallback, example, examples, ...rest } = joined
  const allowed = isNullKept && types ? [...types, 'null' as const] : types
  const literals = listed?.filter(
    (value) => isFitting(value, rest, allowed) && isOfFormat(value, rest.format),
  )
  if (literals?.length === 0) return undefined
  const isKept = (value: unknown) =>
    value !== undefined &&
    isFitting(value, rest, allowed) &&
    (literals?.some((literal) => isSame(literal, value)) ?? true)
  const samples = Array.isArray(examples) ? examples.filter(isKept) : examples
  const isShown = Array.isArray(samples) ? samples.length > 0 : samples !== undefined
  const [type, ...others] = types ?? []
  return {
    ...(type === undefined ? {} : { type: others.length > 0 ? [type, ...others] : type }),
    ...rest,
    ...(literals ? { enum: literals } : {}),
    ...(isKept(fallback) ? { default: fallback } : {}),
    ...(isKept(example) ? { example } : {}),
    ...(isShown ? { examples: samples } : {}),
    ...(isNullKept ? { nullable: true } : {}),
  }
}

// The keywords a schema is rendered from. One without any is `t.Unknown()`, whatever else it says.
const RENDERED = [
  '$ref',
  'type',
  'enum',
  'const',
  'properties',
  'additionalProperties',
  'items',
  'prefixItems',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'x-transform',
]

function isRendered(schema: Schema) {
  return RENDERED.some((key) => key in schema)
}

/**
 * Whether a property says what only another declaration of it lets the generators check: a keyword
 * without a type, a name it requires and does not declare, or either further inside.
 */
function isNarrowing(property: unknown): boolean {
  if (!isRecord(property)) return false
  const { properties, items, additionalProperties }: Schema = property
  if (!isRendered(property)) return isAsserting(property)
  return (
    requiredOf(property).some((name) => !Object.hasOwn(properties ?? {}, name)) ||
    [...Object.values(properties ?? {}), items, additionalProperties].some(isNarrowing)
  )
}

/** A schema written together with others, and the parts it stands for, where they are known. */
type Member = { readonly schema: Schema; readonly parts: readonly Part[] | undefined }

function isEvery(member: Member, is: (part: Schema) => boolean) {
  return member.parts?.every(({ schema }) => is(schema)) === true
}

function isSome(member: Member, is: (part: Schema) => boolean) {
  return member.parts?.some(({ schema }) => is(schema)) === true
}

/** Whether a member is an object with properties, or a schema an intersection takes as it is. */
function isObject(member: Member) {
  return (
    !member.parts ||
    isSome(member, isUnion) ||
    (isSome(member, (part) => 'properties' in part || 'additionalProperties' in part) &&
      isEvery(
        member,
        (part) => !isOpaque(part) && (typesOf(part) ?? []).every((type) => type === 'object'),
      ))
  )
}

/**
 * Whether `t.Intersect` holds a value to every member of an `allOf`. It does for objects, unless
 * one narrows or requires a property that another declares: each is checked on its own, so the
 * narrowing alone renders nothing. Objects that both give a property its type stay an intersection:
 * copied out, the traits a large document composes its objects of would be written for each of them.
 */
function isIntersection(members: readonly Member[]) {
  const written = members.map(({ parts }) => (parts ?? []).map(({ schema }) => schema))
  const declared = written.map((parts) =>
    parts.flatMap(({ properties }) => Object.entries(properties ?? {})),
  )
  const names = declared.map((properties) => new Set(properties.map(([name]) => name)))
  const isDeclaredElsewhere = (name: string, index: number) =>
    names.some((own, other) => other !== index && own.has(name))
  return members.every(
    (member, index) =>
      isObject(member) &&
      !declared[index]?.some(
        ([name, property]) => isDeclaredElsewhere(name, index) && isNarrowing(property),
      ) &&
      !written[index]
        ?.flatMap(requiredOf)
        .some((name) => !names[index]?.has(name) && isDeclaredElsewhere(name, index)),
  )
}

/** Whether a part renders none of its keywords: `{ maximum: 5 }`, an object that only requires. */
function isBare(part: Schema) {
  const checked = ['properties', 'additionalProperties', 'minProperties', 'maxProperties']
  return !isRendered(part) || (part.type === 'object' && !checked.some((key) => key in part))
}

/** Whether TypeBox refuses a part in an intersection, as Elysia reads it through a transform. */
function isTransform(part: Schema) {
  const [type, ...others] = typesOf(part) ?? []
  // A union of it with `null` or with another type is no transform itself.
  if (isNullable(part) || others.length > 0 || part.enum) return false
  const steps = ['x-trim', 'x-toLowerCase', 'x-toUpperCase', 'x-normalize', 'x-lowercase']
  const isRead = isDate(part.format) || [...steps, 'x-uppercase'].some((key) => key in part)
  return part['x-transform'] !== undefined || type === 'integer' || (type === 'string' && isRead)
}

/** Whether a part is a scalar that is no string, which becomes a transform where it is text. */
function isCoerced(part: Schema) {
  const scalars = new Set<Type>(['integer', 'number', 'boolean'])
  return (
    typesOf(part)?.some((type) => scalars.has(type)) === true ||
    part.enum?.some((value) => typeof value !== 'string') === true
  )
}

function isScalar(part: Schema) {
  const types = typesOf(part) ?? []
  return !isUnion(part) && !types.some((type) => type === 'object' || type === 'array')
}

/** Whether the members cannot be intersected; scalars without a component never needed to be. */
function isRefused(members: readonly Member[]) {
  const isInline = members.every(
    (member) => member.schema.$ref === undefined && isEvery(member, isScalar),
  )
  return members.some(
    (member) => isSome(member, isTransform) || (isInline && isSome(member, isCoerced)),
  )
}

/** Whether a member names a type that the others hold the value to already. */
function isRepeated(member: Schema, others: readonly Member[]) {
  if (!others.every(({ parts }) => parts !== undefined)) return false
  const parts = others.flatMap((other) => other.parts ?? []).map(({ schema }) => schema)
  const types = parts.map(typesOf).reduce(commonTypes, undefined)
  const isNullLeft = parts.every((part) => isNullable(part) || !isRefusingNull(part))
  return (
    types !== undefined &&
    isSame(commonTypes(types, typesOf(member)), types) &&
    (isNullable(member) || !isNullLeft)
  )
}

/** What a schema refers to: the name of a component, or a pointer to anywhere else. */
function refName(schema: Schema) {
  return refSchemaName(schema) ?? schema.$ref
}

/** Reports, once per text, what is left out of the schema that `members` are written in. */
function warnLeftOut(
  members: readonly Member[],
  isLeftOut: (member: Member) => boolean,
  warned: Set<string>,
) {
  const names = members.flatMap(({ schema }) => refName(schema) ?? [])
  const keywords = members.filter(isLeftOut).flatMap(({ schema }) => {
    const said = refName(schema) ?? Object.keys(schema).filter((key) => ASSERTIONS.has(key))
    return said.length > 0 ? said : 'type'
  })
  if (keywords.length === 0) return
  const message = `[asphodelos] ${[...new Set(keywords)].join(', ')} written with ${names.join(', ') || 'other keywords'} is left out: they cannot be generated as one schema`
  if (warned.has(message)) return
  warned.add(message)
  console.warn(message)
}

/**
 * What is written beside a reference or an `allOf`, in two: the keywords that hold for the value,
 * with the messages written for them, and what describes the schema as a whole.
 */
function split(own: Schema): readonly [keywords: Schema, rest: Schema] {
  const entries = Object.entries(own)
  const said = new Set(entries.filter(isAssertion).map(([key]) => key))
  const isKeyword = (key: string) =>
    said.has(/^x-(.+)-message$/u.exec(key)?.[1] ?? key) || (key === 'type' && said.size > 0)
  return [
    Object.fromEntries(entries.filter(([key]) => isKeyword(key))),
    Object.fromEntries(entries.filter(([key]) => !isKeyword(key) && !ASSERTIONS.has(key))),
  ]
}

// What a reference cannot carry: beside one, the generators do not read it.
const EFFECTS = ['default', 'x-error-message', 'x-readonly'] as const

/**
 * One schema for `members`, with the components they name copied in, and for the keywords and the
 * description written beside them; `undefined` when there is none.
 */
function copy(
  members: readonly Member[],
  own: { readonly keywords: Schema; readonly beside: Schema },
  context: Context,
): Schema | undefined {
  const { within, depth } = context
  const parts = members.flatMap((member) => member.parts ?? [])
  const copied = new Set(parts.flatMap(({ from }) => from))
  const isWritable =
    members.every((member) => member.parts !== undefined) &&
    !parts.some(({ schema }) => isOpaque(schema)) &&
    ![...copied].some((component) => within.has(component)) &&
    (copied.size === 0 || depth < MAX_DEPTH)
  if (!isWritable) return undefined
  const nest: Nest = (a, b) => {
    // Nothing generated refuses every value, as `false` does.
    if (a !== b && (a === false || b === false)) return undefined
    if (isOpen(b)) return a
    if (isOpen(a)) return b
    if (isSame(a, b)) return a
    if (!isRecord(a) || !isRecord(b)) return undefined
    const isDeeper = a.$ref !== undefined && b.$ref !== undefined
    const inner = { ...context, within: new Set([...within, ...copied]) }
    return together({ allOf: [a, b] }, { ...inner, depth: isDeeper ? depth + 1 : depth }, true)
  }
  // The components are read here for the first time; the rest of the schema already is.
  const read = ({ schema, from }: Part): Schema =>
    from.length === 0
      ? schema
      : visitNested(schema, { ...context, within: new Set([...within, ...from]), depth: depth + 1 })
  return join(
    [...parts.map(read), beyond(plain(own.keywords), parts), plain(own.beside)],
    isNullable(own.beside),
    nest,
  )
}

/** What is written together in a schema. */
type Group = {
  /** What says something of the value: a component, a member of an `allOf`, the keywords beside. */
  readonly members: readonly Member[]
  /** The keywords beside, where there are any. */
  readonly keywords: Schema | undefined
  /** What describes the schema as a whole. */
  readonly beside: Schema
}

/** What is written together in `schema`, `undefined` where it is written alone. */
function gather(schema: Schema, schemas: Context['schemas']): Group | undefined {
  const { $ref, allOf, ...own } = schema
  const name = refSchemaName(schema)
  // Nor does anything go with a reference to anything but a component, which no generator reads.
  if ($ref === undefined ? allOf === undefined : name === null) return undefined
  const [said, rest] = split(own)
  const keywords = isAsserting(said) ? said : undefined
  const written = [
    ...(name === null ? [] : [{ $ref }]),
    ...membersOf(allOf),
    ...(keywords ? [keywords] : []),
  ].map((member): Member => {
    const parts = flatten(member, schemas, { from: [], isNull: false }, new Map())
    return { schema: member, parts }
  })
  if (written.length < 2) return undefined
  const asserting = written.filter(
    (member) => member.schema.$ref !== undefined || isAsserting(member.schema),
  )
  const members = written.filter(
    (member) =>
      asserting.includes(member) ||
      (member.schema.type !== undefined && !isRepeated(member.schema, asserting)),
  )
  // A member with nothing to check (a `description`, a `default`) speaks for the schema. So does a
  // `type` alone, but where a component names one.
  const notes = written.filter((member) => !members.includes(member))
  const annotations = [...notes.map((member) => split(member.schema)[1]), rest].map(
    ({ type: _type, nullable: _nullable, ...others }): Schema => others,
  )
  const hasComponent = written.some((member) => member.schema.$ref !== undefined)
  const type = hasComponent || rest.type === undefined ? {} : { type: rest.type }
  const beside: Schema = Object.fromEntries(
    [...annotations, type, isNullable(own) ? NULLABLE : {}].flatMap((part) => Object.entries(part)),
  )
  return { members, keywords, beside }
}

/**
 * `schema` with everything that holds for its value written where the generators read it; what is
 * nested in it already is.
 *
 * A component and more keywords can be written beside a `$ref`, beside an `allOf` or as members of
 * one: they become one schema, a copy of the component joined with the keywords. The objects and
 * the unions a document lists in an `allOf` stay an intersection, unless `isNested`: two
 * declarations of one property are joined all the way down. What cannot be joined is left as it was
 * generated before, and the keywords that nothing checks then are reported.
 */
function together(schema: Schema, context: Context, isNested = false): Schema {
  const group = gather(schema, context.schemas)
  if (!group) return schema
  const { members, keywords, beside } = group
  const [first] = members
  if (!first) return isNested ? beside : schema
  // A verbatim transform stands for the whole schema, so there is nothing to join.
  const transform = beside['x-transform']
  if (transform !== undefined) return { ...schema, 'x-transform': transform }
  const alone = (member: Schema) => together({ ...member, ...beside }, context)
  const isCarried = first.schema.$ref === undefined || !EFFECTS.some((key) => key in beside)
  if (members.length === 1 && isCarried) return alone(first.schema)
  const others = members.filter((member) => member.schema !== keywords)
  const listing = (kept: readonly Schema[]) =>
    kept.length === schema.allOf?.length && !keywords ? schema : { ...beside, allOf: kept }
  if (!keywords && !isNested && members.length > 1 && isIntersection(others)) {
    return listing(others.map((member) => member.schema))
  }
  // An intersection holds a value to a union, so the rest is joined without it.
  const unions = others.filter((member) => isSome(member, isUnion))
  const single = others.filter((member) => !unions.includes(member))
  const joining = keywords && !isOpaque(keywords) ? keywords : undefined
  const isAdding = joining !== undefined || !isCarried
  const isMore = single.length > 1 || (single.length === 1 && isAdding)
  const joined = isMore
    ? copy(single, { keywords: joining ?? {}, beside: unions.length > 0 ? {} : beside }, context)
    : undefined
  // The members that render anything stay where TypeBox can intersect them; one of them otherwise.
  const shown = others.filter((member) => !isEvery(member, (part) => !isRendered(part)))
  const pieces = (joined ? unions : shown).map((member) => member.schema)
  const isOnly = joined ? isTransform(joined) : pieces.length > 1 && isRefused(shown)
  const chosen = others.find((member) => member.schema.$ref !== undefined) ?? first
  const kept = isOnly || pieces.length === 0 ? (joined ? [] : [chosen.schema]) : pieces
  const isChecked = (member: Member) => {
    if (member.schema === keywords) return joined !== undefined && joining !== undefined
    if (joined && single.includes(member)) return true
    // An object that only requires is kept as an object, and requires nothing.
    return kept.includes(member.schema) && !(isEvery(member, isBare) && isAsserting(member.schema))
  }
  warnLeftOut(members, (member) => !isChecked(member), context.warned)
  if (joined) {
    if (unions.length === 0) return joined
    return kept.length === 0 ? alone(joined) : listing([joined, ...kept])
  }
  const [only, ...more] = kept
  if (!only || more.length > 0) return listing(kept)
  // An intersection carries what a reference cannot.
  return isCarried || isRefused(others) ? alone(only) : schema
}

function visit<T>(value: T, context: Context, named?: boolean): T
function visit(value: unknown, context: Context, named = false): unknown {
  if (Array.isArray(value)) {
    const list: readonly unknown[] = value
    const items = list.map((item) => visit(item, context))
    return items.some((item, index) => item !== list[index]) ? items : list
  }
  if (!isRecord(value)) return value
  const node = visitNested(value, context, named)
  // The keys of a map of names (`properties`, `responses`) are no keywords.
  return named ? node : together(node, context)
}

/** `node` with everything nested in it visited; `node` itself when nothing changes. */
function visitNested<T extends object>(node: T, context: Context, named?: boolean): T
function visitNested(
  node: { readonly [key: string]: unknown },
  context: Context,
  named = false,
): object {
  const entries = Object.entries(node).map(([key, member]) => {
    const isData = !named && (DATA_KEYS.has(key) || DATA_MAPS.has(key) || key.startsWith('x-'))
    return [key, isData ? member : visit(member, context, !named && NAMED_KEYS.has(key))] as const
  })
  return entries.some(([key, member]) => member !== node[key]) ? Object.fromEntries(entries) : node
}

/**
 * `openAPI` with the keywords written with a reference applied together with it, as JSON Schema
 * 2019-09 and OpenAPI 3.1 read them, in every document: `{ $ref: Count, maximum: 5 }`,
 * `{ allOf: [{ $ref: Count }], maximum: 5 }` and `{ allOf: [{ $ref: Count }, { maximum: 5 }] }` are
 * all a Count of at most 5. Made once over the document every generator reads, so the models, the
 * types, the mock and the hooks agree.
 */
export function applyTogether(openAPI: OpenAPI): OpenAPI {
  const { components } = openAPI
  const schemas = components?.schemas
  const context = {
    schemas: schemas ?? {},
    within: new Set<string>(),
    depth: 0,
    warned: new Set<string>(),
  }
  if (!schemas) return visit(openAPI, context)
  // A component holds itself, so keywords beside a reference to it from inside are not joined.
  const joined = Object.entries(schemas).map(
    ([name, schema]) => [name, visit(schema, { ...context, within: new Set([name]) })] as const,
  )
  const { schemas: _schemas, ...sections } = components
  const visited = visit({ ...openAPI, components: sections }, context)
  return {
    ...visited,
    components: { ...visited.components, schemas: Object.fromEntries(joined) },
  }
}
