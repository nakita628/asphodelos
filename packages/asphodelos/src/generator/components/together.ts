import { isRecord, isSchemaArray } from '../../guard/index.js'
import { refSchemaName } from '../../helper/schema.js'
import type { OpenAPI, Schema, Type } from '../../openapi/index.js'
import { filterDefined } from '../../utils/index.js'
import {
  ASSERTIONS,
  commonTypes,
  isAccepting,
  isAsserting,
  isAssertion,
  isDate,
  isNullable,
  isOpen,
  isRefusingNull,
  isSame,
  join,
  NULLABLE,
  plain,
  requiredOf,
  typesOf,
} from './join.js'
import type { Nest } from './join.js'
import { DATA_KEYS, DATA_MAPS, NAMED_KEYS } from './schemas.js'

type Context = {
  readonly schemas: { readonly [name: string]: Schema }
  /** The components whose copy this schema is in: a copy never holds itself. */
  readonly within: ReadonlySet<string>
  /** How many copies this schema is in, one inside another. */
  readonly depth: number
  /** How many branches the unions around this schema are written out as. */
  readonly ways: number
  /** The components whose value this schema describes: not what one of them has inside. */
  readonly self: ReadonlySet<string>
  /** Those of them that are unions being written out, so what they say is written already. */
  readonly held: ReadonlyMap<string, Component>
  /** What is left out, each thing once. */
  readonly warnings: Set<string>
  /** The components not copied for where they are: too deep, or inside a copy of themselves. */
  readonly beneath: Set<string>
  /** The schemas that are not written in place, but in the components copied there. */
  readonly foreign: WeakSet<object>
}

// A copy inside a copy is written out along every way that leads to it, so components that all
// name one another with keywords would grow without end.
const MAX_DEPTH = 3

// Each branch of a union is written out with everything that holds beside the union, with the
// unions further inside as well, and several unions make a branch of every combination.
const MAX_BRANCHES = 64

/** The context of a value inside the one of `context`. */
function inside(context: Context): Context {
  return context.self.size === 0 ? context : { ...context, self: new Set(), held: new Map() }
}

/** One of the schemas that hold together, and the components it was reached through. */
type Part = { readonly schema: Schema; readonly from: readonly string[] }

/** The parts of a schema, and the properties that they, or parts met before them, declare. */
type Parts = { readonly parts: readonly Part[]; readonly names: readonly string[] }

/** What is known of a component met before: whether it refused `null`, and what it declares. */
type Component = { readonly isNull: boolean; readonly names: readonly string[] }

/**
 * `own`, written beside what declares `names`. What it says of any other property, its
 * `additionalProperties`, starts past those: read apart, it would refuse the component's own.
 */
function beyond(own: Schema, names: readonly string[]): Schema {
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
  seen: Map<string, Component>,
): Parts | undefined {
  const { $ref, allOf, ...own } = schema
  const name = refSchemaName(schema)
  const target = name !== null && Object.hasOwn(schemas, name) ? schemas[name] : undefined
  if ($ref !== undefined && (name === null || !target || from.includes(name))) return undefined
  // `nullable` beside a reference is said of all it stands for.
  const isHeldNull = isNull || isNullable(own)
  const component = (): Parts | undefined => {
    if (name === null || !target) return { parts: [], names: [] }
    const before = seen.get(name)
    if (before && (isHeldNull || !before.isNull)) return { parts: [], names: before.names }
    const found = flatten(target, schemas, { from: [...from, name], isNull: isHeldNull }, seen)
    if (found) seen.set(name, { isNull: isHeldNull, names: found.names })
    return found
  }
  const groups = [
    component(),
    ...membersOf(allOf).map((member) =>
      flatten(member, schemas, { from, isNull: isHeldNull }, seen),
    ),
  ]
  if (!groups.every((group) => group !== undefined)) return undefined
  const held = groups.flatMap(({ names }) => names)
  const part = beyond(plain(own), held)
  return {
    parts: [
      ...groups.flatMap(({ parts }) => parts),
      { schema: isNull ? { ...part, ...NULLABLE } : part, from },
    ],
    names: [...new Set([...held, ...Object.keys(own.properties ?? {})])],
  }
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
type Member = {
  readonly schema: Schema
  readonly parts: readonly Part[] | undefined
  /** The properties the parts declare. */
  readonly names: readonly string[]
  /** The properties that only a member of a union among the parts declares. */
  readonly either: readonly string[]
  /** The components the parts were reached through. */
  readonly components: ReadonlyMap<string, Component>
  /** Whether the component it refers to says of itself what is not said here. */
  readonly isOverstating: boolean
}

function isEvery(member: Member, is: (part: Schema) => boolean) {
  return member.parts?.every(({ schema }) => is(schema)) === true
}

function isSome(member: Member, is: (part: Schema) => boolean) {
  return member.parts?.some(({ schema }) => is(schema)) === true
}

// The keywords of an object that are checked in a transform, each with a message of its own.
const WRAPPED = ['propertyNames', 'patternProperties', 'dependentRequired', 'dependentSchemas']

/** Whether TypeBox refuses a part in an intersection, as Elysia reads it through a transform. */
function isTransform(part: Schema) {
  const [type, ...others] = typesOf(part) ?? []
  // A union of it with `null` or with another type is no transform itself.
  if (isNullable(part) || others.length > 0 || part.enum) return false
  if (part['x-transform'] !== undefined || type === 'integer') return true
  if (type !== 'string') return WRAPPED.some((key) => key in part && `x-${key}-message` in part)
  const steps = ['x-trim', 'x-toLowerCase', 'x-toUpperCase', 'x-normalize', 'x-lowercase']
  return isDate(part.format) || [...steps, 'x-uppercase'].some((key) => key in part)
}

/**
 * The keywords of a member that an intersection with the others holds no value to. Each member is
 * checked on its own, so what one narrows or requires of a property that another declares renders
 * nothing.
 */
function unchecked(member: Member, members: readonly Member[]): readonly string[] {
  const written = (member.parts ?? []).map(({ schema }) => schema)
  const others = members.filter((other) => other !== member)
  const elsewhere = new Set([
    ...others.flatMap(({ names }) => names),
    ...others.flatMap(({ either }) => either),
  ])
  const isLoose = written
    .flatMap(({ properties }) => Object.entries(properties ?? {}))
    .some(([name, property]) => elsewhere.has(name) && isNarrowing(property))
  const isRequiring = written
    .flatMap(requiredOf)
    .some((name) => !member.names.includes(name) && elsewhere.has(name))
  return [...(isLoose ? ['properties'] : []), ...(isRequiring ? ['required'] : [])]
}

/** Whether a part is an object that TypeBox intersects with others. */
function isObject(part: Schema) {
  return !isTransform(part) && (typesOf(part) ?? []).every((type) => type === 'object')
}

/**
 * Whether `t.Intersect` holds a value to every member of an `allOf`: unions, and objects of which
 * none narrows or requires a property that another member declares.
 */
function isIntersection(members: readonly Member[]) {
  const isShown = (member: Member) =>
    isEvery(member, isObject) &&
    isSome(member, (part) => 'properties' in part || 'additionalProperties' in part)
  return members.every(
    (member) =>
      (isSome(member, isUnion) || isShown(member)) && unchecked(member, members).length === 0,
  )
}

/** Whether a part renders none of its keywords: `{ maximum: 5 }`, an object that only requires. */
function isBare(part: Schema) {
  const checked = ['enum', 'properties', 'additionalProperties', 'minProperties', 'maxProperties']
  return !isRendered(part) || (part.type === 'object' && !checked.some((key) => key in part))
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

/** Says that `left` is left out of the schema that `members` are written in. */
function leaveOut(members: readonly Member[], left: readonly string[], warnings: Set<string>) {
  if (left.length === 0) return
  const names = members.flatMap(({ schema }) => refName(schema) ?? [])
  warnings.add(
    `[asphodelos] ${[...new Set(left)].join(', ')} written with ${names.join(', ') || 'other keywords'} is left out: they cannot be generated as one schema`,
  )
}

/** What a member says of the value, by name: the component it refers to, or its keywords. */
function saidBy({ schema }: Member): readonly string[] {
  const name = refName(schema)
  if (name !== undefined) return [name]
  const keywords = Object.entries(schema)
    .filter(isAssertion)
    .map(([key]) => key)
  return keywords.length > 0 ? keywords : ['type']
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

/** Every object in `value`, all the way down. */
function schemasIn(value: unknown): readonly object[] {
  if (Array.isArray(value)) return value.flatMap(schemasIn)
  return isRecord(value) ? [value, ...Object.values(value).flatMap(schemasIn)] : []
}

// What a reference cannot carry: beside one, the generators do not read it.
const EFFECTS = ['default', 'x-error-message', 'x-readonly'] as const

function hasEffect(schema: Schema) {
  return EFFECTS.some((key) => key in schema)
}

/** `schema` without what it says of itself. */
function withoutNotes(schema: Schema): Schema {
  const said = new Set<string>([...EFFECTS, 'title', 'description', 'example', 'examples'])
  const entries = Object.entries(schema)
  const left = entries.filter(([key]) => !said.has(key))
  return left.length === entries.length ? schema : Object.fromEntries(left)
}

/**
 * One schema for `members`, with the components they name copied in, and for the keywords and the
 * description written beside them; `undefined` when there is none. `conflicts` collects what had
 * to be left out where two of them speak of one property.
 */
function copy(
  members: readonly Member[],
  own: { readonly keywords: Schema; readonly beside: Schema },
  context: Context,
  conflicts: Set<string>,
): Schema | undefined {
  const { within, depth, foreign } = context
  const parts = members.flatMap((member) => member.parts ?? [])
  const names = members.flatMap((member) => member.names)
  const copied = new Set(parts.flatMap(({ from }) => from))
  const isWritable =
    members.every((member) => member.parts !== undefined) &&
    !parts.some(({ schema }) => isOpaque(schema))
  if (!isWritable) return undefined
  const isTooDeep = copied.size > 0 && depth >= MAX_DEPTH
  if (isTooDeep || [...copied].some((component) => within.has(component))) {
    for (const component of copied) context.beneath.add(component)
    return undefined
  }
  const nest: Nest = (a, b, unnamed) => {
    // Nothing generated refuses every value, as `false` does.
    if (a !== b && (a === false || b === false)) return undefined
    if (isOpen(b) && a !== unnamed) return a
    if (isOpen(a) && b !== unnamed) return b
    if (isSame(a, b)) return a
    if (!isRecord(a) || !isRecord(b)) return undefined
    // Each step goes further into what is written in place, or counts as another copy.
    const isDeeper = [a, b].every((side) => side.$ref !== undefined || foreign.has(side))
    const inner = { ...inside(context), warnings: conflicts, depth: isDeeper ? depth + 1 : depth }
    const joined = together({ allOf: [a, b] }, inner, { unnamed })
    if (isDeeper) foreign.add(joined)
    return joined
  }
  const all = new Set([...names, ...Object.keys(own.keywords.properties ?? {})])
  const written = parts.filter(({ from }) => from.length === 0).map(({ schema }) => schema)
  const said = new Set([...written, own.beside].flatMap(Object.keys))
  // The components are read here for the first time; the rest of the schema already is.
  const read = ({ schema, from }: Part, components: Member['components']): Schema => {
    const declared = components.get(from.at(-1) ?? '')?.names
    if (!declared) return schema
    // What a component says of itself (its description, its `default`) is not said of a schema
    // that declares more, and what is written here comes before it.
    const isExtended = declared.length < all.size
    const [keywords, { type, nullable, ...rest }] = split(schema)
    const described = Object.entries(rest).filter(([key]) => !isExtended && !said.has(key))
    const part = { ...keywords, ...Object.fromEntries(described) }
    const typed = { ...(type === undefined ? {} : { type }), ...(nullable ? NULLABLE : {}) }
    const inner = { ...context, within: new Set([...within, ...from]), depth: depth + 1 }
    const found = visitNested({ ...typed, ...part }, inner)
    for (const nested of Object.values(found).flatMap(schemasIn)) foreign.add(nested)
    return found
  }
  const copies = members.flatMap((member) =>
    (member.parts ?? []).map((part) => read(part, member.components)),
  )
  return join(
    [...copies, beyond(plain(own.keywords), names), plain(own.beside)],
    isNullable(own.beside),
    nest,
  )
}

/** Whether `members` contradict each other, apart from the keywords beside them. */
function isContrary(members: readonly Member[], context: Context) {
  const conflicts = new Set<string>()
  copy(
    members,
    { keywords: {}, beside: {} },
    { ...context, warnings: new Set(), beneath: new Set() },
    conflicts,
  )
  return conflicts.size > 0
}

function isWithoutNull(part: Schema) {
  return isRefusingNull(part) && !isNullable(part)
}

/** Whether an object says nothing of the value but what the component `reference` names says too. */
function isImplied(member: Member, reference: Member) {
  const said = (reference.parts ?? []).map(({ schema }) => schema)
  const isNullLeft = said.some(isNullable) && !said.some(isWithoutNull)
  const isSaid = ([name, property]: readonly [string, unknown]) =>
    said.some(({ properties }) => isSame(properties?.[name], property))
  const required = new Set(said.flatMap(requiredOf))
  return isEvery(member, (part) => {
    const { properties, required: _required, ...others } = part
    return (
      isObject(part) &&
      !(isNullLeft && isWithoutNull(part)) &&
      !isAsserting(others) &&
      Object.entries(properties ?? {}).every(isSaid) &&
      requiredOf(part).every((name) => required.has(name))
    )
  })
}

/** The schemas that hold together in `members`. */
function partsOf(members: readonly Member[]) {
  return members.flatMap((member) => member.parts ?? []).map(({ schema }) => schema)
}

/** The last default that one of `given` has and all of `members` accept. */
function fallbackOf(given: readonly Schema[], members: readonly Member[]) {
  const parts = partsOf(members)
  return given
    .map((schema) => schema.default)
    .findLast((value) => value !== undefined && parts.every((part) => isAccepting(part, value)))
}

/** Whether nothing is of a type, or a literal, that all of `parts` allow. */
function isNever(parts: readonly Schema[]) {
  const types = parts.map(typesOf).reduce(commonTypes, undefined)
  const literals = parts.find((part) => part.enum !== undefined)?.enum
  const isTaken = (literal: unknown) => parts.every((part) => isAccepting(part, literal))
  return types?.length === 0 || literals?.some(isTaken) === false
}

/**
 * Whether `null` passes a schema, and all that it refers to: `undefined` where it says nothing of
 * it, and so refuses none.
 */
function isTakingNull(
  schema: Schema,
  schemas: Context['schemas'],
  seen: ReadonlySet<string> = new Set(),
): boolean | undefined {
  if (isNullable(schema) || schema.type === 'null') return true
  if (isRefusingNull(schema)) return false
  const name = refSchemaName(schema) ?? ''
  const target = Object.hasOwn(schemas, name) && !seen.has(name) ? schemas[name] : undefined
  const further = target ? new Set([...seen, name]) : seen
  const read = (one: Schema) => isTakingNull(one, schemas, further)
  const isLiteral = schema.const === null || schema.enum?.includes(null) === true
  const said = new Set([
    isLiteral ? true : undefined,
    ...(target ? [target] : []).map(read),
    ...membersOf(schema.allOf).map(read),
    ...[schema.oneOf, schema.anyOf].flatMap((list) => {
      if (!isSchemaArray(list)) return []
      const each = new Set(list.map(read))
      return [each.has(true) ? true : each.has(undefined) ? undefined : false]
    }),
  ])
  if (said.has(false)) return false
  return said.has(true) ? true : undefined
}

/** A union as its choices, and what is written beside them. */
type Choices = {
  readonly lists: readonly (readonly Schema[])[]
  readonly rest: Schema
  /** The components it was reached through. */
  readonly from: readonly string[]
}

/**
 * The choices of a union: of the component it refers to, joined like the component itself, or of
 * the schema where it is written. `undefined` where it is no plain union, or a copy of a component
 * that this is in.
 */
function choicesOf(
  schema: Schema,
  context: Context,
  from: readonly string[] = [],
): Choices | undefined {
  const name = refSchemaName(schema)
  if (schema.$ref !== undefined) {
    const target =
      name !== null && Object.hasOwn(context.schemas, name) ? context.schemas[name] : undefined
    if (name === null || !target) return undefined
    const isWithin = context.within.has(name) || from.includes(name)
    if (isWithin || context.depth >= MAX_DEPTH) {
      context.beneath.add(name)
      return undefined
    }
    // What it leaves out is reported where the component is generated.
    const inner = {
      ...context,
      within: new Set([...context.within, ...from, name]),
      self: new Set([...context.self, ...from, name]),
      depth: context.depth + 1,
      warnings: new Set<string>(),
    }
    const found = visit(target, inner)
    for (const nested of schemasIn(found)) context.foreign.add(nested)
    const choices = choicesOf(found, context, [...from, name])
    return choices && isNullable(schema)
      ? { ...choices, rest: { ...choices.rest, ...NULLABLE } }
      : choices
  }
  const { oneOf, anyOf, ...rest } = schema
  const lists = [oneOf, anyOf].flatMap((list) => (isSchemaArray(list) ? [list] : []))
  if (lists.length === 0 || rest.allOf !== undefined || isOpaque(rest)) return undefined
  // `Pet` lists `Cat`, which extends `Pet`: written for a `Cat`, the union says nothing.
  const self = new Set([...context.self, ...from])
  const isSaid = (branch: Schema) => self.has(refSchemaName(branch) ?? '')
  return { lists: lists.filter((list) => !list.some(isSaid)), rest, from }
}

/** Whether an object is for no value that is written for `other`: one of them has to tell. */
function isApart(branch: Schema, other: Schema) {
  const { properties = {}, additionalProperties } = branch
  const declared = other.properties ?? {}
  const isTelling = (name: string) => {
    if (!Object.hasOwn(declared, name)) return true
    const [own, others] = [properties[name], declared[name]].map((property) =>
      property?.const === undefined ? property?.enum : [property.const],
    )
    return own !== undefined && others?.some((a) => own.some((b) => isSame(a, b))) === false
  }
  return additionalProperties === false || requiredOf(branch).some(isTelling)
}

/**
 * `branches` with the properties that only a later one declares, where nothing tells the two apart.
 * Elysia reads a value with the first branch that takes it, and drops what that does not declare.
 */
function withLater(branches: readonly Schema[]): readonly Schema[] {
  return branches.map((branch, index) => {
    const { properties } = branch
    if (!properties) return branch
    const later = branches.slice(index + 1).filter((other) => !isApart(branch, other))
    const names = later.flatMap((other) => Object.keys(other.properties ?? {}))
    const missing = names.filter((name) => !Object.hasOwn(properties, name))
    if (missing.length === 0) return branch
    const open = Object.fromEntries(missing.map((name): [string, Schema] => [name, {}]))
    return { ...branch, properties: { ...properties, ...open } }
  })
}

/** What one of the members of an `allOf` adds to a branch, and to what is beside the `allOf`. */
type Written = { readonly own?: Schema; readonly allOf: readonly Schema[] }

/** Every way to take one of each list. */
function combinations<T>(lists: readonly (readonly T[])[]): readonly (readonly T[])[] {
  return lists.reduce<readonly (readonly T[])[]>(
    (taken, list) => taken.flatMap((some) => list.map((one) => [...some, one])),
    [[]],
  )
}

/**
 * The branches of an `allOf` with unions among its members: for every way to take a branch of each
 * union, that branch joined with everything else. A way that contradicts itself has no value, and
 * no branch. `notes` are the unions without their branches, as far as they describe the whole.
 * `undefined` where the unions have to stay beside the rest: too many ways, or one that cannot be
 * written without a loss.
 */
function branchesOf({ members, keywords }: Group, context: Context, isNested: boolean) {
  const unions = members.map((member) =>
    isSome(member, isUnion) ? choicesOf(member.schema, context) : null,
  )
  if (unions.includes(undefined) || !unions.some((union) => union !== null)) return undefined
  const count = unions
    .flatMap((union) => union?.lists ?? [])
    .reduce((n, list) => n * list.length, context.ways)
  if (count > MAX_BRANCHES) return undefined
  const from = unions.flatMap((union) => union?.from ?? [])
  const inner = {
    ...context,
    within: new Set([...context.within, ...from]),
    self: new Set([...context.self, ...from]),
    held: new Map([
      ...context.held,
      ...unions.flatMap((union) => {
        const names = Object.keys(union?.rest.properties ?? {})
        return (union?.from ?? []).map((name) => [name, { isNull: false, names }] as const)
      }),
    ]),
    ways: count,
    warnings: new Set<string>(),
  }
  // What is written beside the `allOf`, or beside a union, stays beside what it lists: an
  // `additionalProperties` there starts past the properties that those declare.
  const written = members.map((member, index): readonly Written[] => {
    const union = unions[index]
    const isBeside = member.schema === keywords
    if (!union) return [isBeside ? { own: member.schema, allOf: [] } : { allOf: [member.schema] }]
    const [said, { type }] = split(union.rest)
    const own = { ...said, ...(type === undefined ? {} : { type }) }
    return combinations(union.lists).map((allOf) => {
      if (isBeside) return { own, allOf }
      if (Object.keys(own).length === 0) return { allOf }
      return { allOf: [allOf.length > 0 ? together({ ...own, allOf }, inner) : own] }
    })
  })
  const heldBy = (schema: Schema) =>
    flatten(schema, context.schemas, { from: [], isNull: false }, new Map(inner.held))?.parts.map(
      (part) => part.schema,
    ) ?? []
  const ways = combinations(written).map((taken) => {
    const own = taken.find((some) => some.own !== undefined)?.own
    const allOf = taken.flatMap((some) => some.allOf)
    const [only, ...more] = allOf
    const whole = own ? { ...own, ...(only ? { allOf } : {}) } : { allOf }
    const schema = !own && more.length === 0 && only ? only : whole
    return { schema, parts: heldBy(schema) }
  })
  // A verbatim transform would stand for all that is beside it.
  if (ways.some(({ parts }) => parts.some((part) => part['x-transform'] !== undefined))) {
    return undefined
  }
  const nested = isNested
    ? { unnamed: members.find((member) => member.isOverstating)?.schema }
    : undefined
  const branches = ways
    .filter(({ parts }) => !isNever(parts))
    .map(({ schema }) => (schema.allOf ? together(schema, inner, nested) : schema))
  if (inner.warnings.size > 0) return undefined
  // `null` passes them all where none of them refuses it.
  const isNull = isTakingNull({ allOf: members.map((member) => member.schema) }, context.schemas)
  // As for an object, what a component says of itself is not said of a schema that declares more.
  const isExtended = members.some((member) => member.names.length > 0)
  const notes = unions.flatMap((union) =>
    union && (union.from.length === 0 || !isExtended) ? [union.rest] : [],
  )
  return { branches: withLater(branches), isNull, notes }
}

/** What `notes` say of a schema as a whole, the last one where two of them say it. */
function noted(notes: readonly Pick<Member, 'schema'>[]): Schema {
  const {
    $ref: _ref,
    type: _type,
    nullable: _nullable,
    ...said
  }: Schema = Object.fromEntries(notes.flatMap(({ schema }) => Object.entries(split(schema)[1])))
  return said
}

/** Two declarations of a property, of which `unnamed` is what one object says of any other. */
type Nested = { readonly unnamed: unknown }

/** What is written together in a schema. */
type Group = {
  /** What says something of the value: a component, a member of an `allOf`, the keywords beside. */
  readonly members: readonly Member[]
  /** The members of an `allOf` with nothing to check: a `description`, a `default`. */
  readonly notes: readonly Member[]
  /** The component and the members of the `allOf`, those with nothing to check among them. */
  readonly listed: readonly Member[]
  /** The keywords beside, where there are any. */
  readonly keywords: Schema | undefined
  /** What describes the schema as a whole. */
  readonly beside: Schema
}

/** What is written together in `schema`, `undefined` where it is written alone. */
function gather(schema: Schema, { schemas, held }: Context, unnamed: unknown): Group | undefined {
  const { $ref, allOf, ...own } = schema
  const name = refSchemaName(schema)
  // Nor does anything go with a reference to anything but a component, which no generator reads.
  if ($ref === undefined ? allOf === undefined : name === null) return undefined
  const listed = [...(name === null ? [] : [{ $ref }]), ...membersOf(allOf)]
  // A `type` alone only repeats the type of a component, but it is the type of keywords alone.
  const hasComponent = listed.some((member) => member.$ref !== undefined)
  const [said, rest] = split(own)
  const isTyping = said.type === undefined && rest.type !== undefined && !hasComponent
  const keywords = isTyping ? { ...said, type: rest.type } : said
  const isOwn = isAsserting(keywords) || isTyping
  const read = (of: Schema, components = new Map(held)) =>
    flatten(of, schemas, { from: [], isNull: false }, components)
  const everything = [...listed, ...(isOwn ? [keywords] : [])]
  if (everything.length < 2) return undefined
  const written = everything.map((member): Member => {
    const components = new Map(held)
    const found = read(member, components)
    const either = (found?.parts ?? [])
      .flatMap(({ schema: part }) => [part.oneOf ?? [], part.anyOf ?? []].flat())
      .flatMap((branch) => read(branch)?.names ?? [])
    const parts = found?.parts
    // What is said of any other property holds for this one, but does not describe it.
    const isUnnamed = member === unnamed
    return {
      schema: isUnnamed ? withoutNotes(member) : member,
      parts: isUnnamed
        ? parts?.map((part) => ({ schema: withoutNotes(part.schema), from: part.from }))
        : parts,
      names: found?.names ?? [],
      either,
      components,
      isOverstating: isUnnamed && parts?.some((part) => hasEffect(part.schema)) === true,
    }
  })
  const asserting = written.filter(
    (member) => member.schema.$ref !== undefined || isAsserting(member.schema),
  )
  const members = written.filter(
    (member) =>
      asserting.includes(member) ||
      (member.schema.type !== undefined && !isRepeated(member.schema, asserting)),
  )
  const isSaid = members.some((member) => member.schema === keywords)
  const { type: _type, nullable: _nullable, ...others } = rest
  return {
    members,
    notes: written.filter((member) => member.schema !== keywords && !members.includes(member)),
    listed: written.filter((member) => member.schema !== keywords),
    keywords: isSaid ? keywords : undefined,
    beside: { ...others, ...(isNullable(own) ? NULLABLE : {}) },
  }
}

/**
 * `schema` with everything that holds for its value written where the generators read it; what is
 * nested in it already is.
 *
 * A component and more keywords can be written beside a `$ref`, beside an `allOf` or as members of
 * one, and an `allOf` lists the objects that another extends: all become one schema, a copy of the
 * components joined with the keywords. Objects would not do as an intersection. At the top of a
 * body or a response Elysia closes each `t.Object` in it, so that one refuses the properties of the
 * others, and it converts no property that two of them declare. Two declarations of one property
 * (`nested`) are joined too, all the way down. A union among them becomes a union of what each of
 * its branches is joined to. What cannot be joined is left as it was generated before, and the
 * keywords that nothing checks then are reported.
 */
function together(schema: Schema, context: Context, nested?: Nested): Schema {
  const isNested = nested !== undefined
  const group = gather(schema, context, nested?.unnamed)
  if (!group) return schema
  const { members, notes, listed, keywords, beside } = group
  const [first] = members
  const described = { ...noted(notes), ...beside }
  if (!first) return isNested ? described : schema
  // A verbatim transform stands for the whole schema, so there is nothing to join.
  const transform = described['x-transform']
  if (transform !== undefined) {
    // Beside it nothing is read, but another declaration of the property meant what it says.
    if (isNested) leaveOut(members, members.flatMap(saidBy), context.warnings)
    return { ...schema, 'x-transform': transform }
  }
  const alone = (member: Schema) => together({ ...member, ...described }, context)
  const isReference = first.schema.$ref !== undefined
  const isCarried = !isReference || !(first.isOverstating || hasEffect(described))
  // Beside a reference the notes are read where they are; anything else is joined with them.
  const isNoted = notes.length > 0 && !isReference
  if (members.length === 1 && isCarried && !isNoted) return alone(first.schema)
  const others = members.filter((member) => member.schema !== keywords)
  const reference = isNested ? others.find(({ schema: { $ref } }) => $ref !== undefined) : undefined
  if (reference) {
    // Of two declarations of a property, one may only repeat what the component of the other says.
    const more = others.filter((member) => member !== reference)
    const repeated = more.filter((member) => isImplied(member, reference))
    const added = more.filter((member) => !repeated.includes(member))
    const isWithin = context.within.has(refSchemaName(reference.schema) ?? '')
    if (isWithin) leaveOut(others, added.flatMap(saidBy), context.warnings)
    const isSaid =
      !reference.isOverstating &&
      !hasEffect(described) &&
      !repeated.some((member) => isSome(member, hasEffect))
    if (isSaid && (isWithin || added.length === 0)) {
      return together({ ...reference.schema, ...noted(repeated), ...described }, context)
    }
  }
  // At the top of a body or a response Elysia refuses an intersection with a union, as each object
  // in it is closed. A union of objects it reads as either of them.
  const union = branchesOf(group, context, isNested)
  if (union && union.branches.length > 0) {
    const { default: _default, ...said } = noted(union.notes.map((note) => ({ schema: note })))
    const fallback = fallbackOf(isNested ? partsOf(members) : union.notes, members)
    const own = {
      ...(fallback === undefined ? {} : { default: fallback }),
      ...said,
      ...described,
      ...(union.isNull ? NULLABLE : {}),
    }
    const [only, ...more] = union.branches
    if (only && more.length === 0) {
      // What a reference cannot carry has to be written with a copy of the component.
      const isCopied = only.$ref !== undefined && hasEffect(own)
      return isCopied ? together({ allOf: [only, {}], ...own }, context) : { ...only, ...own }
    }
    const isOne = members.some((member) => isSome(member, ({ oneOf }) => oneOf !== undefined))
    return { [isOne ? 'oneOf' : 'anyOf']: union.branches, ...own }
  }
  const listing = (kept: readonly Schema[]) =>
    kept.length === schema.allOf?.length && !keywords ? schema : { ...described, allOf: kept }
  // Beside a `$ref` the generators read no `allOf`, so its members were never intersected.
  const isBeside = schema.$ref !== undefined
  // An intersection holds a value to a union, so the rest is joined without it.
  const unions = others.filter((member) => isSome(member, isUnion))
  const single = others.filter((member) => !unions.includes(member))
  const joining = keywords && !isOpaque(keywords) ? keywords : undefined
  const isWhole = unions.length === 0
  const added = [joining, isCarried ? undefined : described, isNoted && isWhole ? notes : undefined]
  const isMore = single.length + filterDefined(added).length > 1
  const warnings = new Set<string>()
  const conflicts = new Set<string>()
  const beneath = new Set<string>()
  const copied = isMore
    ? copy(
        isWhole ? listed : single,
        { keywords: joining ?? {}, beside: isWhole ? beside : {} },
        { ...context, warnings, beneath },
        conflicts,
      )
    : undefined
  // Members that contradict each other stay an intersection, which holds a value to all of them.
  const isLosing =
    conflicts.size > 0 &&
    !isNested &&
    !isRefused(others) &&
    isContrary(isBeside ? [first] : single, context)
  // Beside a union, keywords that render nothing by themselves are checked by nothing.
  const isIdle = unions.length > 0 && copied !== undefined && isBare(copied)
  // A copy that cannot hold what a component says further inside is worse than a reference to the
  // component, where an intersection holds a value to all that is written here.
  const isLacking = beneath.size > 0 && !keywords && !isBeside && isIntersection(others)
  if (!copied || !isLacking) for (const component of beneath) context.beneath.add(component)
  const joined = isLosing || isIdle || isLacking ? undefined : copied
  if (joined) for (const text of [...warnings, ...conflicts]) context.warnings.add(text)
  // The members that render anything stay where TypeBox can intersect them; one of them otherwise.
  const shown = isBeside
    ? [first]
    : others.filter((member) => !isEvery(member, (part) => !isRendered(part)))
  const pieces = joined ? unions : shown
  const isOnly = joined
    ? isBeside || isTransform(joined) || unions.some((member) => isSome(member, isTransform))
    : pieces.length > 1 && isRefused(shown)
  const chosen = others.find((member) => member.schema.$ref !== undefined) ?? first
  const kept = isOnly || pieces.length === 0 ? (joined ? [] : [chosen]) : pieces
  const left = members.flatMap((member) => {
    if (joined && (member.schema === joining || single.includes(member))) return []
    if (!kept.includes(member)) return saidBy(member)
    // An object that only requires is kept as an object, and requires nothing.
    return isEvery(member, isBare) && isAsserting(member.schema)
      ? saidBy(member)
      : unchecked(member, kept)
  })
  leaveOut(members, left, context.warnings)
  if (joined && unions.length === 0) return joined
  if (joined && kept.length === 0) return alone(joined)
  const [only, ...more] = kept
  if (joined || !only || more.length > 0) {
    const both = listing([...(joined ? [joined] : []), ...kept.map((member) => member.schema)])
    // Elysia fills in no default from inside an intersection.
    const fallback = isNested ? fallbackOf(partsOf(members), members) : undefined
    return fallback === undefined ? both : { default: fallback, ...both }
  }
  // An intersection carries what a reference cannot.
  return isCarried || isRefused(others) ? alone(only.schema) : schema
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
  return named ? node : together(node, { ...context, foreign: new WeakSet() })
}

const SAME_KEYS = new Set(['allOf', 'oneOf', 'anyOf'])

/** `node` with everything nested in it visited; `node` itself when nothing changes. */
function visitNested<T extends object>(node: T, context: Context, named?: boolean): T
function visitNested(
  node: { readonly [key: string]: unknown },
  context: Context,
  named = false,
): object {
  const entries = Object.entries(node).map(([key, member]) => {
    const isData = !named && (DATA_KEYS.has(key) || DATA_MAPS.has(key) || key.startsWith('x-'))
    // The members of an `allOf` and the branches of a union describe the same value.
    const at = !named && SAME_KEYS.has(key) ? context : inside(context)
    return [key, isData ? member : visit(member, at, !named && NAMED_KEYS.has(key))] as const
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
    ways: 1,
    self: new Set<string>(),
    held: new Map<string, Component>(),
    warnings: new Set<string>(),
    beneath: new Set<string>(),
    foreign: new WeakSet<object>(),
  }
  // A component holds itself, so keywords beside a reference to it from inside are not joined.
  const joined = Object.entries(schemas ?? {}).map(([name, schema]) => {
    const self = new Set([name])
    return [name, visit(schema, { ...context, within: self, self })] as const
  })
  const { schemas: _schemas, ...sections } = components ?? {}
  const visited = visit(schemas ? { ...openAPI, components: sections } : openAPI, context)
  for (const warning of context.warnings) console.warn(warning)
  if (!schemas) return visited
  return {
    ...visited,
    components: { ...visited.components, schemas: Object.fromEntries(joined) },
  }
}
