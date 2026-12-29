import { isRecord, isTypeArray } from '../../guard/index.js'
import { refSchemaName } from '../../helper/schema.js'
import { normalizeBounds } from '../../helper/typebox.js'
import type { OpenAPI, Schema, Type } from '../../openapi/index.js'
import { DATA_KEYS, DATA_MAPS, NAMED_KEYS } from './schemas.js'

type Context = {
  readonly schemas: { readonly [name: string]: Schema }
  /** The components copied on the way to this schema: a copy never holds itself. */
  readonly within: ReadonlySet<string>
  readonly warned: Set<string>
}

// What a schema says of the value, as far as the generators check it. `type` is not listed: alone
// beside a `$ref` it only repeats the type of the component.
const ASSERTIONS: ReadonlySet<string> = new Set([
  'enum',
  'const',
  'pattern',
  'format',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'items',
  'prefixItems',
  'minItems',
  'maxItems',
  'uniqueItems',
  'contains',
  'minContains',
  'maxContains',
  'properties',
  'required',
  'additionalProperties',
  'minProperties',
  'maxProperties',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
])

function isAsserting(schema: Schema) {
  return Object.keys(schema).some((key) => ASSERTIONS.has(key))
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

/**
 * One pattern a value matches when it matches both. A back reference or a named group is counted
 * within its own pattern, so two patterns with one are not joined.
 */
function bothPatterns(a: unknown, b: unknown) {
  if (typeof a !== 'string' || typeof b !== 'string') return undefined
  if (/\\[1-9k]|\(\?<[^=!]/u.test(`${a}${b}`)) return undefined
  return `^(?=[\\s\\S]*?(?:${a}))(?=[\\s\\S]*?(?:${b}))`
}

/** Joins two schemas nested in the ones being joined. */
type Nest = (a: unknown, b: unknown) => Schema | undefined

/** Each property of either object; one that both declare is held to both. */
function bothProperties(a: unknown, b: unknown, nest: Nest) {
  if (!isRecord(a) || !isRecord(b)) return undefined
  return Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => {
      if (!Object.hasOwn(a, key)) return [key, b[key]]
      if (!Object.hasOwn(b, key) || isSame(a[key], b[key])) return [key, a[key]]
      return [key, nest(a[key], b[key])]
    }),
  )
}

/** Whether `additionalProperties` allows any other property, as an empty schema does. */
function isOpen(additional: unknown) {
  return additional === undefined || additional === true || isSame(additional, {})
}

function bothAdditional(a: unknown, b: unknown, nest: Nest) {
  if (a === false || b === false) return false
  if (isOpen(a)) return b
  return isOpen(b) ? a : nest(a, b)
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
  ['pattern', bothPatterns],
  ['enum', ofLists((a, b) => a.filter((value) => b.some((other) => isSame(value, other))))],
  ['required', ofLists((a, b) => [...new Set([...a, ...b])])],
  ['items', (a: unknown, b: unknown, nest: Nest) => nest(a, b)],
  ['properties', bothProperties],
  ['additionalProperties', bothAdditional],
])

/** One schema that holds a value to both, `undefined` when it cannot be written. */
function both(a: Schema, b: Schema, nest: Nest): Schema | undefined {
  // A closed component refuses a property that only the keywords declare. Keywords that close the
  // object close the whole of it, the component's properties included.
  const declared = a.properties ?? {}
  if (
    !isOpen(a.additionalProperties) &&
    Object.keys(b.properties ?? {}).some((key) => !Object.hasOwn(declared, key))
  ) {
    return undefined
  }
  const left: { readonly [keyword: string]: unknown } = a
  const right: { readonly [keyword: string]: unknown } = b
  const combined = Object.keys(a)
    .filter((key) => ASSERTIONS.has(key) && right[key] !== undefined)
    .map((key) => {
      const value = isSame(left[key], right[key])
        ? right[key]
        : COMBINE.get(key)?.(left[key], right[key], nest)
      // The message written for a keyword goes with the value it was written for.
      const message = `x-${key}-message`
      const kept = [right, left].find((side) => isSame(side[key], value))
      return { key, value, message, text: kept?.[message] }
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
  return !isRecord(value) || (schema.required ?? []).every((key) => Object.hasOwn(value, key))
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

/** `schema` with a `const` written as an `enum` of one, and boolean exclusive bounds as numbers. */
function plain(schema: Schema): Schema {
  const { const: literal, minimum: _min, maximum: _max, ...rest } = schema
  const { exclusiveMinimum: _over, exclusiveMaximum: _under, ...unbounded } = rest
  const bounds = Object.entries(normalizeBounds(schema)).filter(([, bound]) => bound !== undefined)
  return {
    ...unbounded,
    ...Object.fromEntries(bounds),
    ...(literal === undefined ? {} : Object.fromEntries([['enum', [literal]]])),
  }
}

/**
 * The schemas that hold together in `schema`, none with a `$ref` or an `allOf` of its own: the
 * component a `$ref` names, the members of an `allOf`, and what is written beside them. `copied`
 * collects the components. `undefined` when a `$ref` names no component, or one being copied.
 */
function flatten(
  schema: Schema,
  schemas: Context['schemas'],
  within: ReadonlySet<string>,
  copied: Set<string>,
): readonly Schema[] | undefined {
  const { $ref, allOf, ...own } = schema
  const name = refSchemaName(schema)
  const target = name !== null && Object.hasOwn(schemas, name) ? schemas[name] : undefined
  if ($ref !== undefined && (name === null || !target || within.has(name))) return undefined
  if (name !== null) copied.add(name)
  const inner = name === null ? within : new Set([...within, name])
  const groups = [...(target ? [target] : []), ...(allOf ?? [])].map((member) =>
    flatten(member, schemas, inner, copied),
  )
  if (!groups.every((group) => group !== undefined)) return undefined
  // `nullable` beside a reference is said of all it stands for.
  const inside = groups.flat()
  const held = isNullable(own) ? inside.map((part) => ({ ...part, ...NULLABLE })) : inside
  return [...held, plain(own)]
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
  if (parts.some(isOpaque) || !joined || types?.length === 0) return undefined
  // An enum is checked without the format beside it, so the format of another part would be lost.
  const isFormatLost =
    joined.format !== undefined &&
    joined.enum?.some((value) => typeof value === 'string') === true &&
    !parts.some((part) => part.enum !== undefined && part.format !== undefined)
  if (isFormatLost) return undefined
  const isNullKept =
    isNull ||
    (parts.some(isNullable) && parts.every((part) => isNullable(part) || !isRefusingNull(part)))
  // A literal is all the generators check where there is one, so it answers to the rest here.
  const { enum: listed, default: fallback, example, ...rest } = joined
  const allowed = isNullKept && types ? [...types, 'null' as const] : types
  const literals = listed?.filter((value) => isFitting(value, rest, allowed))
  if (literals?.length === 0) return undefined
  const isKept = (value: unknown) =>
    value !== undefined &&
    isFitting(value, rest, allowed) &&
    (literals?.some((literal) => isSame(literal, value)) ?? true)
  const [type, ...others] = types ?? []
  return {
    ...(type === undefined ? {} : { type: others.length > 0 ? [type, ...others] : type }),
    ...rest,
    ...(literals ? { enum: literals } : {}),
    ...(isKept(fallback) ? { default: fallback } : {}),
    ...(isKept(example) ? { example } : {}),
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

/** Whether a property only narrows another declaration of it, or a property of its own does. */
function isNarrowing(property: Schema): boolean {
  return !isRendered(property) || Object.values(property.properties ?? {}).some(isNarrowing)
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
  const declared = members.map(
    (parts) => new Map((parts ?? []).flatMap((part) => Object.entries(part.properties ?? {}))),
  )
  const isDeclaredElsewhere = (name: string, index: number) =>
    declared.some((properties, other) => other !== index && properties.has(name))
  return members.every(
    (parts, index) =>
      isObject(parts) &&
      ![...(declared[index] ?? [])].some(
        ([name, property]) => isNarrowing(property) && isDeclaredElsewhere(name, index),
      ) &&
      !(parts ?? [])
        .flatMap((part) => part.required ?? [])
        .some((name) => !declared[index]?.has(name) && isDeclaredElsewhere(name, index)),
  )
}

/** Keywords alone: parts that render nothing to check them (`{ maximum: 5 }`, `required`). */
function isBare(parts: readonly Schema[]) {
  const checked = ['properties', 'additionalProperties', 'minProperties', 'maxProperties']
  return parts.every(
    (part) => !isRendered(part) || (part.type === 'object' && !checked.some((key) => key in part)),
  )
}

/** Whether Elysia reads a scalar through a transform, which TypeBox refuses in an intersection. */
function isTransform(schema: Schema) {
  const formats = new Set<unknown>(['date', 'date-time', 'numeric', 'boolean-string'])
  const steps = ['x-transform', 'x-trim', 'x-toLowerCase', 'x-toUpperCase', 'x-normalize']
  return (
    typesOf(schema)?.includes('integer') === true ||
    formats.has(schema.format) ||
    [...steps, 'x-lowercase', 'x-uppercase'].some((key) => key in schema)
  )
}

/** Reports, once per text, the keywords left out of the schema that `members` stand for. */
function warnLeftOut(members: readonly Schema[], kept: readonly Schema[], warned: Set<string>) {
  const names = members.flatMap((member) => refSchemaName(member) ?? [])
  const left = members
    .filter((member) => !kept.includes(member))
    .flatMap((member) => {
      const said = refSchemaName(member) ?? Object.keys(member).filter((key) => ASSERTIONS.has(key))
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
  if (!isAsserting(own)) return [{}, own]
  const isKeyword = (key: string) => {
    const keyword = /^x-(.+)-message$/u.exec(key)?.[1] ?? key
    return keyword === 'type' || (ASSERTIONS.has(keyword) && keyword in own)
  }
  const entries = Object.entries(own)
  return [
    Object.fromEntries(entries.filter(([key]) => isKeyword(key))),
    Object.fromEntries(entries.filter(([key]) => !isKeyword(key))),
  ]
}

/**
 * `schema` with everything that holds for its value written where the generators read it.
 *
 * A component and more keywords can be written beside a `$ref`, beside an `allOf` or as members of
 * one: they become one schema, a copy of the component joined with the keywords. The objects a
 * document lists in an `allOf` stay one, unless `isNested`: two declarations of one property are
 * joined all the way down. What cannot be joined is left as it was generated before, and the
 * keywords that nothing checks then are reported.
 */
function together(
  schema: Schema,
  context: Context,
  isNested = false,
): { readonly schema: Schema; readonly within: ReadonlySet<string> } {
  const { schemas, within, warned } = context
  const { $ref, allOf, ...own } = schema
  const name = refSchemaName(schema)
  const [keywords, rest] = split(own)
  const isOwn = isAsserting(keywords)
  const listed: readonly Schema[] = [
    ...(name === null ? [] : [{ $ref }]),
    ...(allOf ?? []),
    ...(isOwn ? [keywords] : []),
  ]
  if (listed.length < 2 || ($ref !== undefined && name === null)) return { schema, within }
  const hasReference = listed.some((member) => member.$ref !== undefined)
  const members = listed.filter(
    (member) =>
      member.$ref !== undefined ||
      isAsserting(member) ||
      (member.type !== undefined && (isNested || !hasReference)),
  )
  const [first] = members
  if (!first) return { schema, within }
  // A member with nothing to check (a `description`, a `default`) speaks for the schema.
  const said = listed
    .filter((member) => !members.includes(member))
    .map(({ type: _type, nullable: _nullable, ...annotations }): Schema => annotations)
  const beside: Schema = Object.fromEntries(
    [...said, rest, isNullable(own) ? NULLABLE : {}].flatMap((part) => Object.entries(part)),
  )
  // A verbatim transform stands for the whole schema, so there is nothing to join.
  const transform = beside['x-transform']
  if (transform !== undefined) return { schema: { ...schema, 'x-transform': transform }, within }
  const alone = (member: Schema) => together({ ...member, ...beside }, context)
  if (members.length === 1) return alone(first)
  const copied = new Set<string>()
  const parts = members.map((member) => flatten(member, schemas, within, copied))
  const listing = (kept: readonly Schema[]) => ({
    schema: kept.length === allOf?.length && !isOwn ? schema : { ...beside, allOf: kept },
    within,
  })
  if (!isOwn && !isNested && isIntersection(parts)) return listing(members)
  const inner = { ...context, within: new Set([...within, ...copied]) }
  const nest: Nest = (a, b) =>
    isRecord(a) && isRecord(b) ? together({ allOf: [a, b] }, inner, true).schema : undefined
  const joined = parts.every((part) => part !== undefined)
    ? join([...parts.flat(), plain(beside)], isNullable(own), nest)
    : undefined
  if (joined) return { schema: joined, within: inner.within }
  // The members that render on their own, where TypeBox can intersect them; one of them otherwise.
  const solid = members.filter((member, index) => {
    const part = parts[index]
    return member !== keywords && !(part && isBare(part))
  })
  const isLoading = solid.length === 1 || !parts.some((part) => part?.some(isTransform))
  const kept =
    solid.length > 0 && isLoading
      ? solid
      : [members.find((member) => member.$ref !== undefined) ?? first]
  warnLeftOut(members, kept, warned)
  const [only, ...others] = kept
  return only && others.length === 0 ? alone(only) : listing(kept)
}

function visit<T>(value: T, context: Context, named?: boolean): T
function visit(value: unknown, context: Context, named = false): unknown {
  if (Array.isArray(value)) {
    const list: readonly unknown[] = value
    const items = list.map((item) => visit(item, context))
    return items.some((item, index) => item !== list[index]) ? items : list
  }
  if (!isRecord(value)) return value
  // The keys of a map of names (`properties`, `responses`) are no keywords.
  const { schema, within } = named
    ? { schema: value, within: context.within }
    : together(value, context)
  const node: { readonly [key: string]: unknown } = schema
  const inner = { ...context, within }
  const entries = Object.entries(node).map(([key, member]) => {
    const isData = !named && (DATA_KEYS.has(key) || DATA_MAPS.has(key) || key.startsWith('x-'))
    return [key, isData ? member : visit(member, inner, !named && NAMED_KEYS.has(key))] as const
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
  const context = { schemas: schemas ?? {}, within: new Set<string>(), warned: new Set<string>() }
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
