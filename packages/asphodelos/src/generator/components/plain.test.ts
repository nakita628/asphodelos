import { describe, expect, it, spyOn } from 'bun:test'

import type { OpenAPI, Schema } from '../../openapi/index.js'
import { withPlainSchemas } from './plain.js'

const NONE = { enum: [] }
const SCHEMAS = '#/components/schemas/'

type Schemas = NonNullable<OpenAPI['components']>['schemas']

function apply(document: unknown): unknown {
  return withPlainSchemas(document as OpenAPI)
}

/** What the pass makes of a document, with its warnings. */
function heard(document: unknown) {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    return { document: apply(document), warnings: warn.mock.calls.flat() }
  } finally {
    warn.mockRestore()
  }
}

describe('withPlainSchemas', () => {
  it.each<[string, (schema: unknown) => unknown]>([
    ['a component', (schema) => ({ components: { schemas: { It: schema } } })],
    ['a parameter', (schema) => ({ paths: { '/': { get: { parameters: [{ schema }] } } } })],
    ['a media type', (schema) => ({ content: { 'application/json': { schema } } })],
    ['the items of a list', (schema) => ({ schema: { items: schema } })],
    ['a place of a tuple', (schema) => ({ schema: { prefixItems: [{}, schema] } })],
    ['a property', (schema) => ({ schema: { properties: { default: schema, schema } } })],
    ['a branch', (schema) => ({ schema: { oneOf: [schema], anyOf: [schema], allOf: [schema] } })],
    [
      'what is in any other property',
      (schema) => ({ schema: { additionalProperties: { items: schema } } }),
    ],
  ])('writes %s with keywords', (_, around) => {
    expect(apply(around(false))).toStrictEqual(around(NONE))
    expect(apply(around(true))).toStrictEqual(around({}))
  })

  // The generators read no other keyword beside a `not`.
  it('drops a not that refuses nothing, and keeps one that refuses anything', () => {
    const own = { type: 'string', maxLength: 5 }
    expect(apply({ schema: { ...own, not: false } })).toStrictEqual({ schema: own })
    expect(apply({ schema: { ...own, not: true } })).toStrictEqual({ schema: { ...own, not: {} } })
  })

  it('leaves what is no schema', () => {
    const document = {
      paths: { '/': { get: { parameters: [{ name: 'a', required: true, deprecated: false }] } } },
      components: {
        schemas: {
          It: {
            type: 'object',
            additionalProperties: false,
            unevaluatedProperties: false,
            nullable: true,
            properties: { a: { const: false }, b: { enum: [true, false] }, c: { default: false } },
            example: { items: false },
            'x-own': { not: true },
          },
        },
      },
    }
    expect(apply(document)).toBe(document)
  })

  // The generators read a literal alone.
  it.each<[string, Schema, Schema, string]>([
    ['a step', { type: 'integer', enum: [1, 2, 3], multipleOf: 2 }, { enum: [2] }, '1, 3'],
    ['a bound', { enum: [1, 2, 'a'], exclusiveMinimum: 1 }, { enum: [2, 'a'] }, '1'],
    ['a length', { type: 'string', enum: ['a', 'bc'], minLength: 2 }, { enum: ['bc'] }, '"a"'],
    ['a pattern', { enum: ['a', 'bc', 1], pattern: '^b' }, { enum: ['bc', 1] }, '"a"'],
    ['the items', { enum: [[1], [2]], items: { minimum: 2 } }, { enum: [[2]] }, '[1]'],
    ['a constant', { type: 'string', enum: ['a', 'b'], const: 'a' }, { enum: ['a'] }, '"b"'],
    [
      'the properties',
      { enum: [{ id: 1 }, { id: 2 }] as never, properties: { id: { $ref: `${SCHEMAS}Big` } } },
      { enum: [{ id: 2 }] as never },
      '{"id":1}',
    ],
  ])('leaves out the members of an enum that %s refuses', (_, schema, kept, left) => {
    const schemas: Schemas = { Big: { type: 'integer', minimum: 2 }, It: schema }
    const { const: _const, enum: _enum, ...others } = schema
    expect(heard({ components: { schemas } })).toStrictEqual({
      document: { components: { schemas: { ...schemas, It: { ...others, ...kept } } } },
      warnings: [`[asphodelos] ${left} of an enum is refused by a keyword beside it`],
    })
  })

  // Nothing that is written beside a `not` is read, and Elysia fills in a default.
  it('writes no not and no refused default beside a literal', () => {
    const schema = { enum: ['a', 'b'], not: { const: 'a' }, default: 'a', description: 'one' }
    expect(heard({ schema }).document).toStrictEqual({
      schema: { enum: ['b'], description: 'one' },
    })
    expect(heard({ schema: { const: 'b', not: { const: 'a' }, default: 'b' } })).toStrictEqual({
      document: { schema: { const: 'b', default: 'b' } },
      warnings: [],
    })
  })

  it('keeps a default that is left, null of a nullable schema too', () => {
    const schema: Schema = { type: 'string', nullable: true, minLength: 2, default: null }
    expect(heard({ schema: { ...schema, enum: ['a', 'bc'] } })).toStrictEqual({
      document: { schema: { ...schema, enum: ['bc'] } },
      warnings: ['[asphodelos] "a" of an enum is refused by a keyword beside it'],
    })
  })

  it('says of a not that it is left out where it cannot be told what it refuses', () => {
    const not: Schema = { type: 'array', contains: { const: 'x' } }
    expect(heard({ schema: { enum: [['x'], 'y'], not } })).toStrictEqual({
      document: { schema: { enum: [['x'], 'y'] } },
      warnings: [
        `[asphodelos] a 'not' beside ["x"] is left out: it cannot be told what it refuses`,
      ],
    })
  })

  it.each<[Schema, string, readonly null[]]>([
    [{ type: 'string', const: 'x', minLength: 2 }, 'no value fits "x"', []],
    [{ enum: ['a', 'b'], const: 'c' }, 'no value fits ["a","b"]', []],
    [
      { type: 'string', nullable: true, enum: ['ab'], maxLength: 1 },
      'no value but null fits ["ab"]',
      [null],
    ],
  ])('leaves no literal of %j, and says so', (schema, text, left) => {
    const { const: _const, ...others } = schema
    expect(heard({ schema })).toStrictEqual({
      document: { schema: { ...others, enum: left } },
      warnings: [`[asphodelos] ${text} and the keywords beside it`],
    })
  })

  // Documents that have these mean what they list, and `null` too.
  it.each<Schema>([
    { type: 'string', enum: [1, 2] },
    { type: 'array', enum: ['a', 'b'] },
    { type: ['string', 'null'], enum: ['a', 'b'], maxLength: 1 },
    { type: 'string', nullable: true, enum: ['a', 'b'] },
    { type: 'string', enum: ['a', null], maxLength: 1 },
    { type: 'string', format: 'date', enum: ['today'], minLength: 1 },
    { $ref: `${SCHEMAS}It`, enum: ['ab'], maxLength: 1 },
    { enum: [], maxLength: 1 },
  ])('keeps the literals of %j', (schema) => {
    const document = { schema }
    expect(apply(document)).toBe(document)
  })

  // Without its step a number takes any, and what counts or refuses it would refuse more.
  it.each<[string, Schema, Schema, string]>([
    [
      'a not',
      { type: 'number', not: { type: 'number', multipleOf: 0.1 } },
      { type: 'number' },
      "a multipleOf in 'not' is one that TypeBox cannot check; the 'not' is left out",
    ],
    [
      'a not in a not',
      { type: 'number', not: { not: { type: 'number', multipleOf: 0.1 } } },
      { type: 'number' },
      "a multipleOf in 'not' is one that TypeBox cannot check; the 'not' is left out",
    ],
    [
      'a not of a component',
      { type: 'object', not: { $ref: `${SCHEMAS}Price` } },
      { type: 'object' },
      "a multipleOf in 'not' is one that TypeBox cannot check; the 'not' is left out",
    ],
    [
      'a maxContains',
      { type: 'array', contains: { type: 'number', multipleOf: 0.1 }, maxContains: 1 },
      { type: 'array', contains: { type: 'number', multipleOf: 0.1 } },
      "a multipleOf in 'contains' is one that TypeBox cannot check; the 'maxContains' is left out",
    ],
  ])('leaves out %s for a step that is not checked', (_, schema, left, warning) => {
    const schemas = {
      Price: { type: 'object', properties: { amount: { $ref: `${SCHEMAS}Cents` } } },
      Cents: { anyOf: [{ $ref: `${SCHEMAS}Price` }, { type: 'number', multipleOf: 0.01 }] },
    }
    expect(heard({ schema, components: { schemas } })).toStrictEqual({
      document: { schema: left, components: { schemas } },
      warnings: [`[asphodelos] ${warning}`],
    })
  })

  it.each<Schema>([
    { not: { type: 'number', multipleOf: 0.5 } },
    { type: 'object', not: { const: { multipleOf: 0.1 } } },
    { not: { type: 'number', minimum: 5, example: { multipleOf: 0.1 } } },
    { not: { properties: { multipleOf: { type: 'integer' } } } },
    { type: 'array', contains: { type: 'number', multipleOf: 2 }, maxContains: 1 },
  ])('keeps what is checked: %j', (schema) => {
    expect(heard({ schema })).toStrictEqual({ document: { schema }, warnings: [] })
  })

  it('keeps a not of literals beside a step', () => {
    const schema: Schema = { type: 'number', not: { enum: [0.1, 0.25], multipleOf: 0.1 } }
    expect(apply({ schema })).toStrictEqual({
      schema: { type: 'number', not: { enum: [0.1], multipleOf: 0.1 } },
    })
  })
})
