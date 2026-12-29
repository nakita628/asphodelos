import { isSchemaArray, isTypeArray } from '../../guard/index.js'
import {
  arrayLengthExpr,
  hasNumericConstraint,
  hasStringConstraint,
  numericFakerExpr,
  stringFakerExpr,
} from '../../helper/faker.js'
import { refSchemaName, schemaType } from '../../helper/schema.js'
import type { OpenAPI, Schema, Type } from '../../openapi/index.js'
import { filterDefined } from '../../utils/index.js'

// A JS object key that is a valid identifier is emitted bare; anything else is
// quoted so a hostile property name cannot break out of the object literal.
function safeObjectKey(key: string) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? key : JSON.stringify(key)
}

// Identifier for a schema's mock factory. Dots are dropped (`Foo.Bar` →
// `FooBar`) and any other non-identifier character is neutralized so a hostile
// `$ref`/component name cannot inject code at the call site.
/**
 * Exported for its unit tests; nothing outside this module imports it.
 *
 * @internal
 */
export function mockName(schemaName: string) {
  return `mock${schemaName.replaceAll('.', '').replaceAll(/[^A-Za-z0-9_$]/gu, '_')}`
}

const FORMAT_TO_FAKER: { [k: string]: string } = {
  date: 'faker.date.past().toISOString().slice(0, 10)',
  'date-time': 'faker.date.past().toISOString()',
  // Elysia's `time` requires the zone (RFC 3339 `full-time`); `iso-time` below does not.
  time: 'faker.date.past().toISOString().slice(11)',
  uri: 'faker.internet.url()',
  url: 'faker.internet.url()',
  email: 'faker.internet.email()',
  ipv4: 'faker.internet.ipv4()',
  ipv6: 'faker.internet.ipv6()',
  hostname: 'faker.internet.domainName()',
  uuid: 'faker.string.uuid()',
  password: 'faker.internet.password()',
  binary: 'new Blob([faker.string.alphanumeric(100)])',
  byte: 'btoa(faker.string.alphanumeric(10))',
  int32: 'faker.number.int({ min: -2147483648, max: 2147483647 })',
  int64: 'faker.number.int({ min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER })',
  float: 'faker.number.float({ min: 0, max: 1000, fractionDigits: 2 })',
  double: 'faker.number.float({ min: 0, max: 1000000, fractionDigits: 4 })',
  // The other string formats Elysia registers with TypeBox (`elysia/formats`), so a mocked
  // value passes the model's own format check, plus common ones it leaves unchecked.
  'iso-time': 'faker.date.past().toISOString().slice(11, 19)',
  'iso-date-time': 'faker.date.past().toISOString()',
  // oxlint-disable-next-line no-template-curly-in-string -- emitted source: the `${...}` is the generated template literal
  duration: '`P${faker.number.int({ min: 1, max: 30 })}D`',
  'uri-reference': 'faker.internet.url()',
  'uri-template': 'faker.internet.url()',
  // oxlint-disable-next-line no-template-curly-in-string -- emitted source: the `${...}` is the generated template literal
  'json-pointer': '`/${faker.string.alpha(8)}`',
  // oxlint-disable-next-line no-template-curly-in-string -- emitted source: the `${...}` is the generated template literal
  'json-pointer-uri-fragment': '`#/${faker.string.alpha(8)}`',
  // oxlint-disable-next-line no-template-curly-in-string -- emitted source: the `${...}` is the generated template literal
  'relative-json-pointer': '`0/${faker.string.alpha(8)}`',
  iri: 'faker.internet.url()',
  'iri-reference': 'faker.internet.url()',
  'idn-email': 'faker.internet.email()',
  'idn-hostname': 'faker.internet.domainName()',
  uuidv4: 'faker.string.uuid({ version: 4 })',
  uuidv7: 'faker.string.uuid({ version: 7 })',
  ulid: 'faker.string.ulid()',
  nanoid: 'faker.string.nanoid()',
  jwt: 'faker.internet.jwt()',
  emoji: 'faker.internet.emoji()',
  mac: 'faker.internet.mac()',
  e164: "faker.phone.number({ style: 'international' })",
  decimal: 'faker.commerce.price()',
}

const TYPE_TO_FAKER: { [k: string]: string } = {
  string: 'faker.string.alpha({ length: { min: 5, max: 20 } })',
  number: 'faker.number.float({ min: 0, max: 1000, fractionDigits: 2 })',
  integer: 'faker.number.int({ min: 1, max: 1000 })',
  boolean: 'faker.datatype.boolean()',
  date: 'faker.date.past().toISOString()',
  null: 'null',
}

const PROPERTY_NAME_TO_FAKER: { [k: string]: string } = {
  id: 'faker.number.int({ min: 1, max: 99999 })',
  uuid: 'faker.string.uuid()',
  email: 'faker.internet.email()',
  name: 'faker.person.fullName()',
  firstName: 'faker.person.firstName()',
  lastName: 'faker.person.lastName()',
  username: 'faker.internet.username()',
  password: 'faker.internet.password()',
  phone: 'faker.phone.number()',
  address: 'faker.location.streetAddress()',
  city: 'faker.location.city()',
  state: 'faker.location.state()',
  country: 'faker.location.country()',
  zip: 'faker.location.zipCode()',
  zipCode: 'faker.location.zipCode()',
  url: 'faker.internet.url()',
  website: 'faker.internet.url()',
  createdAt: 'faker.date.past().toISOString()',
  updatedAt: 'faker.date.recent().toISOString()',
  deletedAt: 'faker.date.past().toISOString()',
  title: 'faker.lorem.sentence()',
  description: 'faker.lorem.paragraph()',
  content: 'faker.lorem.paragraphs(2)',
  status: "faker.helpers.arrayElement(['active', 'inactive', 'pending'])",
  type: "faker.helpers.arrayElement(['A', 'B', 'C'])",
  price: 'faker.number.float({ min: 1, max: 10000, fractionDigits: 2 })',
  quantity: 'faker.number.int({ min: 1, max: 100 })',
  count: 'faker.number.int({ min: 0, max: 1000 })',
  age: 'faker.number.int({ min: 1, max: 120 })',
}

// `Object.hasOwn`: a document value such as `format: constructor` or a property named
// `toString` must not resolve to an `Object.prototype` member.
function lookup(table: { readonly [k: string]: string }, key: string) {
  return Object.hasOwn(table, key) ? table[key] : undefined
}

// A format or property-name hint is only a guess, so it is used only when the value it produces
// fits the declared `type` — otherwise the mock contradicts the model (a string `status` on an
// `integer` field). The value is read off the expression's head (a template literal starts with a
// backtick, so it stays a string). An untyped schema accepts any hint; `number` also accepts an
// integer.
function isHintCompatible(type: Type | undefined, expr: string) {
  if (type === undefined) return true
  const isInt = expr.startsWith('faker.number.int(')
  if (type === 'integer') return isInt
  if (type === 'number') return isInt || expr.startsWith('faker.number.float(')
  if (type === 'string') return !expr.startsWith('faker.number.')
  return false
}

// Also tried in camelCase, so `created_at` and `first-name` hit `createdAt` and `firstName`.
function propertyNameHint(propertyName: string) {
  return (
    lookup(PROPERTY_NAME_TO_FAKER, propertyName) ??
    lookup(
      PROPERTY_NAME_TO_FAKER,
      propertyName.replaceAll(/[_-]+([a-zA-Z0-9])/gu, (_: string, letter: string) =>
        letter.toUpperCase(),
      ),
    )
  )
}

function isNullType(type: Type | readonly Type[] | undefined) {
  return isTypeArray(type) ? type.includes('null') : type === 'null'
}

/** The knobs of the mock config that shape generated values. */
export type FakerOptions = {
  readonly arrayMin?: number
  readonly arrayMax?: number
  /** Use a schema's own scalar `example` / `examples[0]` (`useExamples: 'all'`). */
  readonly useExamples?: boolean
  /**
   * The components that lead back to the one being mocked. Their factories take the `depth` they
   * are called at, and past it the mock is the shortest there is.
   */
  readonly cycle?: ReadonlySet<string>
  /** Whether the depth has been checked around what is mocked. */
  readonly isDeeper?: boolean
  /** How many factories the shortest mock of each component calls, one inside another. */
  readonly heights?: ReadonlyMap<string, number>
}

// How many calls of a cycle a mock follows before it takes the shortest way to its end, and how
// many it makes where every way leads back, so that no value could end it.
const DEEPER = 'depth < 2'
const TOO_DEEP = 'depth > 1'

// Reads a schema's own example: `example` (OpenAPI 3.0), else the first entry of JSON Schema's
// `examples` array (OpenAPI 3.1).
function schemaExample(schema: Schema): unknown {
  if (schema.example !== undefined) return schema.example
  return Array.isArray(schema.examples) ? schema.examples[0] : undefined
}

// Renders a scalar example as code, or `undefined` when it cannot stand in for the schema's type.
// Object and array examples are built from their members instead, whose own examples still apply.
function exampleLiteral(schema: Schema) {
  const example = schemaExample(schema)
  if (example === undefined || schema.$ref !== undefined) return undefined
  const types = isTypeArray(schema.type) ? schema.type : schema.type ? [schema.type] : []
  // Without a declared type (a combinator sibling) the literal cannot be checked, so the
  // generated value is kept.
  if (types.length === 0 && !schema.enum) return undefined
  const isAccepted = (type: Type) => types.length === 0 || types.includes(type)
  if (example === null) return isAccepted('null') || schema.nullable ? 'null' : undefined
  if (schema.enum && !schema.enum.some((member) => member === example)) return undefined
  const asConst = schema.enum ? ' as const' : ''
  if (typeof example === 'string') {
    return isAccepted('string') && schema.format !== 'binary'
      ? `${JSON.stringify(example)}${asConst}`
      : undefined
  }
  if (typeof example === 'number') {
    if (!(isAccepted('number') || (isAccepted('integer') && Number.isInteger(example)))) {
      return undefined
    }
    return `${JSON.stringify(example)}${asConst}`
  }
  if (typeof example === 'boolean') {
    return isAccepted('boolean') ? `${String(example)}${asConst}` : undefined
  }
  return undefined
}

/** The schemas of a tuple, which holds one value for each. */
function tuplePlaces(schema: Schema): readonly Schema[] | undefined {
  return schema.prefixItems ?? (isSchemaArray(schema.items) ? schema.items : undefined)
}

/**
 * The schema of the entries a map is mocked with. Of a map of anything only as many are made as it
 * needs, and `propertyNames` / `patternProperties` constrain keys a random key would violate.
 */
function entrySchema(schema: Schema): Schema | undefined {
  const { additionalProperties: entry = true, minProperties = 0 } = schema
  if (schema.properties ?? schema.propertyNames ?? schema.patternProperties) return undefined
  if (typeof entry === 'object') return entry
  return entry && minProperties > 0 ? {} : undefined
}

function unionOf(schema: Schema) {
  return [schema.oneOf, schema.anyOf].find((members) => members && members.length > 0)
}

/** Whether a schema is one of literals, or a choice of those. */
function isListed(schema: Schema): boolean {
  return unionOf(schema)?.every(isListed) ?? ('const' in schema || schema.enum !== undefined)
}

/** Whether a schema says it is no object: a scalar, a list, or a choice of those. */
function isPlain(schema: Schema): boolean {
  const types = isTypeArray(schema.type) ? schema.type : filterDefined([schema.type])
  return (
    unionOf(schema)?.every(isPlain) ??
    (isListed(schema) || (types.length > 0 && !types.includes('object')))
  )
}

/** A schema without `null`, which cannot be spread into an object. */
function withoutNull({ nullable: _nullable, ...schema }: Schema): Schema {
  if (!isTypeArray(schema.type)) return schema
  const [type = 'null', ...others] = schema.type.filter((kind) => kind !== 'null')
  return { ...schema, type: [type, ...others] }
}

/** Whether a schema says no more than what a value must not be, which is nothing to mock. */
function isRefusal(schema: Schema) {
  const said = Object.keys(schema).filter((key) => !key.startsWith('x-'))
  return said.length === 1 && schema.not !== undefined
}

/**
 * The members of an `allOf` that are mocked. Only objects are mocked together: of anything else one
 * member is, the narrowest there is.
 */
function mockedMembers({ allOf = [], properties }: Schema): readonly Schema[] {
  const members = allOf.filter((member) => !isRefusal(member))
  const plain = members.filter(isPlain)
  const narrowest =
    plain.find(isListed) ?? plain.find((member) => unionOf(member) === undefined) ?? plain[0]
  if (narrowest) return [narrowest]
  // A single member is the usual way to describe a reference, to a scalar as much as to an object.
  return members.length === 1 && !properties ? members : members.map(withoutNull)
}

/** The type a schema is mocked by: the keywords beside a combination do not type it. */
function mockedType(schema: Schema) {
  const isCombined = schema.allOf ?? schema.oneOf ?? schema.anyOf
  return isCombined && !isTypeArray(schema.type) ? schema.type : schemaType(schema)
}

/** Whether mocking a schema calls a factory that leads back here. */
function isRecursive(schema: Schema, { cycle }: FakerOptions) {
  return cycle !== undefined && shallowRefs(schema).some((name) => cycle.has(name))
}

/**
 * How many factories the shortest mock of a schema calls, one inside another: `Infinity` where every
 * mock leads back to itself, or where no value fits. What may be left out, empty or `null` calls
 * none. It reads a schema in the order `schemaToFaker` does.
 */
function heightOf(schema: Schema, heights: ReadonlyMap<string, number>): number {
  const isLiteral = schema.const !== undefined || (schema.enum && schema.enum.length > 0)
  if (isLiteral || schema.nullable || isNullType(schema.type)) return 0
  if (schema.enum) return Infinity
  if (schema.$ref) return 1 + (heights.get(refSchemaName(schema) ?? '') ?? 0)
  const highest = (parts: readonly Schema[]) =>
    Math.max(0, ...parts.map((part) => heightOf(part, heights)))
  const { properties = {}, items, minItems = 0, minProperties = 0 } = schema
  const required = filterDefined((schema.required ?? []).map((name) => properties[name]))
  const type = mockedType(schema)
  if (type === 'array') {
    const element = isSchemaArray(items) || minItems === 0 ? undefined : items
    return highest(tuplePlaces(schema) ?? filterDefined([element]))
  }
  if (type === 'object') {
    const entry = minProperties === 0 ? undefined : entrySchema(schema)
    return highest([...required, ...filterDefined([entry])])
  }
  if (schema.allOf) return highest([...required, ...mockedMembers(schema)])
  const union = unionOf(schema)
  return union ? Math.min(...union.map((member) => heightOf(member, heights))) : 0
}

/** The height of every component, found from those that call none up. */
export function heightsOf(
  schemas: { readonly [k: string]: Schema },
  heights: ReadonlyMap<string, number> = new Map(
    Object.keys(schemas).map((name) => [name, Infinity]),
  ),
): ReadonlyMap<string, number> {
  const next = new Map(
    Object.entries(schemas).map(([name, schema]) => [name, heightOf(schema, heights)]),
  )
  const isSettled = [...next].every(([name, height]) => height === heights.get(name))
  return isSettled ? heights : heightsOf(schemas, next)
}

/** Whether every mock of a schema leads back to itself, or there is none. */
function isEndless(schema: Schema, { heights = new Map() }: FakerOptions) {
  return heightOf(schema, heights) === Infinity
}

type Render = (schema: Schema, options: FakerOptions) => string

/** A rendered value that has to be there: where anything will do, `null` does. */
function present(value: string) {
  return value === 'undefined' ? 'null' : value
}

/** `count` values of `schema`, at least `least`: how many a list or a map holds, and what. */
function fill(
  schema: Schema,
  { count, least }: { readonly count: string; readonly least: number },
  options: FakerOptions,
  render: Render,
) {
  if (isEndless(schema, options)) return undefined
  if (!isRecursive(schema, options) || options.isDeeper) {
    return { length: count, value: present(render(schema, options)) }
  }
  const inner = least > 0 ? options : { ...options, isDeeper: true }
  return { length: `${DEEPER} ? ${count} : ${least}`, value: present(render(schema, inner)) }
}

/** The mock of a value that can be `absent`. */
function maybe(schema: Schema, absent: string, options: FakerOptions, render: Render) {
  const { nullable: _nullable, ...own } = schema
  if (isEndless(own, options)) return absent
  if (!isRecursive(own, options)) {
    return `faker.helpers.arrayElement([${render(own, options)}, ${absent}])`
  }
  const value = `faker.helpers.maybe(() => (${render(own, { ...options, isDeeper: true })}))`
  const deeper = options.isDeeper ? value : `(${DEEPER} ? ${value} : undefined)`
  return absent === 'undefined' ? deeper : `${deeper} ?? ${absent}`
}

/** The mock of one of several schemas; past the depth, of one that ends first. */
function choose(schemas: readonly Schema[], options: FakerOptions, render: Render) {
  const ending = schemas.filter((schema) => !isEndless(schema, options))
  const members = ending.length === 0 ? schemas : ending
  const recursive = members.filter((schema) => isRecursive(schema, options))
  if (recursive.length === 0) {
    const variants = members.map((schema) => present(render(schema, options))).join(', ')
    return `faker.helpers.arrayElement([${variants}])`
  }
  // Only the chosen one is made, as each may be a tree of its own.
  const lazy = (from: readonly Schema[], isDeeper = options.isDeeper) =>
    from.map((schema) => `() => (${present(render(schema, { ...options, isDeeper }))})`).join(', ')
  const heights = members.map((schema) => heightOf(schema, options.heights ?? new Map()))
  const first = members.filter((schema, index) =>
    recursive.length < members.length
      ? !recursive.includes(schema)
      : heights[index] === Math.min(...heights),
  )
  const others = members.filter((schema) => !first.includes(schema))
  const variants =
    options.isDeeper || others.length === 0
      ? lazy(members)
      : `${lazy(first)}, ...(${DEEPER} ? [${lazy(others, true)}] : [])`
  // `any`, as it may be spread into an object.
  return `faker.helpers.arrayElement<() => any>([${variants}])()`
}

export function schemaToFaker(
  schema: Schema,
  propertyName?: string,
  options: FakerOptions = {},
): string {
  if (schema.const !== undefined) {
    return `${JSON.stringify(schema.const)} as const`
  }
  if (options.useExamples) {
    const example = exampleLiteral(schema)
    if (example !== undefined) return example
  }
  if (schema.enum && schema.enum.length > 0) {
    const values = schema.enum.map((v) => JSON.stringify(v)).join(', ')
    return `faker.helpers.arrayElement([${values}] as const)`
  }
  // A reference that leads back here may end in `null`.
  if (schema.nullable && isRecursive(schema, options)) {
    return maybe(schema, 'null', options, (own, inner) => schemaToFaker(own, propertyName, inner))
  }
  if (schema.$ref) {
    const refName = refSchemaName(schema)
    // The model knows nothing of a pointer into a component either.
    if (refName === null) return 'undefined'
    return `${mockName(refName)}(${options.cycle?.has(refName) ? 'depth + 1' : ''})`
  }
  // A `type: [..., 'null']` member may also be `null`, as the model's nullable union allows.
  if (isTypeArray(schema.type)) {
    const type = schemaType(schema)
    if (type === undefined || type === 'null') return 'null'
    const render: Render = (member, inner) => schemaToFaker(member, propertyName, inner)
    const typed: Schema = { ...schema, type }
    return schema.type.includes('null')
      ? maybe(typed, 'null', options, render)
      : render(typed, options)
  }
  const unnamed: Render = (member, inner) => schemaToFaker(member, undefined, inner)
  const type = mockedType(schema)
  const places = tuplePlaces(schema)
  if (type === 'array' && places) {
    return `[${places.map((place) => present(unnamed(place, options))).join(', ')}]`
  }
  if (type === 'array' && schema.items && !isSchemaArray(schema.items)) {
    const count = arrayLengthExpr(schema, options)
    const filled = fill(schema.items, { count, least: schema.minItems ?? 0 }, options, unnamed)
    return filled ? `Array.from({ length: ${filled.length} }, () => (${filled.value}))` : '[]'
  }
  const renderProps = (
    properties: { readonly [k: string]: Schema },
    required: readonly string[] | undefined,
  ) => {
    const requiredSet = new Set(required)
    return Object.entries(properties)
      .map(([k, v]) => {
        const key = safeObjectKey(k)
        const render: Render = (member, inner) => schemaToFaker(member, k, inner)
        // A `type: [..., 'null']` member already yields `null` from its own value.
        const isNullable = v.nullable === true || isNullType(v.type)
        if (!(requiredSet.has(k) || isNullable)) {
          return `${key}: ${maybe(v, 'undefined', options, render)}`
        }
        if (v.nullable) {
          return `${key}: ${maybe(v, 'null', options, render)}`
        }
        return `${key}: ${present(render(v, options))}`
      })
      .join(', ')
  }
  /** Between `min` and `max` entries of a map, by names of no meaning. */
  const renderEntries = (entry: Schema, min: number, max: number) => {
    const count = min === max ? `${min}` : `faker.number.int({ min: ${min}, max: ${max} })`
    const filled = fill(entry, { count, least: schema.minProperties ?? 0 }, options, unnamed)
    if (!filled) return '{}'
    return `Object.fromEntries(Array.from({ length: ${filled.length} }, () => [faker.string.alpha(8), ${filled.value}] satisfies [string, unknown]))`
  }
  if (type === 'object' && schema.properties) {
    const own = renderProps(schema.properties, schema.required)
    const { minProperties = 0, additionalProperties: other = true } = schema
    const lacking = minProperties - (schema.required ?? []).length
    if (lacking <= 0 || other === false) return `{ ${own} }`
    return `{ ${own}, ...${renderEntries(other === true ? {} : other, lacking, lacking)} }`
  }
  const entry = entrySchema(schema)
  if (type === 'object' && entry) {
    // A map (`t.Record(t.String(), X)`) gets a few entries so consumers see its shape.
    const max = schema.maxProperties ?? Math.max(schema.minProperties ?? 1, 3)
    return renderEntries(entry, schema.minProperties ?? Math.min(1, max), max)
  }
  const members = mockedMembers(schema)
  const [only] = members
  if (only && members.length === 1 && (isPlain(only) || !schema.properties)) {
    return schemaToFaker(only, propertyName, options)
  }
  if (only) {
    const merged = members
      .map((member) => `...${schemaToFaker(member, propertyName, options)}`)
      .join(', ')
    if (schema.properties) {
      return `{ ${merged}, ${renderProps(schema.properties, schema.required)} }`
    }
    return `{ ${merged} }`
  }
  const union = unionOf(schema)
  if (union) {
    return choose(union, options, (member, inner) => schemaToFaker(member, propertyName, inner))
  }
  // An explicit numeric constraint is first-class input that the host (Elysia)
  // enforces, so it must win over the numeric format hints (int32/int64/float/
  // double) whose hard-coded ranges ignore it. A declared *string* format
  // (email/uuid/date-time…) is itself host-enforced, so it must be KEPT even
  // alongside a length constraint: dropping it for `alpha` would satisfy length
  // but guarantee a format rejection. The property-name map, by contrast, is a
  // name-based guess the host does not enforce, so a length/numeric constraint
  // suppresses it in favor of the constraint-aware type path. Either hint is
  // used only when its value fits the declared `type`.
  const constrainedNumeric =
    (type === 'integer' || type === 'number') && hasNumericConstraint(schema)
  const constrainedString = type === 'string' && hasStringConstraint(schema)
  const formatFaker = schema.format ? lookup(FORMAT_TO_FAKER, schema.format) : undefined
  if (formatFaker && !constrainedNumeric && isHintCompatible(type, formatFaker)) {
    return formatFaker
  }
  const nameHint = propertyName ? propertyNameHint(propertyName) : undefined
  if (nameHint && !constrainedNumeric && !constrainedString && isHintCompatible(type, nameHint)) {
    return nameHint
  }
  if (type === 'string') return stringFakerExpr(schema)
  if (type === 'integer') return numericFakerExpr(schema, true)
  if (type === 'number') return numericFakerExpr(schema, false)
  // A free-form object is `t.Object({})`, which `{}` satisfies.
  if (type === 'object') return '{}'
  if (type === 'array') return '[]'
  return (type ? lookup(TYPE_TO_FAKER, type) : undefined) ?? 'undefined'
}

/** The schemas a schema is mocked from, besides the component it refers to. */
function mockedParts(schema: Schema): readonly Schema[] {
  const items = isSchemaArray(schema.items) ? undefined : schema.items
  return [
    ...Object.values(schema.properties ?? {}),
    ...(tuplePlaces(schema) ?? filterDefined([items])),
    ...filterDefined([entrySchema(schema)]),
    ...mockedMembers(schema),
    ...(schema.oneOf ?? []),
    ...(schema.anyOf ?? []),
  ]
}

// Transitively collect every `#/components/schemas/*` name a schema is mocked from, guarding
// against cycles via `visited`.
export function collectSchemaRefs(
  schema: Schema,
  schemas?: { readonly [k: string]: Schema },
  visited: Set<string> = new Set<string>(),
): readonly string[] {
  if (schema.$ref) {
    const refName = refSchemaName(schema)
    if (refName === null || visited.has(refName)) return [] as const
    visited.add(refName)
    const referenced = schemas?.[refName]
    return [
      refName,
      ...(referenced ? collectSchemaRefs(referenced, schemas, visited) : ([] as const)),
    ]
  }
  return mockedParts(schema).flatMap((part) => collectSchemaRefs(part, schemas, visited))
}

function shallowRefs(schema: Schema): readonly string[] {
  return [...filterDefined([refSchemaName(schema)]), ...mockedParts(schema).flatMap(shallowRefs)]
}

function reachesSelf(
  start: string,
  target: string,
  schemas: { [k: string]: Schema },
  visited: Set<string> = new Set<string>(),
): boolean {
  if (start === target) return true
  if (visited.has(start)) return false
  visited.add(start)
  const schema = schemas[start]
  if (!schema) return false
  return shallowRefs(schema).some((dep) => reachesSelf(dep, target, schemas, visited))
}

function topologicalOrder(
  usedSchemaNames: Set<string>,
  schemas: { [k: string]: Schema },
): readonly string[] {
  const visit = (name: string, visited: Set<string>, visiting: Set<string>): string[] => {
    if (visited.has(name) || !usedSchemaNames.has(name) || visiting.has(name)) return [] as const
    const nextVisiting = new Set(visiting).add(name)
    const schema = schemas[name]
    const depOrder = schema
      ? collectSchemaRefs(schema, schemas, new Set([name])).flatMap((dep) => {
          const subOrder = visit(dep, visited, nextVisiting)
          for (const n of subOrder) {
            visited.add(n)
          }
          return subOrder
        })
      : ([] as const)
    visited.add(name)
    return [...depOrder, name] as const
  }
  const visited = new Set<string>()
  return [...usedSchemaNames].flatMap((name) => visit(name, visited, new Set()))
}

// One `function mockX() { return <faker> }` per used component schema, ordered so
// a factory is declared before the factories that call it. Schemas on a reference
// cycle get a `: any` return type to escape TypeScript's infinite type expansion,
// and the depth they are called at, for the mock to end.
export function makeMockFunctions(
  spec: OpenAPI,
  usedSchemaNames: Set<string>,
  options: FakerOptions = {},
) {
  if (!spec.components?.schemas || usedSchemaNames.size === 0) return ''
  const schemas = spec.components.schemas
  const heights = options.heights ?? heightsOf(schemas)
  return topologicalOrder(usedSchemaNames, schemas)
    .map((name) => {
      const schema = schemas[name]
      if (!schema) return `function ${mockName(name)}() {\n  return undefined\n}`
      const cycle = new Set(shallowRefs(schema).filter((dep) => reachesSelf(dep, name, schemas)))
      const isCyclic = cycle.size > 0
      const inner = { ...options, heights, ...(isCyclic ? { cycle } : {}) }
      const value = present(schemaToFaker(schema, undefined, inner))
      if (!isCyclic) return `function ${mockName(name)}() {\n  return ${value}\n}`
      const end = heights.get(name) === Infinity ? `  if (${TOO_DEEP}) return undefined\n` : ''
      // A parameter that is not read has to say so where unused ones are errors.
      const depth = /\bdepth\b/u.test(`${end}${value}`) ? 'depth' : '_depth'
      return `function ${mockName(name)}(${depth} = 0): any {\n${end}  return ${value}\n}`
    })
    .join('\n\n')
}
