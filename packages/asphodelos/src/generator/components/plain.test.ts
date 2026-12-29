import { describe, expect, it } from 'bun:test'

import type { OpenAPI, Schema } from '../../openapi/index.js'
import { withPlainSchemas } from './plain.js'

const NONE = { enum: [] }

function apply(document: unknown): unknown {
  return withPlainSchemas(document as OpenAPI)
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

  it('holds a declared property to each pattern that matches it', () => {
    const properties: Schema['properties'] = { ab: { type: 'integer' }, c: { type: 'string' } }
    const patternProperties: Schema['patternProperties'] = {
      '^a': { minimum: 5, description: 'any of them', default: 5 },
      b$: { maximum: 7 },
      '^c': { title: 'Any' },
    }
    const schema: Schema = { type: 'object', properties, patternProperties }
    const ab: Schema = { allOf: [{ type: 'integer' }, { minimum: 5 }, { maximum: 7 }] }
    expect(apply({ schema })).toStrictEqual({
      schema: { ...schema, properties: { ...properties, ab } },
    })
  })

  it.each<[string, Schema]>([
    ['no property matches', { properties: { a: {} }, patternProperties: { '^b': { minimum: 5 } } }],
    ['no pattern can be read', { properties: { a: {} }, patternProperties: { '(?i)a': NONE } }],
    ['no property is declared', { patternProperties: { '^a': { minimum: 5 } } }],
  ])('leaves an object where %s', (_, schema) => {
    const document = { schema }
    expect(apply(document)).toBe(document)
  })
})
