import { describe, expect, it, spyOn } from 'bun:test'

import type { OpenAPI, Schema } from '../../openapi/index.js'
import { withRequiredNames } from './declared.js'
import { withPlainSchemas } from './plain.js'
import { applyTogether } from './together.js'

const NONE: Schema = { enum: [] }

function refTo(name: string): Schema {
  return { $ref: `#/components/schemas/${name}` }
}

/** What the pass makes of a document, without its warnings. */
function apply(document: unknown): unknown {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    return withRequiredNames(document as OpenAPI)
  } finally {
    warn.mockRestore()
  }
}

describe('withRequiredNames', () => {
  it.each<[string, Schema, Schema]>([
    ['anything', {}, { properties: { id: {} }, additionalProperties: true }],
    ['anything beside a property', { properties: { a: {} } }, { properties: { a: {}, id: {} } }],
    [
      'what any other property is',
      { additionalProperties: { type: 'integer' } },
      { properties: { id: { type: 'integer' } } },
    ],
    [
      'what no other keyword says',
      { unevaluatedProperties: { type: 'integer' } },
      { properties: { id: { type: 'integer' } } },
    ],
    [
      'what a pattern says of its name',
      { patternProperties: { '^i': { type: 'string' } }, additionalProperties: false },
      { properties: { id: { type: 'string' } } },
    ],
    [
      'what each pattern says of its name',
      {
        patternProperties: {
          '^i': { type: 'integer', minimum: 5 },
          d$: { type: 'integer', maximum: 7 },
          id: {},
        },
        additionalProperties: false,
      },
      { properties: { id: { type: 'integer', minimum: 5, maximum: 7 } } },
    ],
    [
      'what a pattern without a type says beside one that has it',
      { patternProperties: { '^i': { minimum: 5 }, d$: { type: 'integer' } } },
      { properties: { id: { type: 'integer', minimum: 5 } }, additionalProperties: true },
    ],
    [
      'anything where the patterns that match say nothing',
      { patternProperties: { '^i': {}, d$: {} }, additionalProperties: false },
      { properties: { id: {} } },
    ],
    [
      'anything where a pattern cannot be read',
      { patternProperties: { '(?i)^x-': { type: 'integer' } }, additionalProperties: false },
      { properties: { id: {} } },
    ],
    [
      'nothing where there may be no other',
      { additionalProperties: false },
      { properties: { id: NONE } },
    ],
    [
      'nothing where no keyword allows another',
      { unevaluatedProperties: false },
      { properties: { id: NONE } },
    ],
    [
      'anything where the properties are left empty',
      { properties: null } as unknown as Schema,
      { properties: { id: {} }, additionalProperties: true },
    ],
  ])('declares a name that is only required as %s', (_, keywords, declared) => {
    const schema: Schema = { type: 'object', required: ['id'], ...keywords }
    expect(apply({ schema })).toStrictEqual({ schema: { ...schema, ...declared } })
  })

  it.each<[string, Schema]>([
    ['is a component with keywords', { $ref: '#/components/schemas/It', required: ['id'] }],
    ['is a union', { type: 'object', required: ['id'], oneOf: [{}] }],
    ['is no object', { required: ['id'] }],
    ['requires what it declares', { type: 'object', required: ['id'], properties: { id: {} } }],
    ['lists no name', { type: 'object', required: true } as unknown as Schema],
  ])('leaves a schema that %s', (_, schema) => {
    const document = { schema }
    expect(apply(document)).toBe(document)
  })

  it('names a pattern that is left out once, with all the names', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const patternProperties = { '^x': { type: 'array' }, '-id$': { type: 'string' } } as const
      const One: Schema = { properties: { 'x-a': { type: 'string' } }, patternProperties }
      const Two: Schema = { type: 'object', required: ['x-id'], patternProperties }
      withRequiredNames({ components: { schemas: { One, Two, Three: One } } })
      expect(warn.mock.calls).toStrictEqual([
        [
          "[asphodelos] '^x' of a patternProperties is left out for 'x-a': they cannot be generated as one schema",
        ],
        [
          "[asphodelos] '-id$' of a patternProperties is left out for 'x-id': they cannot be generated as one schema",
        ],
      ])
    } finally {
      warn.mockRestore()
    }
  })

  // Elysia removes a key that an object says nothing of before the check of the others.
  it('declares the names that others depend on where they would be removed', () => {
    const dependent: Schema = {
      type: 'object',
      dependentRequired: { a: ['b'] },
      dependentSchemas: { c: { required: ['d'], properties: { d: {} } }, f: refTo('More') },
    }
    const components = { schemas: { More: { allOf: [{ properties: { e: {} } }] } } }
    const names = { a: {}, b: {}, c: {}, d: {}, e: {}, f: {} }
    const some: Schema = { ...dependent, properties: { b: { type: 'string' } } }
    expect(apply({ schema: some, components })).toStrictEqual({
      schema: { ...some, properties: { ...names, b: { type: 'string' } } },
      components,
    })
    // The default of a component is one that the check has to know.
    const Text: Schema = { type: 'string', default: 'a' }
    const filled: Schema = { ...dependent, properties: { a: refTo('Text'), b: Text } }
    expect(
      apply({ components: { schemas: { Text, It: { ...filled, additionalProperties: true } } } }),
    ).toMatchObject({
      components: {
        schemas: { It: { properties: { a: { ...refTo('Text'), default: 'a' }, b: Text } } },
      },
    })
    for (const schema of [
      dependent,
      { ...some, additionalProperties: true },
      { ...some, additionalProperties: { type: 'integer' } },
      { ...some, additionalProperties: false },
    ]) {
      const document = { schema }
      expect(apply(document)).toBe(document)
    }
  })

  it('declares what a dependent schema evaluates beside unevaluatedProperties', () => {
    const b: Schema = { type: 'string' }
    const one: Schema = { type: 'object', properties: { b }, required: ['b'] }
    for (const unevaluatedProperties of [false, { type: 'integer' }] as const) {
      const object: Schema = {
        type: 'object',
        properties: { a: b },
        dependentRequired: { a: ['c'] },
        dependentSchemas: { a: one },
        unevaluatedProperties,
      }
      expect(apply({ schema: object })).toStrictEqual({
        schema: {
          ...object,
          properties: {
            a: b,
            b: {},
            // Nothing evaluates this one.
            ...(unevaluatedProperties === false ? {} : { c: unevaluatedProperties }),
          },
        },
      })
    }
  })

  // The check gets a `Date`, which fits no text.
  it('leaves out what a dependent schema says of a date of the object', () => {
    const schemas: { readonly [name: string]: Schema } = {
      Day: { type: 'string', format: 'date' },
      Text: { type: 'object', properties: { day: { type: 'string', minLength: 3 }, a: {} } },
    }
    const object: Schema = {
      type: 'object',
      properties: { day: refTo('Day'), a: {} },
      dependentSchemas: {
        a: { allOf: [refTo('Text'), { type: 'object', additionalProperties: { type: 'string' } }] },
        day: { type: 'object', properties: { a: { type: 'string' } } },
      },
    }
    expect(apply({ schema: object, components: { schemas } })).toStrictEqual({
      schema: {
        ...object,
        dependentSchemas: {
          ...object.dependentSchemas,
          a: {
            allOf: [
              { type: 'object', properties: { day: {}, a: {} } },
              {
                type: 'object',
                additionalProperties: { type: 'string' },
                properties: { day: {} },
              },
            ],
          },
        },
      },
      components: { schemas },
    })
  })

  // An object without a property keeps any key, one with a property only those that it declares.
  it('declares the names of an allOf once it is one object', () => {
    const Base: Schema = { type: 'object', required: ['id'] }
    const Item: Schema = { type: 'object', properties: { a: {} } }
    const id: Schema = { type: 'string' }
    const joined = (schema: Schema) => {
      const document = { components: { schemas: { Base, Item, It: schema } } }
      return withRequiredNames(applyTogether(withPlainSchemas(document))).components?.schemas?.It
    }
    expect(
      joined({ allOf: [refTo('Base'), { type: 'object', properties: { id } }] }),
    ).toStrictEqual({
      type: 'object',
      required: ['id'],
      properties: { id },
    })
    expect(joined({ allOf: [Base, { type: 'object', required: ['b'] }] })).toStrictEqual({
      type: 'object',
      required: ['id', 'b'],
      properties: { id: {}, b: {} },
      additionalProperties: true,
    })
    const required = ['id']
    const schema: Schema = { type: 'object', required, properties: { a: {}, id: {} } }
    expect(joined({ required, allOf: [refTo('Item')] })).toStrictEqual(schema)
    expect(joined({ allOf: [refTo('Item'), { required }] })).toStrictEqual(schema)
    expect(joined({ ...refTo('Item'), required })).toStrictEqual(schema)
  })

  // Elysia makes no date of a property that two members of an intersection declare.
  it('leaves the names that another part of an allOf declares', () => {
    const at: Schema = { type: 'string', format: 'date-time' }
    const Event: Schema = { type: 'object', properties: { at } }
    const Base: Schema = { type: 'object', required: ['at', 'id'] }
    const both = { properties: { id: {} }, additionalProperties: true }
    const [event, base] = [refTo('Event'), refTo('Base')]
    const schemas = {
      Event,
      Base,
      ByName: { allOf: [base, { oneOf: [Event, event] }] },
      InPlace: { allOf: [{ oneOf: [Event, event] }, { ...Base }] },
      InBranch: { allOf: [event, { anyOf: [{ ...Base }, base] }] },
    }
    expect(apply({ components: { schemas } })).toStrictEqual({
      components: {
        schemas: {
          Event,
          Base: { ...Base, ...both },
          ByName: schemas.ByName,
          InPlace: { allOf: [{ oneOf: [Event, event] }, { ...Base, ...both }] },
          InBranch: { allOf: [event, { anyOf: [{ ...Base, ...both }, base] }] },
        },
      },
    })
  })

  // A `t.Unknown()` passes without a value, so a required property says so itself.
  it('writes in place what refers to a component that takes any value', () => {
    const schemas = { Any: { description: 'any' }, Other: refTo('Any') }
    const other = refTo('Other')
    const text: Schema = { type: 'string' }
    const properties: Schema['properties'] = {
      a: { ...other, description: 'a' },
      b: { anyOf: [text, other] },
      c: { oneOf: [text] },
      d: other,
    }
    const schema: Schema = { type: 'object', required: ['a', 'b', 'c'], properties }
    expect(apply({ components: { schemas }, schema })).toStrictEqual({
      components: { schemas },
      schema: { ...schema, properties: { ...properties, a: { description: 'a' }, b: {} } },
    })
  })

  it('names what an object requires and refuses', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const schema = { type: 'object', required: ['defaultScreen'], additionalProperties: false }
      withRequiredNames({ schema, items: { ...schema } } as unknown as OpenAPI)
      expect(warn.mock.calls).toStrictEqual([
        [
          "[asphodelos] no value fits an object that requires 'defaultScreen', as it neither declares it nor allows another property",
        ],
      ])
    } finally {
      warn.mockRestore()
    }
  })
})
