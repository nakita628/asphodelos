import { describe, expect, it } from 'bun:test'

import type { Schema } from '../../../openapi/index.js'
import { typebox } from '../index.js'
import { union } from './union.js'

describe('union', () => {
  it('emits t.Union of primitives', () => {
    expect(union([{ type: 'string' }, { type: 'integer' }])).toBe(
      't.Union([t.String(),t.Integer({maximum:9007199254740991})])',
    )
  })

  it('emits t.Union of refs', () => {
    expect(union([{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }])).toBe(
      't.Union([ASchema,BSchema])',
    )
  })

  // The check that TypeBox chooses a branch by takes any list for one that is read by its places.
  it('puts a list that is read by the places of its elements behind the others', () => {
    const some: Schema = { type: 'array', prefixItems: [{ type: 'number' }], items: {} }
    const texts: Schema = { type: 'array', items: { type: 'string' } }
    expect(union([some, texts, { type: 'null' }])).toBe(
      `t.Union([t.Array(t.String()),t.Null(),${typebox(some)}])`,
    )
  })

  it('flattens single-element union', () => {
    expect(union([{ type: 'string' }])).toBe('t.String()')
  })

  it('emits t.Never for empty union', () => {
    expect(union([])).toBe('t.Never()')
  })

  it('emits Union error callback for x-oneOf-message on parent', () => {
    expect(
      union([{ type: 'string' }, { type: 'integer' }], {
        oneOf: [{ type: 'string' }, { type: 'integer' }],
        'x-oneOf-message': 'pick exactly one',
      }),
    ).toBe(
      't.Union([t.String(),t.Integer({maximum:9007199254740991})],{error:(error)=>{const type=error?.errors?.[0]?.type;if(type===62)return "pick exactly one";return undefined},"x-oneOf-message":"pick exactly one"})',
    )
  })

  it('emits Union error callback for x-anyOf-message on parent', () => {
    expect(
      union([{ type: 'string' }, { type: 'integer' }], {
        anyOf: [{ type: 'string' }, { type: 'integer' }],
        'x-anyOf-message': 'no variant matched',
      }),
    ).toBe(
      't.Union([t.String(),t.Integer({maximum:9007199254740991})],{error:(error)=>{const type=error?.errors?.[0]?.type;if(type===62)return "no variant matched";return undefined},"x-anyOf-message":"no variant matched"})',
    )
  })

  // Elysia reads a number from any text spelled like one and checks its bounds only then, when
  // TypeBox has already chosen the branch by the spelling.
  describe('read from text', () => {
    const query = { text: true, parameterLocation: 'query' } as const
    const form = { text: true, mediaType: 'multipart/form-data' } as const
    const low: Schema = { type: 'number', maximum: 1 }
    const high: Schema = { type: 'number', minimum: 10 }
    const orLater = (own: string, later: string, [type, format] = ['number', 'numeric']) =>
      `((own,later)=>t.Transform(t.Union([t.String({format:"${format}",default:0}),own],{type:"${type}"})).Decode((v)=>{try{return Value.Decode(own,v)}catch(error){for(const branch of later){try{return Value.Decode(branch,v)}catch{}}throw (error as{error?:unknown}).error??error}}).Encode((v)=>v as never))(${own},[${later}])`

    it('leaves a number that the bounds of a branch refuse to the ones after it', () => {
      const read = orLater('t.Numeric({maximum:1})', 't.Numeric({minimum:10})')
      expect(union([low, high], { default: 0 }, query)).toBe(
        `t.Union([${read},t.Number({minimum:10})],{default:0})`,
      )
      expect(union([{ type: 'integer', maximum: 9 }, { type: 'string' }], undefined, query)).toBe(
        `t.Union([${orLater('t.Integer({maximum:9})', 't.String()', ['integer', 'integer'])},t.String()])`,
      )
    })

    it('finds those in the unions and the lists of types around and inside', () => {
      const nested: Schema = { anyOf: [low, { type: 'boolean' }] }
      const read = orLater('t.Numeric({maximum:1})', 't.Numeric({minimum:10}),t.String()')
      expect(
        union([nested, { type: ['number', 'string'], minimum: 10 }], undefined, query),
      ).toStartWith(`t.Union([t.Union([${read},t.Boolean()]),t.Union([`)
      expect(typebox({ type: ['number', 'string'], maximum: 1 }, query)).toBe(
        `t.Union([${orLater('t.Numeric({maximum:1})', 't.String()')},t.String()])`,
      )
    })

    it.each<[string, readonly Schema[]]>([
      ['the number comes last', [{ type: 'string', enum: ['now'] }, low]],
      [
        'no other branch is a number',
        [low, { type: 'boolean' }, { type: 'string', enum: ['now'] }],
      ],
      ['the string has a format', [low, { type: 'string', format: 'uuid' }]],
      ['the integer has no bounds', [{ type: 'integer' }, { type: 'string' }]],
    ])('leaves it to Elysia where %s', (_, schemas) => {
      expect(union(schemas, undefined, query)).not.toContain('Value')
    })

    it('leaves a number that is not finite, as `5e97891` spells one, to a later string', () => {
      expect(union([{ type: 'number' }, { type: 'string' }], undefined, form)).toBe(
        `t.Union([${orLater('t.Numeric({})', 't.String()')},t.String()])`,
      )
    })

    it('reads a nullable number, which lists `null` among its types, in the same way', () => {
      const orNull = (code: string) => `t.Union([${code},`
      expect(
        union([{ type: ['integer', 'null'], maximum: 9 }, { type: 'string' }], undefined, query),
      ).toContain(orNull(orLater('t.Integer({maximum:9})', 't.String()', ['integer', 'integer'])))
      expect(union([{ type: ['number', 'null'] }, { type: 'string' }], undefined, form)).toContain(
        orNull(orLater('t.Numeric({})', 't.String()')),
      )
    })

    it('reads each branch as a field of a form is read', () => {
      const literals: Schema = { enum: [1, 2] }
      expect(union([{ type: 'number' }, { type: 'boolean' }], undefined, form)).toBe(
        't.Union([t.Numeric(),t.BooleanString()])',
      )
      expect(union([literals, { type: 'boolean' }], undefined, form)).toContain('t.Literal("1")')
    })

    // Elysia reads a list, an object and a component from text by itself, and `t.ArrayQuery`, which
    // stands for a list in a form, takes any text before another branch sees it.
    it.each<[string, Schema]>([
      ['a list', { type: 'array', items: { type: 'string' } }],
      ['an object', { type: 'object' }],
      ['a component', { $ref: '#/components/schemas/Filter' }],
      ['a list of types with one', { type: ['array', 'string'] }],
      // Elysia decodes a query twice, and takes the number that the first pass gives for a date.
      ['a date', { type: 'string', format: 'date-time' }],
      ['a transform', { oneOf: [{ type: 'string' }], 'x-transform': 't.String()' }],
    ])('is as in a JSON body beside %s', (_, schema) => {
      const schemas = [low, schema, high, { type: 'string' } as const]
      expect(union(schemas, undefined, query)).toBe(union(schemas))
      expect(union(schemas, undefined, form)).toBe(union(schemas))
    })

    it('is as in a JSON body where the value carries its type', () => {
      const plain = 't.Union([t.Number({maximum:1}),t.Number({minimum:10})])'
      expect(union([low, high])).toBe(plain)
      const json = { ...query, elysiaKind: 'json-string' } as const
      expect(union([low, high], undefined, json)).toBe(plain)
      expect(typebox({ type: ['number', 'string'], maximum: 1 }, json)).not.toContain('Value')
      const code: Schema = { anyOf: [low, { type: 'string' }] }
      // TypeBox decodes no branch of an additional property.
      expect(
        typebox({ type: 'object', additionalProperties: code }, { mediaType: form.mediaType }),
      ).toContain('t.Union([t.Number({maximum:1}),t.String()])')
      const part: Schema = { type: 'object', properties: { code } }
      for (const field of [part, { type: 'object', properties: { part } } as const]) {
        expect(typebox(field, form)).toContain('t.Union([t.Number({maximum:1}),t.String()])')
      }
      expect(typebox({ type: 'array', items: part }, form)).toContain(
        't.Union([t.Number({maximum:1}),t.String()])',
      )
    })
  })
})
