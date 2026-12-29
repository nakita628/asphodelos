import { describe, expect, it } from 'bun:test'

import type { Schema } from '../../../openapi/index.js'
import { intersect } from './intersect.js'

describe('intersect', () => {
  it('emits t.Intersect for two schemas', () => {
    expect(
      intersect([{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }]),
    ).toBe('t.Intersect([ASchema,BSchema])')
  })

  it('says that Elysia must not close the objects where the document pass found so', () => {
    const allOf: readonly Schema[] = [{ $ref: '#/components/schemas/A' }, { oneOf: [] }]
    expect(intersect(allOf, { allOf, elysiaMeta: 'Intersect' })).toBe(
      't.Intersect([ASchema,t.Never()],{elysiaMeta:"Intersect"})',
    )
  })

  it('keeps t.Intersect for members that are objects or references', () => {
    expect(
      intersect([
        { type: 'object', properties: { a: { type: 'string' } } },
        { $ref: '#/components/schemas/B' },
      ]),
    ).toContain('t.Intersect([')
  })

  it('flattens single-element allOf', () => {
    expect(intersect([{ type: 'string' }])).toBe('t.String()')
  })

  it('emits t.Unknown for empty allOf', () => {
    expect(intersect([])).toBe('t.Unknown()')
  })

  it('emits Intersect error callback for x-allOf-message on parent', () => {
    expect(
      intersect([{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }], {
        allOf: [{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }],
        'x-allOf-message': 'must satisfy all',
      }),
    ).toBe(
      't.Intersect([ASchema,BSchema],{error:(error)=>{const type=error?.errors?.[0]?.type;if(type===29)return "must satisfy all";return undefined},"x-allOf-message":"must satisfy all"})',
    )
  })
})
