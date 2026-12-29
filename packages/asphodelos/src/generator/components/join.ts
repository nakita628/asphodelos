import { isRecord, isTypeArray } from '../../guard/index.js'
import { isMatching, joinPatterns } from '../../helper/pattern.js'
import { normalizeBounds, stringPatternFrom } from '../../helper/typebox.js'
import type { Schema, Type } from '../../openapi/index.js'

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
export const ASSERTIONS: ReadonlyMap<string, (value: unknown) => boolean> = new Map(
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
export function isAssertion([key, value]: readonly [string, unknown]) {
  return ASSERTIONS.get(key)?.(value) === true
}

export function isAsserting(schema: Schema) {
  return Object.entries(schema).some(isAssertion)
}

export function isSame(a: unknown, b: unknown) {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

export const NULLABLE = { nullable: true } as const

export function isNullable(schema: Schema) {
  return schema.nullable === true || (isTypeArray(schema.type) && schema.type.includes('null'))
}

/** Whether `null` fails a schema that does not say it is nullable. */
export function isRefusingNull(schema: Schema) {
  return schema.type !== undefined || (schema.enum !== undefined && !schema.enum.includes(null))
}

/** The types a schema names, without `null`, which {@link isNullable} answers for. */
export function typesOf(schema: Schema): readonly Type[] | undefined {
  if (schema.type === undefined) return undefined
  const listed = isTypeArray(schema.type) ? schema.type : [schema.type]
  return listed.filter((type) => type !== 'null')
}

/** The types two schemas both allow, `undefined` when neither names one. */
export function commonTypes(a: readonly Type[] | undefined, b: readonly Type[] | undefined) {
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

function bothPatterns(a: unknown, b: unknown) {
  return typeof a === 'string' && typeof b === 'string' ? joinPatterns(a, b) : undefined
}

function commonDivisor(one: number, other: number): number {
  return other === 0 ? one : commonDivisor(other, one % other)
}

/** The least common multiple of two steps, which may be fractions (`0.2`, `0.3`). */
function bothSteps(a: number, b: number) {
  const scale = 10 ** Math.max(...[a, b].map((step) => String(step).split('.')[1]?.length ?? 0))
  const [one, other] = [Math.round(a * scale), Math.round(b * scale)]
  return (one * other) / commonDivisor(one, other) / scale
}

/**
 * Joins what two schemas say of one nested value, `undefined` when it cannot be one schema.
 * `unnamed` is the one of them that an object says of any property it does not declare.
 */
export type Nest = (a: unknown, b: unknown, unnamed?: unknown) => unknown

/** Whether a nested schema allows any value. */
export function isOpen(schema: unknown) {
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
  const entries = [...names].map((key) => {
    const said = [saidOf(a, key), saidOf(b, key)] as const
    const undeclared = [a, b].findIndex(({ properties }) => !Object.hasOwn(properties ?? {}, key))
    return [key, nest(...said, said[undeclared])] as const
  })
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
  ['multipleOf', ofNumbers(bothSteps)],
  ['uniqueItems', () => true],
  ['format', bothFormats],
  ['pattern', bothPatterns],
  ['enum', ofLists((a, b) => a.filter((value) => b.some((other) => isSame(value, other))))],
  ['required', bothLists],
  ['dependentRequired', (a, b) => bothMaps(a, b, bothLists)],
  ['dependentSchemas', bothMaps],
  ['propertyNames', (a, b, nest) => nest(a, b)],
  ['not', (a, b) => ({ anyOf: [a, b] })],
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

/** Whether a number is whole, but for what a division of fractions leaves (`0.3 / 0.1`). */
function isWhole(value: number) {
  return Math.abs(value - Math.round(value)) < 1e-9
}

export function requiredOf(schema: Schema) {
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

// What a date is written like, to tell a literal that is not one.
const DATES: ReadonlyMap<unknown, RegExp> = new Map([
  ['date', /^\d{4}-\d{2}-\d{2}$/u],
  ['date-time', /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/iu],
])

function isOfFormat(value: unknown, format: Schema['format']) {
  return typeof value !== 'string' || DATES.get(format)?.test(value) !== false
}

/** Whether a schema accepts a literal, as far as can be told without a component. */
export function isAccepting(schema: Schema, value: unknown): boolean {
  const { type, nullable, required: _required, ...open } = schema
  const named = type === undefined || isTypeArray(type) ? type : [type]
  const branches = schema.oneOf ?? schema.anyOf
  return (
    isFitting(value, open, named && nullable ? [...named, 'null'] : named) &&
    isOfFormat(value, schema.format) &&
    (schema.enum?.some((literal) => isSame(literal, value)) ?? true) &&
    (branches?.some((branch) => branch.$ref !== undefined || isAccepting(branch, value)) ?? true)
  )
}

/**
 * `schema` with each check in one spelling: a `const` as an `enum` of one, boolean exclusive bounds
 * as numbers, what a string starts with, includes and ends with as a `pattern`.
 */
export function plain(written: Schema): Schema {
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

export function isDate(format: unknown) {
  return DATES.has(format)
}

// The keywords of an object that are checked in a transform, each with a message of its own.
const WRAPPED = ['propertyNames', 'patternProperties', 'dependentRequired', 'dependentSchemas']

/** Whether TypeBox refuses a part in an intersection, as Elysia reads it through a transform. */
export function isTransform(part: Schema) {
  const [type, ...others] = typesOf(part) ?? []
  // A union of it with `null` or with another type is no transform itself.
  if (isNullable(part) || others.length > 0 || part.enum) return false
  if (part['x-transform'] !== undefined || type === 'integer') return true
  if (type !== 'string') return WRAPPED.some((key) => key in part && `x-${key}-message` in part)
  const steps = ['x-trim', 'x-toLowerCase', 'x-toUpperCase', 'x-normalize', 'x-lowercase']
  return isDate(part.format) || [...steps, 'x-uppercase'].some((key) => key in part)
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

// The checks of an object or a list that no literal is held to here.
const NESTED = [
  'properties',
  'patternProperties',
  'additionalProperties',
  'propertyNames',
  'dependentRequired',
  'dependentSchemas',
  'minProperties',
  'maxProperties',
  'items',
  'prefixItems',
  'contains',
  'uniqueItems',
]

/** Whether one part lists objects or lists, and another says what is in them. */
function isDeepLiteral(parts: readonly Schema[], joined: Schema) {
  return (
    joined.enum?.some((literal) => isRecord(literal) || Array.isArray(literal)) === true &&
    parts.some((part) => part.enum === undefined && NESTED.some((keyword) => keyword in part))
  )
}

/** One schema for `parts`, which all hold for a value, `undefined` when it cannot be written. */
export function join(parts: readonly Schema[], isNull: boolean, nest: Nest): Schema | undefined {
  const types = parts.map(typesOf).reduce(commonTypes)
  const joined = parts
    .map(({ type: _type, nullable: _nullable, ...part }): Schema => part)
    .reduce<Schema | undefined>((acc, part) => acc && both(acc, part, nest), {})
  if (!joined || types?.length === 0 || isDeepLiteral(parts, joined)) return undefined
  if (joined.enum === undefined && isHidden(parts, joined)) return undefined
  // A literal is checked without the format beside it, so the format of another part would be lost.
  const isFormatLost =
    joined.format !== undefined &&
    !isDate(joined.format) &&
    joined.enum?.some(isString) === true &&
    !parts.some((part) => part.enum !== undefined && part.format !== undefined)
  if (isFormatLost) return undefined
  const isNullKept =
    isNull ||
    (parts.some(isNullable) && parts.every((part) => isNullable(part) || !isRefusingNull(part)))
  // A literal is all the generators check where there is one, so it answers to the rest here.
  const {
    enum: listed,
    default: _default,
    example: _example,
    examples: _examples,
    ...rest
  } = joined
  const allowed = isNullKept && types ? [...types, 'null' as const] : types
  const isValid = (value: unknown, schema: Schema = rest) =>
    isFitting(value, schema, allowed) && isOfFormat(value, rest.format)
  const literals = listed?.filter((value) => isValid(value))
  if (literals?.length === 0) return undefined
  // A value one part gives stays while it fits the others, and the last such value where several
  // do.
  const isListed = (value: unknown) => literals?.some((literal) => isSame(literal, value)) ?? true
  // Elysia fills a default in with those of its properties, so one may lack what is required.
  const { required: _required, ...open } = rest
  const fallback = parts
    .map((part) => part.default)
    .findLast((value) => value !== undefined && isListed(value) && isValid(value, open))
  // A string of a part that names its type and not the format is of no known format.
  const isExample = (value: unknown, part: Schema) =>
    value !== undefined &&
    isListed(value) &&
    isValid(value) &&
    (typeof value !== 'string' ||
      part.format === rest.format ||
      isDate(rest.format) ||
      typesOf(part) === undefined)
  const example = parts.findLast((part) => isExample(part.example, part))?.example
  const samples = parts
    .map((part) =>
      Array.isArray(part.examples)
        ? part.examples.filter((value: unknown) => isExample(value, part))
        : part.examples,
    )
    .findLast((list) => (Array.isArray(list) ? list.length > 0 : list !== undefined))
  // Properties without a type are read as those of an object.
  const isObject = joined.properties !== undefined || joined.additionalProperties !== undefined
  const inferred = isObject && !literals ? 'object' : undefined
  const [type = inferred, ...others] = types ?? []
  return {
    ...(type === undefined ? {} : { type: others.length > 0 ? [type, ...others] : type }),
    ...rest,
    ...(literals ? { enum: literals } : {}),
    ...(fallback === undefined ? {} : { default: fallback }),
    ...(example === undefined ? {} : { example }),
    ...(samples === undefined ? {} : { examples: samples }),
    ...(isNullKept ? { nullable: true } : {}),
  }
}
