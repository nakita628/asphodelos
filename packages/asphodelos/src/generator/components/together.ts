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
  return JSON.stringify(a) === JSON.stringify(b)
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
  return schema === true || isSame(schema, {})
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
    // The message written for a keyword goes with the value it was written for. A value made of
    // two has that of either.
    const message = `x-${key}-message`
    const kept = [right, left].find((side) => isSame(side[key], value))
    return { key, value, message, text: kept ? kept[message] : (right[message] ?? left[message]) }
  })
  if (combined.some(({ value }) => value === undefined)) return undefined
  const joined = {
    ...a,
    ...b,
    ...Object.fromEntries(combined.map(({ key, value }) => [key, value])),
    ...Object.fromEntries(combined.map(({ message, text }) => [message, text])),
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
  const { exclusiveMinimum: _over, exclusiveMaximum: _under, ...unbounded } = rest
  const { 'x-startsWith': _start, 'x-includes': _part, 'x-endsWith': _end, ...own } = unbounded
  const checks = { ...normalizeBounds(schema), pattern: stringPatternFrom(schema) }
  return {
    ...own,
    ...Object.fromEntries(Object.entries(checks).filter(([, check]) => check !== undefined)),
    ...(literal === undefined ? {} : Object.fromEntries([['enum', [literal]]])),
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

/** One schema for `parts`, which all hold for a value, `undefined` when it cannot be written. */
function join(parts: readonly Schema[], isNull: boolean, nest: Nest): Schema | undefined {
  const types = parts.map(typesOf).reduce(commonTypes)
  const joined = parts
    .map(({ type: _type, nullable: _nullable, ...part }): Schema => part)
    .reduce<Schema | undefined>((acc, part) => acc && both(acc, part, nest), {})
  if (!joined || types?.length === 0) return undefined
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

/** Whether the parts are an object with properties, or a schema an intersection takes as it is. */
function isObject(parts: readonly Schema[] | undefined) {
  if (!parts || parts.some(isUnion)) return true
  return (
    parts.some(
      (part) => part.properties !== undefined || part.additionalProperties !== undefined,
    ) &&
    parts.every(
      (part) => !isOpaque(part) && (typesOf(part) ?? []).every((type) => type === 'object'),
    )
  )
}

/**
 * Whether `t.Intersect` holds a value to every member of an `allOf`. It does for objects, unless
 * one narrows or requires a property that another declares: each is checked on its own, so the
 * narrowing alone renders nothing. Objects that both give a property its type stay an intersection:
 * copied out, the traits a large document composes its objects of would be written for each of them.
 */
function isIntersection(members: readonly (readonly Schema[] | undefined)[]) {
  const declared = members.map((parts) =>
    (parts ?? []).flatMap((part) => Object.entries(part.properties ?? {})),
  )
  const names = declared.map((properties) => new Set(properties.map(([name]) => name)))
  const isDeclaredElsewhere = (name: string, index: number) =>
    names.some((own, other) => other !== index && own.has(name))
  return members.every(
    (parts, index) =>
      isObject(parts) &&
      !declared[index]?.some(
        ([name, property]) => isDeclaredElsewhere(name, index) && isNarrowing(property),
      ) &&
      !(parts ?? [])
        .flatMap(requiredOf)
        .some((name) => !names[index]?.has(name) && isDeclaredElsewhere(name, index)),
  )
}

/** Keywords alone: parts that render nothing to check them (`{ maximum: 5 }`, `required`). */
function isBare(parts: readonly Schema[]) {
  const checked = ['properties', 'additionalProperties', 'minProperties', 'maxProperties']
  return parts.every(
    (part) => !isRendered(part) || (part.type === 'object' && !checked.some((key) => key in part)),
  )
}

/**
 * Whether Elysia reads a scalar through a transform, which TypeBox refuses in an intersection. A
 * number or a boolean becomes one where it arrives as text, so only plain strings are left out.
 */
function isTransform(schema: Schema) {
  const scalars = new Set<Type>(['integer', 'number', 'boolean'])
  const formats = new Set<unknown>(['date', 'date-time'])
  const steps = ['x-transform', 'x-trim', 'x-toLowerCase', 'x-toUpperCase', 'x-normalize']
  return (
    typesOf(schema)?.some((type) => scalars.has(type)) === true ||
    schema.enum?.some((value) => typeof value !== 'string') === true ||
    formats.has(schema.format) ||
    [...steps, 'x-lowercase', 'x-uppercase'].some((key) => key in schema)
  )
}

/** What a schema refers to: the name of a component, or a pointer to anywhere else. */
function refName(schema: Schema) {
  return refSchemaName(schema) ?? schema.$ref
}

/** Reports, once per text, the keywords left out of the schema that `members` stand for. */
function warnLeftOut(members: readonly Schema[], kept: readonly Schema[], warned: Set<string>) {
  const names = members.flatMap((member) => refName(member) ?? [])
  const left = members
    .filter((member) => !kept.includes(member))
    .flatMap((member) => {
      const said = refName(member) ?? Object.keys(member).filter((key) => ASSERTIONS.has(key))
      return said.length > 0 ? said : 'type'
    })
  if (left.length === 0) return
  const message = `[asphodelos] ${[...new Set(left)].join(', ')} written with ${names.join(', ') || 'other keywords'} is left out: they cannot be generated as one schema`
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

/**
 * `schema` with everything that holds for its value written where the generators read it; what is
 * nested in it already is.
 *
 * A component and more keywords can be written beside a `$ref`, beside an `allOf` or as members of
 * one: they become one schema, a copy of the component joined with the keywords. The objects a
 * document lists in an `allOf` stay one, unless `isNested`: two declarations of one property are
 * joined all the way down. What cannot be joined is left as it was generated before, and the
 * keywords that nothing checks then are reported.
 */
function together(schema: Schema, context: Context, isNested = false): Schema {
  const { schemas, within, depth, warned } = context
  const { $ref, allOf, ...own } = schema
  const name = refSchemaName(schema)
  const [keywords, rest] = split(own)
  const isOwn = isAsserting(keywords)
  const listed: readonly Schema[] = [
    ...(name === null ? [] : [{ $ref }]),
    ...membersOf(allOf),
    ...(isOwn ? [keywords] : []),
  ]
  if (listed.length < 2 || ($ref !== undefined && name === null)) return schema
  const hasReference = listed.some((member) => member.$ref !== undefined)
  const members = listed.filter(
    (member) =>
      member.$ref !== undefined ||
      isAsserting(member) ||
      (member.type !== undefined && (isNested || !hasReference)),
  )
  // A member with nothing to check (a `description`, a `default`) speaks for the schema.
  const said = listed
    .filter((member) => !members.includes(member))
    .map((member) => split(member)[1])
    .map(({ type: _type, nullable: _nullable, ...annotations }): Schema => annotations)
  const beside: Schema = Object.fromEntries(
    [...said, rest, isNullable(own) ? NULLABLE : {}].flatMap((part) => Object.entries(part)),
  )
  const [first] = members
  if (!first) return isNested ? beside : schema
  // A verbatim transform stands for the whole schema, so there is nothing to join.
  const transform = beside['x-transform']
  if (transform !== undefined) return { ...schema, 'x-transform': transform }
  const alone = (member: Schema) => together({ ...member, ...beside }, context)
  if (members.length === 1) return alone(first)
  const others = members.filter((member) => member !== keywords)
  const groups = others.map((member) =>
    flatten(member, schemas, { from: [], isNull: false }, new Map()),
  )
  const written = groups.map((group) => group?.map((part) => part.schema))
  const listing = (kept: readonly Schema[]) =>
    kept.length === allOf?.length && !isOwn ? schema : { ...beside, allOf: kept }
  if (!isOwn && !isNested && isIntersection(written)) return listing(members)
  const parts = groups.flatMap((group) => group ?? [])
  const copied = new Set(parts.flatMap(({ from }) => from))
  const isWritable =
    groups.every((group) => group !== undefined) &&
    ![...parts.map((part) => part.schema), keywords].some(isOpaque) &&
    ![...copied].some((component) => within.has(component)) &&
    (copied.size === 0 || depth < MAX_DEPTH)
  const nest: Nest = (a, b) => {
    if (isSame(a, b)) return a
    // Nothing generated refuses every value, as `false` does.
    if (a === false || b === false) return undefined
    if (isOpen(b)) return a
    if (isOpen(a)) return b
    if (!isRecord(a) || !isRecord(b)) return undefined
    const isDeeper = a.$ref !== undefined && b.$ref !== undefined
    const inner = { ...context, within: new Set([...within, ...copied]) }
    return together({ allOf: [a, b] }, { ...inner, depth: isDeeper ? depth + 1 : depth }, true)
  }
  // The components are read here for the first time; the rest of the schema already is.
  const read = ({ schema: part, from }: Part): Schema =>
    from.length === 0
      ? part
      : visitNested(part, { ...context, within: new Set([...within, ...from]), depth: depth + 1 })
  const joined = isWritable
    ? join(
        [...parts.map(read), ...(isOwn ? [beyond(plain(keywords), parts)] : []), plain(beside)],
        isNullable(own),
        nest,
      )
    : undefined
  if (joined) return joined
  // The members that render on their own, where TypeBox can intersect them; one of them otherwise.
  const solid = others.flatMap((member, index) => {
    const part = written[index]
    return part && isBare(part) ? [] : [{ member, isLoading: !part?.some(isTransform) }]
  })
  const kept =
    solid.length === 1 || (solid.length > 0 && solid.every(({ isLoading }) => isLoading))
      ? solid.map(({ member }) => member)
      : [members.find((member) => member.$ref !== undefined) ?? first]
  warnLeftOut(members, kept, warned)
  const [only, ...more] = kept
  return only && more.length === 0 ? alone(only) : listing(kept)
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
