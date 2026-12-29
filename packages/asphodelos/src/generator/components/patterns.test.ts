import { describe, expect, it } from 'bun:test'

import type { Schema } from '../../openapi/index.js'
import { withPatterns } from './patterns.js'

function refTo(name: string): Schema {
  return { $ref: `#/components/schemas/${name}` }
}

const SCHEMAS: { readonly [name: string]: Schema } = {
  Count: { type: 'integer', maximum: 9, description: 'a count', default: 7 },
  Value: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
  Tree: { type: 'object', properties: { child: refTo('Tree') } },
}

/** What becomes of properties beside patterns, and the names that these are left out for. */
function apply(properties: Schema['properties'], patternProperties: Schema['patternProperties']) {
  const left = new Map<string, Set<string>>()
  const object: Schema = { type: 'object', properties, patternProperties }
  const held = withPatterns(object, { schemas: SCHEMAS, left })
  return {
    isSame: held === object,
    properties: held.properties,
    left: Object.fromEntries([...left].map(([pattern, names]) => [pattern, [...names]])),
  }
}

describe('withPatterns', () => {
  it.each<[string, Schema, Schema]>([
    ['a bound', { type: 'integer', minimum: 5 }, { type: 'integer', minimum: 5, maximum: 7 }],
    ['a type', {}, { type: 'integer', maximum: 7 }],
    ['a component', refTo('Count'), { ...SCHEMAS.Count, maximum: 7 }],
    ['an enum', { enum: [5, 6, 8] }, { type: 'integer', enum: [5, 6], maximum: 7 }],
    ['null', { type: ['integer', 'null'] }, { type: 'integer', maximum: 7 }],
  ])('holds %s of a property to each pattern that matches it', (_, property, ab) => {
    const c: Schema = { type: 'string' }
    const patterns = { '^a': { type: 'integer' }, b$: { maximum: 7 } } as const
    expect(apply({ ab: property, c }, patterns)).toStrictEqual({
      isSame: false,
      properties: { ab, c },
      left: {},
    })
  })

  // It says that of the properties which nobody declares.
  it('takes no default, no description and no message from a pattern', () => {
    const own: Schema = { type: 'integer', maximum: 9, 'x-maximum-message': 'own', readOnly: true }
    const { properties } = apply(
      { ab: own, c: { description: 'own' } },
      { b$: { ...SCHEMAS.Count, 'x-maximum-message': 'any', minimum: 5 }, c: refTo('Count') },
    )
    expect(properties).toStrictEqual({
      ab: { ...own, minimum: 5 },
      c: { type: 'integer', maximum: 9, description: 'own' },
    })
  })

  it.each<[string, Schema, Schema]>([
    ['repeats it', refTo('Tree'), refTo('Tree')],
    ['repeats its type', { maximum: 7, type: 'integer' }, { type: 'integer' }],
    ['allows all that its component does', refTo('Count'), { type: 'integer', maximum: 10 }],
    ['says nothing of the value', refTo('Tree'), { description: 'any', default: 1 }],
    ['JavaScript cannot read', { type: 'integer' }, { type: 'string' }],
  ])('leaves a property as it is written where a pattern %s', (what, ab, said) => {
    const pattern = what.startsWith('JavaScript') ? '(?i)^A' : '^a'
    expect(apply({ ab }, { [pattern]: said })).toStrictEqual({
      isSame: true,
      properties: { ab },
      left: {},
    })
  })

  // An intersection would make a text of a date and an object of a list.
  it('keeps a property that is no one schema with a pattern, and says so', () => {
    const properties: Schema['properties'] = {
      type: { type: 'boolean' },
      union: { type: 'number' },
      date: { type: 'string', format: 'date' },
      file: { type: 'string', format: 'binary' },
      list: { type: 'array', items: { type: 'integer' } },
      tree: refTo('Tree'),
      any: { description: 'anything' },
      lost: { type: 'string' },
    }
    const patterns: Schema['patternProperties'] = {
      '^(?:type|date|file)$': { type: 'string', maxLength: 9 },
      '^union$': refTo('Value'),
      '^list$': { type: 'array', maxItems: 2 },
      '^(?:tree|any)$': { type: 'object', properties: { id: {} } },
      '^lost$': refTo('Lost'),
    }
    expect(apply(properties, patterns)).toStrictEqual({
      isSame: true,
      properties,
      left: {
        '^(?:type|date|file)$': ['type', 'date', 'file'],
        '^union$': ['union'],
        '^list$': ['list'],
        '^(?:tree|any)$': ['tree', 'any'],
        '^lost$': ['lost'],
      },
    })
  })

  it('leaves an object without properties or without patterns', () => {
    expect(apply(undefined, { '^a': { minimum: 5 } }).isSame).toBe(true)
    expect(apply({ ab: { type: 'integer' } }, undefined).isSame).toBe(true)
  })
})
