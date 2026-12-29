import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'

import type { Schema } from '../../../openapi/index.js'
import { typebox } from '../index.js'
import { notType } from './not.js'

describe('notType', () => {
  // Without a `someOf` before it, Elysia reads the `not` as a list, and throws. With a meta type it
  // closes no object in it.
  it('emits t.Not(inner) in a form that Elysia can walk', () => {
    expect(notType({ type: 'string' }, {})).toBe('t.Not(t.String(),{someOf:[],elysiaMeta:"Not"})')
  })

  it('preserves description from parent via commonOpts', () => {
    expect(notType({ type: 'string' }, { description: 'must not be string' })).toBe(
      't.Not(t.String(),{someOf:[],elysiaMeta:"Not",description:"must not be string"})',
    )
  })

  it('emits Not error callback for x-not-message on parent', () => {
    expect(
      notType({ type: 'string' }, { not: { type: 'string' }, 'x-not-message': 'no strings' }),
    ).toBe(
      't.Not(t.String(),{someOf:[],elysiaMeta:"Not",error:(error)=>{const type=error?.errors?.[0]?.type;if(type===34)return "no strings";return undefined},"x-not-message":"no strings"})',
    )
  })

  describe('what it refuses', () => {
    it.each<[string, Schema, string]>([
      [
        'names that an object requires',
        { required: ['a', 'b'], properties: { b: { type: 'string' } } },
        't.Object({"a":t.Unknown(),"b":t.String()})',
      ],
      ['bounds', { minimum: 5, maximum: 5 }, 't.Number({minimum:5,maximum:5})'],
      ['a pattern', { pattern: '^a' }, 't.String({pattern:"^a"})'],
      ['a length', { minItems: 2 }, 't.Array(t.Unknown(),{minItems:2})'],
    ])('has the type that %s speak of', (_, not, code) => {
      expect(notType(not, { not })).toBe(`t.Not(${code},{someOf:[],elysiaMeta:"Not"})`)
    })

    // Elysia would convert the value for the `not` as well, and fail where it does not fit.
    it.each<[string, Schema, string]>([
      ['an integer', { type: 'integer', maximum: 9 }, 't.Number({maximum:9,multipleOf:1})'],
      ['a date', { type: 'string', format: 'date' }, 't.String({format:"date"})'],
      [
        'what is inside',
        {
          type: 'array',
          items: { oneOf: [{ type: 'integer', maximum: 9, multipleOf: 3 }, { const: 'x' }] },
        },
        't.Array(t.Union([t.Number({maximum:9,multipleOf:3}),t.Literal("x")]))',
      ],
      [
        'the values of a map',
        { type: 'object', additionalProperties: { type: 'integer', maximum: 9 } },
        't.Record(t.String(),t.Number({maximum:9,multipleOf:1}))',
      ],
    ])('converts nothing: %s', (_, not, code) => {
      expect(notType(not, { not })).toBe(`t.Not(${code},{someOf:[],elysiaMeta:"Not"})`)
    })
  })

  describe('beside other keywords', () => {
    const literal = (value: string) => `t.Not(t.Literal(${value}),{someOf:[],elysiaMeta:"Not"})`

    it('is intersected with them', () => {
      expect(typebox({ type: 'string', minLength: 1, not: { const: 'x' } })).toBe(
        `t.Intersect([t.String({minLength:1}),${literal('"x"')}])`,
      )
      expect(typebox({ type: 'integer', format: 'int32', not: { const: 5 } })).toBe(
        `t.Intersect([t.Number({minimum:-2147483648,maximum:2147483647,multipleOf:1}),${literal('5')}])`,
      )
      expect(typebox({ type: ['integer', 'string'], maximum: 9, not: { const: 5 } })).toBe(
        `t.Intersect([t.Union([t.Integer({maximum:9}),t.String()]),${literal('5')}])`,
      )
    })

    // By its type Elysia takes the intersection for an object, and drops undeclared keys.
    it('says that an object is one', () => {
      const properties: Schema['properties'] = { a: { type: 'string' }, b: { type: 'string' } }
      expect(typebox({ properties, not: { required: ['a', 'b'] } })).toBe(
        't.Intersect([t.Object({"a":t.Optional(t.String()),"b":t.Optional(t.String())}),t.Not(t.Object({"a":t.Unknown(),"b":t.Unknown()}),{someOf:[],elysiaMeta:"Not"})],{type:"object"})',
      )
    })

    it('has the default and the description around both, and takes null beside them', () => {
      expect(
        typebox({
          type: ['string', 'null'],
          default: 'y',
          description: 'any',
          not: { const: 'x' },
        }),
      ).toBe(
        `t.Union([t.Intersect([t.String(),${literal('"x"')}],{description:"any",default:"y"}),t.Null()])`,
      )
    })

    describe('that Elysia converts', () => {
      let warn: ReturnType<typeof spyOn>
      beforeEach(() => {
        warn = spyOn(console, 'warn').mockImplementation(() => {})
      })
      afterEach(() => {
        warn.mockRestore()
      })

      const query = { text: true, parameterLocation: 'query' } as const
      it.each<[string, Schema, Parameters<typeof typebox>[1], string]>([
        ['a date', { type: 'string', format: 'date' }, {}, 't.Date()'],
        ['a trimmed string', { type: 'string', 'x-trim': true }, {}, 't.Transform(t.String())'],
        ['a list', { type: 'array', items: { type: 'string' } }, {}, 't.Array(t.String())'],
        ['a number in a parameter', { type: 'number' }, query, 't.Number()'],
        [
          'a multipart form',
          { type: 'object', properties: {} },
          { mediaType: 'multipart/form-data' },
          't.Form({})',
        ],
      ])('is left out with a warning: %s', (_, schema, context, code) => {
        expect(typebox({ ...schema, not: { const: 'x' } }, context)).toStartWith(code)
        expect(warn.mock.calls).toStrictEqual([
          [
            "[asphodelos] a 'not' is left out beside a value that Elysia converts: a date, a list, a multipart form, or anything but a string in a parameter or a form field",
          ],
        ])
      })

      it('is kept beside a string in a parameter', () => {
        expect(typebox({ type: 'string', not: { const: 'x' } }, query)).toBe(
          `t.Intersect([t.String(),${literal('"x"')}])`,
        )
        expect(warn).not.toHaveBeenCalled()
      })
    })
  })
})
