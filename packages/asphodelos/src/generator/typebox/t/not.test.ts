import { describe, expect, it, spyOn } from 'bun:test'

import type { Schema } from '../../../openapi/index.js'
import { notType, withoutNot } from './not.js'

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
      't.Object({"a":t.Not(t.Undefined(),{someOf:[],elysiaMeta:"Not",default:undefined}),"b":t.String()})',
    ],
    ['bounds', { minimum: 5, maximum: 5 }, 't.Number({minimum:5,maximum:5})'],
    ['a pattern', { pattern: '^a' }, 't.String({pattern:"^a"})'],
    ['a length', { minItems: 2 }, 't.Array(t.Unknown(),{minItems:2})'],
    [
      'a bound with a format',
      { format: 'int32', minimum: 5 },
      't.Number({format:"int32",minimum:5})',
    ],
  ])('refuses the type that %s speak of', (_, not, code) => {
    expect(notType(not, { not })).toBe(`t.Not(${code},{someOf:[],elysiaMeta:"Not"})`)
  })

  it.each<[string, Schema, string]>([
    [
      'what it says of any other',
      { type: 'object', required: ['a'], additionalProperties: { type: 'string' } },
      't.Object({"a":t.String()},{additionalProperties:t.String()})',
    ],
    [
      'nothing where it allows no other',
      { type: 'object', required: ['a'], additionalProperties: false },
      't.Object({"a":t.Never({someOf:[],elysiaMeta:"Never"})},{additionalProperties:false})',
    ],
    [
      'each branch of a union for itself',
      { anyOf: [{ required: ['a'] }, { required: ['b'] }] },
      't.Union([t.Object({"a":t.Not(t.Undefined(),{someOf:[],elysiaMeta:"Not",default:undefined})}),t.Object({"b":t.Not(t.Undefined(),{someOf:[],elysiaMeta:"Not",default:undefined})})])',
    ],
  ])('requires a name that is not declared as %s', (_, not, code) => {
    expect(notType(not, { not })).toBe(`t.Not(${code},{someOf:[],elysiaMeta:"Not"})`)
  })

  it('reads no keyword that is not written as one', () => {
    const not = { type: 'object', required: null, properties: null } as unknown as Schema
    expect(notType(not, { not })).toBe(
      't.Not(t.Object({},{additionalProperties:t.Unknown()}),{someOf:[],elysiaMeta:"Not"})',
    )
    const old = { properties: { a: { required: true } } } as unknown as Schema
    expect(notType(old, { not: old })).toBe(
      't.Not(t.Object({"a":t.Optional(t.Unknown())}),{someOf:[],elysiaMeta:"Not"})',
    )
  })

  // `t.Integer` reads a text first, and fails where it is none, which the `not` accepts.
  it('refuses an integer as a number, further inside as well', () => {
    const integer = { type: 'integer', minimum: 1, maximum: 9 } as const
    const code = 't.Number({minimum:1,maximum:9,multipleOf:1})'
    expect(notType(integer, {})).toBe(`t.Not(${code},{someOf:[],elysiaMeta:"Not"})`)
    expect(notType({ type: 'object', properties: { a: integer } }, {})).toBe(
      `t.Not(t.Object({"a":t.Optional(${code})}),{someOf:[],elysiaMeta:"Not"})`,
    )
  })

  it('refuses the numbers of an int32, and no other', () => {
    expect(notType({ type: 'integer', format: 'int32' }, {})).toBe(
      't.Not(t.Number({minimum:-2147483648,maximum:2147483647,multipleOf:1}),{someOf:[],elysiaMeta:"Not"})',
    )
  })

  // `not: { required: [a], not: { required: [b] } }`: an `a` needs a `b`.
  it('refuses what is beside a not in it together with that', () => {
    const there = 't.Not(t.Undefined(),{someOf:[],elysiaMeta:"Not",default:undefined})'
    const inner = `t.Not(t.Object({"b":${there}}),{someOf:[],elysiaMeta:"Not"})`
    expect(notType({ required: ['a'], not: { required: ['b'] } }, {})).toBe(
      `t.Not(t.Intersect([t.Object({"a":${there}}),${inner}]),{someOf:[],elysiaMeta:"Not"})`,
    )
  })

  it.each<[string, Schema, string]>([
    [
      'the items',
      { items: { required: ['a'] } },
      't.Array(t.Object({"a":t.Not(t.Undefined(),{someOf:[],elysiaMeta:"Not",default:undefined})}))',
    ],
    [
      'each place',
      { prefixItems: [{ required: ['a'] }] },
      't.Tuple([t.Object({"a":t.Not(t.Undefined(),{someOf:[],elysiaMeta:"Not",default:undefined})})])',
    ],
  ])('gives %s of a list a type', (_, not, code) => {
    expect(notType(not, { not })).toBe(`t.Not(${code},{someOf:[],elysiaMeta:"Not"})`)
  })

  // A `not` runs no transform, so it would refuse each list that has such elements at any place.
  it('refuses a list by the places it has a schema for each of', () => {
    const not: Schema = {
      prefixItems: [{ type: 'number' }],
      items: { type: 'string' },
      minItems: 1,
    }
    expect(notType(not, { not })).toBe('t.Not(t.Tuple([t.Number()]),{someOf:[],elysiaMeta:"Not"})')
  })

  // Elysia makes a number in it one that is written as text, which it does not with a meta type.
  it('lets Elysia walk into the not of a parameter', () => {
    const context = { text: true, parameterLocation: 'query' } as const
    expect(notType({ type: 'number' }, {}, context)).toBe('t.Not(t.Number(),{someOf:[]})')
  })
})

describe('withoutNot', () => {
  const not: Schema = { const: 'x' }

  it.each<[string, Schema]>([
    ['a string', { allOf: [{ type: 'string' }, { not }] }],
    ['an enum of strings', { allOf: [{ enum: ['x', 'y'] }, { const: 'y' }, { not }] }],
    ['no not', { allOf: [{ type: 'number' }, { type: 'object' }] }],
    ['nothing else', { allOf: [{ not }, { not }] }],
  ])('leaves an allOf with %s as it is', (_, schema) => {
    expect(withoutNot(schema)).toBeUndefined()
  })

  it.each<[string, Schema, Schema]>([
    [
      'a number',
      { allOf: [{ type: 'number' }, { not }], default: 1 },
      { type: 'number', default: 1 },
    ],
    ['an enum of numbers', { allOf: [{ enum: [1, 2] }, { not }] }, { enum: [1, 2] }],
    [
      'two others',
      { allOf: [{ type: 'object' }, { not }, { type: 'string' }] },
      { allOf: [{ type: 'object' }, { type: 'string' }] },
    ],
  ])('leaves the not out beside %s, with a warning', (_, schema, left) => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(withoutNot(schema)).toStrictEqual(left)
      expect(warn.mock.calls).toStrictEqual([
        [
          '[asphodelos] not written with other keywords is left out: they cannot be generated as one schema',
        ],
      ])
    } finally {
      warn.mockRestore()
    }
  })
})
