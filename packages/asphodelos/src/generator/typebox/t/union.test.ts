import { describe, expect, it } from 'bun:test'

import type { Schema } from '../../../openapi/index.js'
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

  // Elysia reads a text with the first branch that takes its spelling, a number that is out of its
  // bounds as well.
  describe('read from text', () => {
    const query = { text: true, parameterLocation: 'query' } as const
    const form = { text: true, mediaType: 'multipart/form-data' } as const
    const low: Schema = { type: 'number', maximum: 1 }
    const high: Schema = { type: 'number', minimum: 10 }
    const inTurn = (code: string) =>
      `((union)=>t.Transform(t.Any({...union})).Decode((v)=>{for(const branch of union.anyOf){try{return Value.Decode(branch,v)}catch{}}throw new ValidationError('property',{...union,anyOf:[]},v)}).Encode((v)=>v))(${code})`

    it('tries the branches in turn where a later one may accept the number', () => {
      expect(union([low, high], { default: 0 }, query)).toBe(
        inTurn('t.Union([t.Numeric({maximum:1}),t.Numeric({minimum:10})],{default:0})'),
      )
      // Hexadecimal digits may be a number as well.
      expect(union([low, { type: 'string', format: 'hex' }], undefined, query)).toBe(
        inTurn('t.Union([t.Numeric({maximum:1}),t.String({pattern:"^[0-9a-fA-F]*$"})])'),
      )
      expect(union([low, { type: 'object' }, { type: 'string' }], undefined, query)).toBe(
        inTurn('t.Union([t.Numeric({maximum:1}),t.ObjectString({}),t.String()])'),
      )
    })

    it('looks for such a branch in the unions and the lists of types inside', () => {
      const nested = [{ anyOf: [low, { type: 'boolean' } as const] }, high]
      expect(union(nested, undefined, query)).toBe(
        inTurn(
          't.Union([t.Union([t.Numeric({maximum:1}),t.BooleanString()]),t.Numeric({minimum:10})])',
        ),
      )
      expect(union([{ ...low, type: ['number', 'string'] }], undefined, query)).toBe(
        inTurn('t.Union([t.Numeric({maximum:1}),t.String()])'),
      )
    })

    it.each<[string, readonly Schema[]]>([
      ['the number comes last', [{ type: 'string', enum: ['now'] }, low]],
      [
        'no other branch is a number',
        [low, { type: 'boolean' }, { type: 'string', enum: ['now'] }],
      ],
      ['the string has a format', [low, { type: 'string', format: 'uuid' }]],
      ['the number has no bounds', [{ type: 'number' }, { type: 'string' }]],
    ])('leaves it to Elysia where %s', (_, schemas) => {
      expect(union(schemas, undefined, query)).toStartWith('t.Union([')
      expect(union(schemas)).toStartWith('t.Union([')
    })

    it('reads each branch as a field of a form is read', () => {
      const literals: Schema = { enum: [1, 2] }
      expect(union([{ type: 'number' }, { type: 'boolean' }], undefined, form)).toBe(
        't.Union([t.Numeric(),t.BooleanString()])',
      )
      expect(union([literals, { type: 'boolean' }], undefined, form)).toContain('t.Literal("1")')
    })

    it('leaves a JSON body alone', () => {
      expect(union([low, high])).toBe('t.Union([t.Number({maximum:1}),t.Number({minimum:10})])')
    })
  })
})
