import { isRecord, isSchemaArray } from '../../guard/index.js'
import { flagsOf } from '../../helper/pattern.js'
import { refSchemaName, schemaType } from '../../helper/schema.js'
import type { OpenAPI, Schema } from '../../openapi/index.js'
import { isDate, requiredOf } from './join.js'
import { saidByPatterns, withPatterns } from './patterns.js'
import { withReadDates } from './said.js'
import { eachSchema } from './walk.js'

type Schemas = { readonly [name: string]: Schema }

// Keywords beside which the generators read no property and no type.
const BESIDE = ['$ref', 'allOf', 'oneOf', 'anyOf', 'not', 'enum', 'const', 'x-transform'] as const

function isPlain(schema: Schema) {
  return BESIDE.every((key) => !(key in schema))
}

/** A schema with all that it is made of: the component it refers to, its members, its branches. */
function partsOf(schema: Schema, schemas: Schemas, seen = new Set<Schema>()): ReadonlySet<Schema> {
  if (seen.has(schema)) return seen
  seen.add(schema)
  const { allOf = [], oneOf = [], anyOf = [] } = schema
  const target = schemas[refSchemaName(schema) ?? '']
  for (const part of [target ? [target] : [], allOf, oneOf, anyOf].flat()) {
    partsOf(part, schemas, seen)
  }
  return seen
}

function namesIn(parts: ReadonlySet<Schema>) {
  return [...parts].flatMap(({ properties }) => Object.keys(properties ?? {}))
}

/**
 * The names that each part of an `allOf` leaves to the others, as they declare them: Elysia makes no
 * date of a property that two members of an intersection do.
 */
function namesBeside(openAPI: OpenAPI, schemas: Schemas): ReadonlyMap<unknown, Set<string>> {
  const beside = new Map<unknown, Set<string>>()
  eachSchema(openAPI, (schema) => {
    const { allOf }: Schema = isRecord(schema) ? schema : {}
    const members = isSchemaArray(allOf) ? allOf.map((one) => partsOf(one, schemas)) : []
    const names = members.map(namesIn)
    for (const [index, parts] of members.entries()) {
      const others = names.filter((_, at) => at !== index).flat()
      for (const part of parts) {
        const known = beside.get(part) ?? new Set()
        for (const name of others) known.add(name)
        beside.set(part, known)
      }
    }
    return schema
  })
  return beside
}

/** Whether a schema takes any value, also none, by a component or a branch without a type. */
function isAny(schema: Schema, schemas: Schemas, seen: readonly Schema[] = []): boolean {
  if (seen.includes(schema)) return false
  const target = schemas[refSchemaName(schema) ?? '']
  const branches = target ? [target] : (schema.oneOf ?? schema.anyOf)
  if (branches) return branches.some((one) => isAny(one, schemas, [...seen, schema]))
  return schemaType(schema) === undefined && isPlain(schema)
}

/** `schema` without what it is made of, where that says nothing of the value. */
function withoutAny(schema: Schema, schemas: Schemas): Schema {
  const { $ref: _ref, oneOf: _oneOf, anyOf: _anyOf, ...others } = schema
  return !isPlain(schema) && isAny(schema, schemas) ? others : schema
}

type Context = {
  readonly schemas: Schemas
  /** The names that are declared beside a schema. */
  readonly beside: ReadonlyMap<unknown, ReadonlySet<string>>
  /** The names that an object requires and refuses. */
  readonly refused: Set<string>
  /** The names that a pattern is left out for, by the pattern. */
  readonly left: Map<string, Set<string>>
}

/** What an object says of a name that it does not declare: the patterns, or any other property. */
function saidOf(name: string, schema: Schema, context: Context): Schema | false {
  const said = saidByPatterns(name, schema, context)
  if (said) return withoutAny(said, context.schemas)
  // One that JavaScript cannot read may match.
  const patterns = Object.keys(schema.patternProperties ?? {})
  if (patterns.some((pattern) => flagsOf(pattern) === undefined)) return {}
  const other = schema.additionalProperties ?? schema.unevaluatedProperties ?? true
  return other === true ? {} : other
}

/**
 * A property with its default written beside it where its component or a branch gives one. Elysia
 * fills that in too, and what depends on the property has to tell it from what was sent.
 */
function withDefault(property: Schema, schemas: Schemas): Schema {
  const found = [...partsOf(property, schemas)].find((part) => part.default !== undefined)
  return found && found !== property ? { ...property, default: found.default } : property
}

/** The names in an object that others depend on, and those others. */
function dependentsIn({ dependentRequired = {}, dependentSchemas = {} }: Schema, schemas: Schemas) {
  const required = Object.entries(dependentRequired).flatMap(([name, names]) =>
    [[name], names].flat(),
  )
  const others = Object.entries(dependentSchemas).flatMap(([name, one]) =>
    [[name], [...partsOf(one, schemas)].flatMap(requiredOf)].flat(),
  )
  return [required, others].flat()
}

/** The names that the schemas in an object that others depend on declare. */
function dependentNames({ dependentSchemas = {} }: Schema, schemas: Schemas) {
  return Object.values(dependentSchemas).flatMap((one) => namesIn(partsOf(one, schemas)))
}

/** The properties of an object that are read as a date. */
function datesIn({ properties = {} }: Schema, schemas: Schemas) {
  return Object.entries(properties)
    .filter(([, one]) => [...partsOf(one, schemas)].some(({ format }) => isDate(format)))
    .map(([name]) => name)
}

/**
 * An object with a declaration of every name it requires, but for those that are declared beside it,
 * as the generators read a `required` with the property it names. One that declared none allows any
 * other still, which it says as it declares some now. What its patterns say of a property is part of
 * the declaration too, as they read no `patternProperties`. Elysia removes a key that an object says
 * nothing of, so a name that others depend on is declared for the check of that.
 */
function declared(schema: Schema, written: unknown, context: Context) {
  const { schemas, beside, refused } = context
  if (schemaType(schema) !== 'object' || !isPlain(schema)) return schema
  const object = withPatterns(schema, context)
  const { additionalProperties: said, unevaluatedProperties: unsaid } = object
  const properties = object.properties ?? {}
  const isOpen = (said ?? unsaid ?? true) === true && Object.keys(properties).length === 0
  const isKept = isOpen || (said !== undefined && said !== false)
  const required = new Set(requiredOf(object))
  // What a dependent schema declares is no property that nothing evaluates.
  const evaluated = new Set(dependentNames(object, schemas))
  const { unevaluatedProperties: _unsaid, ...evaluating } = object
  const dependent = new Set([...dependentsIn(object, schemas), ...evaluated])
  const entries = [...required, ...dependent].flatMap(
    (name): readonly (readonly [string, Schema])[] => {
      const own = Object.hasOwn(properties, name) ? properties[name] : undefined
      if (own) {
        const read = required.has(name) ? withoutAny(own, schemas) : own
        const found = dependent.has(name) ? withDefault(read, schemas) : read
        return found === own ? [] : [[name, found]]
      }
      const isBeside = beside.get(written)?.has(name) === true
      if (isBeside || (isKept && !required.has(name))) return []
      const isEvaluated = evaluated.has(name) && !required.has(name)
      const declaration = saidOf(name, isEvaluated ? evaluating : object, context)
      if (declaration !== false) return [[name, declaration]]
      if (!required.has(name)) return []
      refused.add(name)
      return [[name, { enum: [] }]]
    },
  )
  const isDependent = object.dependentSchemas !== undefined
  const read = (one: Schema) =>
    isDependent ? withReadDates(one, datesIn(one, schemas), schemas) : one
  if (entries.length === 0) return read(object)
  return read({
    ...object,
    properties: { ...properties, ...Object.fromEntries(entries) },
    ...(isOpen ? { additionalProperties: true } : {}),
  })
}

/**
 * `openAPI` with every name declared that an object requires, or that others in it depend on, and
 * each held to the patterns that match it. It comes last: an `allOf` that is one object by then is
 * read as such, with the names and the patterns of all its members.
 */
export function withRequiredNames(openAPI: OpenAPI): OpenAPI {
  const schemas = openAPI.components?.schemas ?? {}
  const refused = new Set<string>()
  const left = new Map<string, Set<string>>()
  const context = { schemas, beside: namesBeside(openAPI, schemas), refused, left }
  const document = eachSchema(openAPI, (schema, written) =>
    isRecord(schema) ? declared(schema, written, context) : schema,
  )
  for (const name of refused) {
    console.warn(
      `[asphodelos] no value fits an object that requires '${name}', as it neither declares it nor allows another property`,
    )
  }
  for (const [pattern, names] of left) {
    const list = [...names].map((name) => `'${name}'`).join(', ')
    console.warn(
      `[asphodelos] '${pattern}' of a patternProperties is left out for ${list}: they cannot be generated as one schema`,
    )
  }
  return document
}
