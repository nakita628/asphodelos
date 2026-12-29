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

function bothSchemas(a: unknown, b: unknown) {
  return isRecord(a) && isRecord(b) ? { allOf: [a, b] } : undefined
}

/** Each property of either object; one that both declare is held to both. */
function bothProperties(a: unknown, b: unknown) {
  if (!isRecord(a) || !isRecord(b)) return undefined
  return Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => {
      if (!Object.hasOwn(a, key)) return [key, b[key]]
      if (!Object.hasOwn(b, key) || isSame(a[key], b[key])) return [key, a[key]]
      return [key, bothSchemas(a[key], b[key])]
    }),
  )
}

function bothAdditional(a: unknown, b: unknown) {
  if (a === false || b === false) return false
  if (a === true) return b
  return b === true ? a : bothSchemas(a, b)
}

const larger = ofNumbers(Math.max)
const smaller = ofNumbers(Math.min)

// How two values of a keyword are written as one that holds a value to both, `undefined` when they
// cannot be. Two values of a keyword that is not listed never are.
const COMBINE: ReadonlyMap<string, (a: unknown, b: unknown) => unknown> = new Map([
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
  ['items', bothSchemas],
  ['properties', bothProperties],
  ['additionalProperties', bothAdditional],
])

/** One schema that holds a value to both, `undefined` when it cannot be written. */
function both(a: Schema, b: Schema): Schema | undefined {
  // A closed component refuses a property that only the keywords declare. Keywords that close the
  // object close the whole of it, the component's properties included.
  const declared = a.properties ?? {}
  if (isClosed(a) && Object.keys(b.properties ?? {}).some((key) => !Object.hasOwn(declared, key))) {
    return undefined
  }
  const left: { readonly [keyword: string]: unknown } = a
  const right: { readonly [keyword: string]: unknown } = b
  const combined = Object.keys(a)
    .filter((key) => ASSERTIONS.has(key) && right[key] !== undefined)
    .map((key) => {
      const value = isSame(left[key], right[key])
        ? right[key]
        : COMBINE.get(key)?.(left[key], right[key])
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
    return (
      value.length >= (schema.minLength ?? 0) &&
      value.length <= (schema.maxLength ?? Infinity) &&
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
  return groups.every((group) => group !== undefined) ? [...groups.flat(), plain(own)] : undefined
}

function isUnion(schema: Schema) {
  return [schema.oneOf, schema.anyOf, schema.not].some((value) => value !== undefined)
}

/** Whether the generators read a schema by one keyword, past the others written beside it. */
function isOpaque(schema: Schema) {
  return isUnion(schema) || schema['x-transform'] !== undefined
}

/** One schema for `parts`, which all hold for a value, `undefined` when it cannot be written. */
function join(parts: readonly Schema[], isNull: boolean): Schema | undefined {
  const types = parts.map(typesOf).reduce(commonTypes)
  const joined = parts
    .map(({ type: _type, nullable: _nullable, ...part }): Schema => part)
    .reduce<Schema | undefined>((acc, part) => acc && both(acc, part), {})
  if (parts.some(isOpaque) || !joined || types?.length === 0) return undefined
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

/**
 * The property names of an object that `t.Intersect` can hold beside another. `undefined` for what
 * it cannot: a scalar, which Elysia reads through a transform that TypeBox refuses to intersect; an
 * array, whose elements it would no longer decode; and keywords alone (`{ maximum: 5 }`,
 * `{ required: ['id'] }`), which have nothing to render. A union, and a schema that cannot be
 * followed, stay members of the intersection as they are.
 */
function objectNames(parts: readonly Schema[] | undefined): readonly string[] | undefined {
  if (!parts || parts.some(isUnion)) return []
  const isObject =
    parts.some(
      (part) => part.properties !== undefined || part.additionalProperties !== undefined,
    ) &&
    parts.every(
      (part) => !isOpaque(part) && (typesOf(part) ?? []).every((type) => type === 'object'),
    )
  return isObject ? parts.flatMap((part) => Object.keys(part.properties ?? {})) : undefined
}

/** Whether an object refuses, or holds to a schema, the properties it does not declare. */
function isClosed(schema: Schema) {
  return schema.additionalProperties !== undefined && schema.additionalProperties !== true
}

/**
 * Whether `t.Intersect` holds a value to every member. The keywords written `beside` the others
 * have to be new properties of open objects that are known: an intersection hands a property that
 * two members declare over undecoded. Objects a document lists in an `allOf` itself stay an
 * intersection, whatever they declare: copied out, the traits a large document composes its objects
 * of would be written again for every object.
 */
function isIntersection(
  members: readonly (readonly Schema[] | undefined)[],
  beside: readonly Schema[] | undefined,
) {
  const names = members.map(objectNames)
  if (names.includes(undefined)) return false
  if (beside === undefined) return true
  const isOpen = members.every((parts) => parts?.every((part) => !isUnion(part) && !isClosed(part)))
  const declared = new Set(names.flatMap((own, index) => (members[index] === beside ? [] : own)))
  const named = [
    ...beside.flatMap((part) => Object.keys(part.properties ?? {})),
    ...beside.flatMap((part) => part.required ?? []),
  ]
  return isOpen && !named.some((name) => declared.has(name))
}

/** Reports, once per text, the keywords left out of the schema that `members` stand for. */
function warnLeftOut(members: readonly Schema[], kept: readonly Schema[], warned: Set<string>) {
  const names = members.flatMap((member) => refSchemaName(member) ?? [])
  const left = members
    .filter((member) => !kept.includes(member))
    .flatMap(
      (member) => refSchemaName(member) ?? Object.keys(member).filter((key) => ASSERTIONS.has(key)),
    )
  const message = `[asphodelos] ${[...new Set(left)].join(', ')} written with ${names.join(', ') || 'an allOf'} is left out: they cannot be generated as one schema`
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
 * one. Objects with properties of their own stay an `allOf`, which `t.Intersect` checks; anything
 * else becomes one schema, a copy of the component joined with the keywords. What cannot be joined
 * is left out with a warning.
 */
function together(
  schema: Schema,
  context: Context,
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
  // A member with nothing to check, a description on its own, would only widen the intersection.
  const hasReference = listed.some((member) => member.$ref !== undefined)
  const members = listed.filter(
    (member) =>
      member.$ref !== undefined ||
      isAsserting(member) ||
      (member.type !== undefined && !hasReference),
  )
  const [first] = members
  if (!first) return { schema, within }
  const beside: Schema = { ...rest, ...(isNullable(own) ? { nullable: true } : {}) }
  // One member stands for the schema, with whatever keywords are beside a reference of its own.
  const alone = (member: Schema) =>
    together(
      member.$ref === undefined ? { ...beside, allOf: [member] } : { ...member, ...beside },
      context,
    )
  if (members.length === 1) return alone(first)
  const copied = new Set<string>()
  const parts = members.map((member) => flatten(member, schemas, within, copied))
  if (isIntersection(parts, isOwn ? parts.at(-1) : undefined)) {
    const isAsWritten = name === null && !isOwn && members.length === listed.length
    const objects = isOwn
      ? [...members.slice(0, -1), { ...keywords, type: 'object' as const }]
      : members
    return { schema: isAsWritten ? schema : { ...beside, allOf: objects }, within }
  }
  const joined = parts.every((part) => part !== undefined)
    ? join([...parts.flat(), plain(rest)], isNullable(own))
    : undefined
  if (joined) return { schema: joined, within: new Set([...within, ...copied]) }
  const held = members.filter(
    (member, index) => member !== keywords && objectNames(parts[index]) !== undefined,
  )
  const [kept = members.find((member) => member.$ref !== undefined) ?? first, ...others] = held
  warnLeftOut(members, [kept, ...others], warned)
  return others.length === 0 ? alone(kept) : { schema: { ...beside, allOf: held }, within }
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
