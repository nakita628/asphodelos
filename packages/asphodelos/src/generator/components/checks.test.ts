import { describe, expect, it, spyOn } from 'bun:test'

import type { OpenAPI, Schema } from '../../openapi/index.js'
import { withChecks, withReadProperties } from './checks.js'

const to = (name: string) => ({ $ref: `#/components/schemas/${name}` as const })

const text: Schema = { type: 'string' }
const Named: Schema = {
  type: 'object',
  properties: { a: text, b: text },
  propertyNames: { pattern: '^[a-z]', type: 'string' },
}
const { propertyNames: _names, ...Plain } = Named
const Dependent: Schema = { ...Plain, dependentRequired: { a: ['b'] } }

/** What a schema of the document becomes, and what is reported on the way. */
function apply(schema: unknown, schemas: { readonly [name: string]: unknown } = {}) {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const found = withChecks({ components: { schemas: { ...schemas, It: schema } } } as OpenAPI)
    const warnings = warn.mock.calls.map(([message]: readonly unknown[]) => String(message))
    return { schema: found.components?.schemas?.It, warnings }
  } finally {
    warn.mockRestore()
  }
}

describe('withChecks', () => {
  const names = (propertyNames: unknown, schemas = {}) =>
    apply({ type: 'object', propertyNames }, schemas).schema?.propertyNames

  it('reads what is said of a name as said of a text', () => {
    const schemas = {
      Color: { type: 'string', enum: ['red'] },
      Level: { type: 'integer', enum: [1, 2] },
      Lower: { pattern: '^[a-z]+$' },
    }
    expect(names({ anyOf: [{ pattern: '^a' }, { minLength: 3 }] })).toStrictEqual({
      type: 'string',
      anyOf: [
        { pattern: '^a', type: 'string' },
        { minLength: 3, type: 'string' },
      ],
    })
    expect(names(to('Color'), schemas)).toStrictEqual(to('Color'))
    // Python tools write a map by an enum of numbers like this.
    expect(names(to('Level'), schemas)).toStrictEqual({ type: 'string', enum: ['1', '2'] })
    expect(names(to('Lower'), schemas)).toStrictEqual({ pattern: '^[a-z]+$', type: 'string' })
    expect(names({ type: 'integer', minimum: 0, const: 1 })).toStrictEqual({
      type: 'string',
      const: '1',
    })
  })

  // A name is never a number, so a `not` of one refuses none.
  it('has a not of names refuse none for what is said of another type', () => {
    const number: Schema = { type: 'integer' }
    const refused: Schema = { anyOf: [number, { pattern: '^x-' }, { enum: [1, 2] }] }
    expect(names({ not: refused })).toStrictEqual({
      type: 'string',
      not: {
        type: 'string',
        anyOf: [{ enum: [] }, { pattern: '^x-', type: 'string' }, { enum: [] }],
      },
    })
    expect(names({ not: { not: { minLength: 2 } } })).toStrictEqual({
      type: 'string',
      not: { type: 'string', not: { minLength: 2, type: 'string' } },
    })
  })

  // An object with a check is generated in another way, and one in YAML may be left empty.
  it.each<unknown>([
    { propertyNames: { type: 'string' } },
    { propertyNames: to('Text') },
    { propertyNames: { type: 'integer', format: 'int32', minimum: 0 } },
    { propertyNames: { anyOf: [{ type: 'string' }, { type: 'integer' }] } },
    { propertyNames: { format: 'binary' } },
    { propertyNames: true },
    { propertyNames: null, dependentRequired: null, dependentSchemas: null },
    { dependentRequired: { a: null, b: 'c' }, dependentSchemas: { a: null } },
  ])('drops what says nothing of the names in an object: %j', (said) => {
    const found = apply({ ...Plain, ...(said as object) }, { Text: text })
    expect(found).toStrictEqual({ schema: Plain, warnings: [] })
  })

  // The generators read no keyword without a type, and a check runs no other one.
  it('writes what others depend on in place, as an object without a check of its own', () => {
    const schemas = {
      Needs: { required: ['b'], dependentRequired: null, anyOf: undefined },
      Loop: { anyOf: [to('Loop'), { required: ['c'] }] },
      Dependent,
    }
    const dependentSchemas = {
      needs: to('Needs'),
      loop: to('Loop'),
      own: to('Dependent'),
      slip: { required: true },
      not: { not: { required: ['a'] } },
    }
    const { schema, warnings } = apply({ ...Plain, dependentSchemas }, schemas)
    expect(schema?.dependentSchemas).toStrictEqual({
      needs: { type: 'object', required: ['b'] },
      loop: { anyOf: [to('Loop'), { type: 'object', required: ['c'] }] },
      own: Plain,
      slip: { type: 'object' },
      not: { not: { required: ['a'] } },
    })
    expect(warnings).toStrictEqual([
      '[asphodelos] dependentRequired of Dependent is left out: none is made in another check',
    ])
  })

  // Elysia fills it in before the check.
  it('leaves out what depends on a property whose default is not known there', () => {
    const properties: { readonly [name: string]: Schema } = {
      own: { ...text, default: 'x' },
      component: to('Filled'),
      branch: { anyOf: [{ type: 'null' }, to('Filled')] },
      day: { ...text, format: 'date', default: '2020-01-01' },
      list: { type: 'array', items: text, default: [] },
      b: text,
    }
    const every = Object.fromEntries(Object.keys(properties).map((name) => [name, ['b']]))
    const object: Schema = { type: 'object', properties, dependentRequired: every }
    const { schema, warnings } = apply(object, { Filled: { ...text, default: 'x' } })
    expect(schema?.dependentRequired).toStrictEqual({ own: ['b'], b: ['b'] })
    expect(warnings).toStrictEqual(
      ['component', 'branch', 'day', 'list'].map(
        (name) =>
          `[asphodelos] what depends on '${name}' is not checked, as Elysia fills in its default before`,
      ),
    )
  })

  const left = (keyword: string, name: string, why: string) =>
    `[asphodelos] ${keyword} of ${name} is left out: ${why}`

  it('leaves out the check of an object in an intersection, and nothing else', () => {
    const union: Schema = { oneOf: [Plain, { type: 'object', properties: { c: text } }] }
    const why = 'none is made in an intersection'
    const message = { 'x-propertyNames-message': 'low' }
    expect(apply({ allOf: [union, { ...Named, ...message }] })).toStrictEqual({
      schema: { allOf: [union, Plain] },
      warnings: [left('propertyNames', 'an object', why)],
    })
    expect(apply({ allOf: [to('Dependent'), union] }, { Dependent })).toStrictEqual({
      schema: { allOf: [Plain, union] },
      warnings: [left('dependentRequired', 'Dependent', why)],
    })
    const alone: Schema = { allOf: [to('Dependent')], description: 'x' }
    expect(apply(alone, { Dependent })).toStrictEqual({ schema: alone, warnings: [] })
  })

  // TypeBox takes the first branch that a value fits, and tries no other once its check fails.
  it('leaves out the checks of a union where another branch may fit', () => {
    const why = 'another branch of the union may fit'
    expect(apply({ anyOf: [to('Named'), Plain] }, { Named })).toStrictEqual({
      schema: { anyOf: [Plain, Plain] },
      warnings: [left('propertyNames', 'Named', why)],
    })
    expect(apply({ oneOf: [Dependent, { type: 'null' }, Named] }).warnings).toStrictEqual([
      left('dependentRequired', 'an object', why),
      left('propertyNames', 'an object', why),
    ])
    const same: readonly Schema[] = [
      { oneOf: [to('Named'), { type: 'null' }, text] },
      { anyOf: [Dependent, { ...Dependent, required: ['a'] }] },
    ]
    for (const union of same) {
      expect(apply(union, { Named })).toStrictEqual({ schema: union, warnings: [] })
    }
  })

  // Without the check it would refuse every object.
  it('leaves out a not with a check in it', () => {
    const inner: Schema = { type: 'object', properties: { m: to('Named') } }
    expect(apply({ ...Plain, not: inner }, { Named })).toStrictEqual({
      schema: Plain,
      warnings: [
        '[asphodelos] a not is left out with the checks in it, as it would refuse more without them',
      ],
    })
    const other: Schema = { ...Plain, not: { required: ['a'] } }
    expect(apply(other).schema).toBe(other)
  })

  it('leaves out the checks in the copy of a component too', () => {
    const Pair: Schema = { allOf: [Dependent, { type: 'object', properties: { c: text } }] }
    const Outer: Schema = { ...Named, properties: { pair: Pair } }
    const { schema } = apply({ allOf: [to('Outer'), Plain] }, { Outer })
    expect(JSON.stringify(schema)).not.toContain('dependentRequired')
  })
})

describe('withReadProperties', () => {
  const schemas: { readonly [name: string]: Schema } = { Day: { type: 'string', format: 'date' } }
  const read = (object: Schema) => {
    const warnings = new Set<string>()
    const found = withReadProperties(object, { schemas, warnings })
    return { dependent: found.dependentSchemas?.a, warnings: [...warnings] }
  }
  const left = (what: string) =>
    `[asphodelos] what a dependentSchemas says of ${what} is left out, as Elysia has changed it by then`

  const object = (a: Schema): Schema => ({
    type: 'object',
    properties: {
      day: to('Day'),
      place: { type: 'object', properties: { at: text } },
      days: { type: 'array', items: to('Day') },
      trimmed: { ...text, 'x-trim': true },
      size: { type: 'integer', default: 1 },
      a: text,
    },
    dependentSchemas: { a },
  })

  // A `Date` is no text, and an object is without the keys that it does not declare.
  it('leaves out what is said of a property that is another value by then', () => {
    const properties = {
      day: text,
      place: { type: 'object', properties: { more: text }, required: ['more'] },
      days: { type: 'array', minItems: 1 },
      trimmed: { ...text, minLength: 3 },
      size: { type: 'integer', minimum: 2 },
      a: { ...text, minLength: 2 },
      undeclared: { type: 'object', properties: { more: text } },
    } as const
    const { dependent, warnings } = read(object({ type: 'object', properties }))
    const { a, undeclared } = properties
    expect(dependent?.properties).toStrictEqual({
      day: {},
      place: {},
      days: {},
      trimmed: {},
      size: {},
      a,
      undeclared,
    })
    expect(warnings).toStrictEqual(
      ['day', 'place', 'days', 'trimmed', 'size'].map((name) => left(`'${name}'`)),
    )
  })

  it('leaves out what any other property and the number of them is said to be', () => {
    const rest = object({ type: 'object', additionalProperties: text, maxProperties: 3 })
    const { dependent, warnings } = read(rest)
    expect(dependent).toStrictEqual({
      type: 'object',
      additionalProperties: text,
      properties: { day: {}, place: {}, days: {}, trimmed: {}, size: {} },
    })
    expect(warnings).toStrictEqual([left('the number of properties')])
    // Elysia fills in the one with a default.
    const closed = object({ type: 'object', properties: { a: text }, additionalProperties: false })
    expect(read(closed).dependent?.properties).toStrictEqual({ a: text, size: {} })
  })

  it('leaves out a not that speaks of such a property', () => {
    const not: Schema = { required: ['size'] }
    expect(read(object({ anyOf: [{ type: 'object', not }] }))).toStrictEqual({
      dependent: { anyOf: [{ type: 'object' }] },
      warnings: [left("'size'")],
    })
    const other = object({ not: { required: ['a'] } })
    expect(withReadProperties(other, { schemas, warnings: new Set() })).toBe(other)
  })
})
