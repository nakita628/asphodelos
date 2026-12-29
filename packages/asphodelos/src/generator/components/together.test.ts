import { describe, expect, it, spyOn } from 'bun:test'

import type { OpenAPI, Schema } from '../../openapi/index.js'
import { applyTogether } from './together.js'

const SCHEMAS: { readonly [name: string]: Schema } = {
  Count: { type: 'integer', minimum: 0, maximum: 10 },
  Name: { type: 'string', minLength: 1 },
  Color: { type: 'string', enum: ['red', 'green', 'blue'] },
  Tags: { type: 'array', items: { type: 'string', minLength: 1 } },
  Pet: {
    type: 'object',
    required: ['name'],
    properties: { name: { type: 'string' }, born: { type: 'string', format: 'date' } },
  },
  Owner: { type: 'object', properties: { pet: { $ref: '#/components/schemas/Pet' } } },
}

const to = (name: string) => ({ $ref: `#/components/schemas/${name}` as const })

/** What a schema of the document becomes, and what is reported on the way. */
function apply(schema: Schema, schemas: { readonly [name: string]: Schema } = {}) {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const joined = applyTogether({
      components: { schemas: { ...SCHEMAS, ...schemas, It: schema } },
    })
    return {
      schema: joined.components?.schemas?.It,
      warnings: warn.mock.calls.map(([message]: readonly unknown[]) => String(message)),
    }
  } finally {
    warn.mockRestore()
  }
}

describe('applyTogether', () => {
  it.each<[string, Schema]>([
    ['beside a $ref', { ...to('Count'), maximum: 5 }],
    ['beside an allOf', { allOf: [to('Count')], maximum: 5 }],
    ['in a member of an allOf', { allOf: [to('Count'), { maximum: 5 }] }],
    ['beside the $ref of a member', { allOf: [{ ...to('Count'), maximum: 5 }] }],
  ])('writes a component and the keywords %s as one schema', (_, schema) => {
    const applied = apply(schema)
    const [member = applied.schema] = applied.schema?.allOf ?? []
    expect(member).toStrictEqual({ type: 'integer', minimum: 0, maximum: 5 })
    expect(applied.warnings).toStrictEqual([])
  })

  it('keeps the stricter of two bounds, whichever is written last', () => {
    expect(apply({ ...to('Count'), maximum: 20 }).schema?.maximum).toBe(10)
    expect(
      apply({ allOf: [{ type: 'integer' }, { minimum: 5 }, { minimum: 3 }] }).schema,
    ).toStrictEqual({ type: 'integer', minimum: 5 })
  })

  it("reads OpenAPI 3.0's boolean exclusive bounds", () => {
    expect(
      apply(
        { ...to('Positive'), maximum: 5, exclusiveMaximum: true },
        { Positive: { type: 'number', minimum: 0, exclusiveMinimum: true } },
      ).schema,
    ).toStrictEqual({ type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 5 })
  })

  it('leaves the integers of an integer and a number', () => {
    expect(apply({ allOf: [to('Count'), { type: 'number', maximum: 5 }] }).schema?.type).toBe(
      'integer',
    )
  })

  // A literal is all the generators check where there is one, so the members the other keywords
  // refuse have to go.
  it.each<[string, Schema, readonly string[]]>([
    ['another enum', { enum: ['red', 'black'] }, ['red']],
    ['a const', { const: 'green' }, ['green']],
    ['a length', { maxLength: 4 }, ['red', 'blue']],
    ['a pattern', { pattern: 'e$' }, ['blue']],
  ])('keeps the members of an enum that %s allows', (_, keywords, members) => {
    expect(apply({ ...to('Color'), ...keywords }).schema?.enum).toStrictEqual(members)
  })

  it('matches two patterns at once', () => {
    const pattern =
      apply({ ...to('Slug'), pattern: 'b$' }, { Slug: { type: 'string', pattern: '^a' } }).schema
        ?.pattern ?? ''
    expect(['ab', 'a\nb', 'a', 'b', 'cab'].map((v) => new RegExp(pattern, 'u').test(v))).toEqual([
      true,
      true,
      false,
      false,
      false,
    ])
  })

  it('joins the items of an array with those beside it', () => {
    expect(apply({ ...to('Tags'), maxItems: 2, items: { maxLength: 3 } }).schema).toStrictEqual({
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 3 },
      maxItems: 2,
    })
  })

  it('requires and narrows the properties a component declares', () => {
    expect(
      apply({ ...to('Pet'), required: ['born'], properties: { name: { maxLength: 9 } } }).schema,
    ).toStrictEqual({
      type: 'object',
      required: ['name', 'born'],
      properties: {
        name: { type: 'string', maxLength: 9 },
        born: { type: 'string', format: 'date' },
      },
    })
  })

  it('intersects a component with the properties written beside it', () => {
    const tag = { properties: { tag: { type: 'string' } }, required: ['tag'] } satisfies Schema
    const allOf = [to('Pet'), { type: 'object' as const, ...tag }]
    expect(apply({ ...to('Pet'), ...tag }).schema).toStrictEqual({ allOf })
    expect(apply({ description: 'tagged', allOf: [to('Pet')], ...tag }).schema).toStrictEqual({
      description: 'tagged',
      allOf,
    })
  })

  it.each<[string, Schema]>([
    ['a reference with a description', { ...to('Pet'), description: 'a pet', nullable: true }],
    ['a reference that repeats its type', { ...to('Pet'), type: 'object' }],
    ['one reference in an allOf', { allOf: [to('Pet')], description: 'a pet' }],
    ['objects in an allOf', { allOf: [to('Pet'), { type: 'object', properties: { name: {} } }] }],
    ['a component in a property', { type: 'object', properties: { pet: to('Pet') } }],
  ])('returns %s as it is', (_, schema) => {
    expect(apply(schema).schema).toBe(schema)
  })

  it('drops a member with nothing to check', () => {
    expect(apply({ allOf: [to('Count'), { description: 'how many' }] }).schema).toStrictEqual(
      to('Count'),
    )
    expect(
      apply({ title: 'Pet', allOf: [{ description: 'a pet' }, to('Pet'), { type: 'object' }] })
        .schema,
    ).toStrictEqual({ ...to('Pet'), title: 'Pet' })
  })

  it.each<[string, Schema, boolean]>([
    ['the schema says so', { ...to('Count'), maximum: 5, nullable: true }, true],
    ['its types name null', { ...to('Count'), maximum: 5, type: ['integer', 'null'] }, true],
    ['the component is', { ...to('Maybe'), maximum: 5 }, true],
    ['the component is, but an enum is not', { ...to('Maybe'), enum: [1, 2] }, false],
    ['neither is', { ...to('Count'), maximum: 5 }, false],
  ])('is nullable where %s', (_, schema, isNullable) => {
    const { schema: joined } = apply(schema, { Maybe: { type: ['integer', 'null'] } })
    expect(joined?.type).toBe('integer')
    expect(joined?.nullable).toBe(isNullable ? true : undefined)
  })

  it('keeps a default and an example of the component only while they fit', () => {
    const Size: Schema = { type: 'integer', default: 8, example: 3 }
    expect(apply({ ...to('Size'), maximum: 5 }, { Size }).schema).toStrictEqual({
      type: 'integer',
      maximum: 5,
      example: 3,
    })
    expect(apply({ ...to('Size'), maximum: 9 }, { Size }).schema?.default).toBe(8)
  })

  it('leaves out a null default where null is refused', () => {
    const Maybe: Schema = { type: ['integer', 'null'], default: null }
    expect(apply({ ...to('Maybe'), maximum: 5 }, { Maybe }).schema).toHaveProperty('default', null)
    expect(
      apply({ ...to('Maybe'), type: 'integer', maximum: 5 }, { Maybe }).schema,
    ).not.toHaveProperty('default')
  })

  it('counts the steps of a fraction', () => {
    expect(
      apply(
        { ...to('Rate'), multipleOf: 0.1 },
        { Rate: { type: 'number', enum: [0.3, 0.7, 0.75] } },
      ).schema?.enum,
    ).toStrictEqual([0.3, 0.7])
  })

  // Read apart from the component, the keyword would refuse the component's own properties.
  it('closes a copy of the component with additionalProperties beside it', () => {
    expect(apply({ ...to('Pet'), additionalProperties: false }).schema).toStrictEqual({
      ...SCHEMAS.Pet,
      additionalProperties: false,
    })
  })

  it('tells a property named like what every object inherits from a declared one', () => {
    const Closed: Schema = { type: 'object', properties: { a: {} }, additionalProperties: false }
    const inherited: Schema = { type: 'string' }
    const keywords: Schema = { properties: { constructor: inherited } }
    expect(apply({ ...to('Closed'), ...keywords }, { Closed }).warnings).toHaveLength(1)
    expect(apply({ ...to('Pet'), ...keywords }).schema?.allOf).toHaveLength(2)
    expect(apply({ ...to('toString'), maxLength: 3 }).schema).toStrictEqual(to('toString'))
  })

  it('takes the message of a keyword from the side whose value is kept', () => {
    const Few: Schema = { ...SCHEMAS.Count, 'x-maximum-message': 'at most 10' }
    const message = (keywords: Schema) =>
      apply({ ...to('Few'), ...keywords }, { Few }).schema?.['x-maximum-message']
    expect(message({ maximum: 5 })).toBeUndefined()
    expect(message({ maximum: 5, 'x-maximum-message': 'at most 5' })).toBe('at most 5')
    expect(message({ maximum: 20, 'x-maximum-message': 'at most 20' })).toBe('at most 10')
  })

  // What has no one schema is left out, as it was before, and said so.
  it.each<[string, Schema, string]>([
    ['another format', { ...to('Email'), format: 'uuid' }, 'format written with Email'],
    ['a union', { ...to('Either'), maxLength: 3 }, 'maxLength written with Either'],
    [
      'a closed object',
      { ...to('Closed'), properties: { b: {} } },
      'properties written with Closed',
    ],
    ['no common member', { ...to('Color'), enum: ['black'] }, 'enum written with Color'],
    ['a not', { ...to('Name'), not: { const: 'x' } }, 'not written with Name'],
    ['a verbatim transform', { ...to('Custom'), maxLength: 3 }, 'maxLength written with Custom'],
    [
      'another type',
      { allOf: [to('Count'), { type: 'string', maxLength: 3 }] },
      'maxLength written with Count',
    ],
  ])('leaves out %s, with a warning', (_, schema, reported) => {
    const { schema: joined, warnings } = apply(schema, {
      Email: { type: 'string', format: 'email' },
      Either: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
      Closed: { type: 'object', properties: { a: {} }, additionalProperties: false },
      Custom: { type: 'string', 'x-transform': 't.String()' },
    })
    expect(Object.keys(joined ?? {})).toStrictEqual(['$ref'])
    expect(warnings).toStrictEqual([
      `[asphodelos] ${reported} is left out: they cannot be generated as one schema`,
    ])
  })

  it('does not copy a component into itself', () => {
    const Node: Schema = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        next: { $ref: '#/components/schemas/Node', required: ['id'] },
      },
    }
    const outside = apply({ $ref: '#/components/schemas/Node', required: ['id'] }, { Node })
    expect(outside.schema?.required).toStrictEqual(['id'])
    expect(outside.schema?.properties?.next).toStrictEqual({
      $ref: '#/components/schemas/Node',
    })
    expect(outside.warnings).toStrictEqual([
      '[asphodelos] required written with Node is left out: they cannot be generated as one schema',
    ])
  })

  it('reads the keywords of a component copied into another', () => {
    const { schema } = apply({ ...to('Owner'), properties: { pet: { required: ['born'] } } })
    expect(schema?.properties?.pet?.required).toStrictEqual(['name', 'born'])
  })

  it('leaves data and names that look like keywords alone', () => {
    const looksLike = { allOf: [to('Count'), { maximum: 5 }] }
    const schema = {
      type: 'object',
      example: looksLike,
      default: looksLike,
      'x-note': looksLike,
      properties: {
        allOf: { type: 'array' },
        $ref: { type: 'string' },
        maximum: { type: 'number' },
      },
    } as unknown as Schema
    expect(apply(schema).schema).toBe(schema)
  })

  it('reaches every schema of the document', () => {
    const schema = { ...to('Count'), maximum: 5 }
    const content = { 'application/json': { schema } }
    const joined = applyTogether({
      paths: {
        '/x': {
          post: {
            parameters: [{ name: 'q', in: 'query', schema }],
            requestBody: { content },
            responses: { '200': { description: 'OK', content, headers: { 'x-n': { schema } } } },
          },
        },
      },
      components: { schemas: SCHEMAS, parameters: { P: { name: 'p', in: 'query', schema } } },
    } as unknown as OpenAPI)
    expect(JSON.stringify(joined).match(/"minimum":0,"maximum":5/gu)).toHaveLength(5)
    expect(joined.components?.schemas?.Pet).toBe(SCHEMAS.Pet)
  })

  it('returns a document without components as it is', () => {
    const openAPI: OpenAPI = { openapi: '3.1.0', paths: {} }
    expect(applyTogether(openAPI)).toBe(openAPI)
  })
})
