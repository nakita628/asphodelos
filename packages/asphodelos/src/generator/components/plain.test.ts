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

  // The generators read `required` with the property it names.
  it.each<[string, Schema, Schema]>([
    ['anything', {}, { properties: { id: {} }, additionalProperties: true }],
    ['anything beside a property', { properties: { a: {} } }, { properties: { a: {}, id: {} } }],
    [
      'what any other property is',
      { additionalProperties: { type: 'integer' } },
      { properties: { id: { type: 'integer' } } },
    ],
    [
      'what a pattern says of its name',
      { patternProperties: { '^i': { type: 'string' } }, additionalProperties: false },
      { properties: { id: { type: 'string' } } },
    ],
    [
      'nothing where there may be no other',
      { additionalProperties: false },
      { properties: { id: NONE } },
    ],
  ])('declares a name that is only required as %s', (_, keywords, declared) => {
    const schema: Schema = { type: 'object', required: ['id'], ...keywords }
    expect(apply({ schema })).toStrictEqual({ schema: { ...schema, ...declared } })
  })

  it('declares it in a part of an allOf, which says nothing of the others', () => {
    const part: Schema = { type: 'object', required: ['id'] }
    expect(apply({ schema: { allOf: [part] } })).toStrictEqual({
      schema: { allOf: [{ ...part, properties: { id: {} } }] },
    })
  })

  it.each<[string, Schema]>([
    ['is a component with keywords', { $ref: '#/components/schemas/It', required: ['id'] }],
    ['has its properties in an allOf', { type: 'object', required: ['id'], allOf: [{}] }],
    ['is a union', { type: 'object', required: ['id'], oneOf: [{}] }],
    ['is no object', { required: ['id'] }],
    ['requires what it declares', { type: 'object', required: ['id'], properties: { id: {} } }],
    ['lists no name', { type: 'object', required: true } as unknown as Schema],
  ])('leaves a schema that %s', (_, schema) => {
    const document = { schema }
    expect(apply(document)).toBe(document)
  })
})
