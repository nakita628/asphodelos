import { describe, expect, it } from 'bun:test'

import type { OpenAPI } from '../../openapi/index.js'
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
})
