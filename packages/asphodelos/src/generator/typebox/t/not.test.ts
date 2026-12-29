import { describe, expect, it } from 'bun:test'

import type { Schema } from '../../../openapi/index.js'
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

  it.each<[string, Schema, string]>([
    [
      'the names an object requires',
      { required: ['a', 'b'], properties: { b: { type: 'string' } } },
      't.Object({"a":t.Unknown(),"b":t.String()})',
    ],
    ['bounds', { minimum: 5, maximum: 5 }, 't.Number({minimum:5,maximum:5})'],
    ['a pattern', { pattern: '^a' }, 't.String({pattern:"^a"})'],
    ['a length', { minItems: 2 }, 't.Array(t.Unknown(),{minItems:2})'],
  ])('refuses the type that %s speak of', (_, not, code) => {
    expect(notType(not, { not })).toBe(`t.Not(${code},{someOf:[],elysiaMeta:"Not"})`)
  })

  // Elysia would convert the value for the `not`, and fail where it does not fit.
  it.each<[string, Schema, string]>([
    ['an integer', { type: 'integer' }, 't.Number({multipleOf:1})'],
    ['a date', { type: 'string', format: 'date' }, 't.String({format:"date"})'],
    [
      'one of several types',
      { type: ['integer', 'string', 'null'], minimum: 1 },
      't.Union([t.Number({minimum:1,multipleOf:1}),t.String(),t.Null()])',
    ],
    [
      'the items of a list',
      { type: 'array', items: { oneOf: [{ type: 'integer', multipleOf: 3 }, { const: 'x' }] } },
      't.Array(t.Union([t.Number({multipleOf:3}),t.Literal("x")]))',
    ],
    [
      'the values of a map',
      { type: 'object', additionalProperties: { type: 'integer' } },
      't.Record(t.String(),t.Number({multipleOf:1}))',
    ],
  ])('converts nothing in %s', (_, not, code) => {
    expect(notType(not, { not })).toBe(`t.Not(${code},{someOf:[],elysiaMeta:"Not"})`)
  })
})
