import { describe, expect, it, spyOn } from 'bun:test'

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

/** What becomes of the properties `ab` and `c` beside patterns, and what is reported. */
function apply(properties: Schema['properties'], patternProperties: Schema['patternProperties']) {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const object: Schema = { type: 'object', properties, patternProperties }
    const held = withPatterns(object, SCHEMAS)
    return {
      isSame: held === object,
      properties: held.properties,
      warnings: warn.mock.calls.flat(),
    }
  } finally {
    warn.mockRestore()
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
      warnings: [],
    })
  })

  // It says that of the properties which nobody declares.
  it('takes no default and no description from a pattern', () => {
    const own: Schema = { type: 'integer', description: 'own', default: 6, readOnly: true }
    const { properties } = apply(
      { ab: own, c: { description: 'own' } },
      { b$: refTo('Count'), c: { type: 'object', default: {}, description: 'any' } },
    )
    expect(properties).toStrictEqual({
      ab: { ...own, maximum: 9 },
      c: { type: 'object', description: 'own' },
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
      warnings: [],
    })
  })

  // An intersection would make a text of a date and an object of a list.
  it('keeps a property that is no one schema with a pattern, and says so', () => {
    const properties: Schema['properties'] = {
      type: { type: 'boolean' },
      union: { type: 'number' },
      date: { type: 'string', format: 'date' },
      list: { type: 'array', items: { type: 'integer' } },
      tree: refTo('Tree'),
      lost: { type: 'string' },
    }
    const text = { type: 'string', maxLength: 9 } as const
    const isLeft = (pattern: string, names: string) =>
      `[asphodelos] '${pattern}' of a patternProperties is left out for ${names}: they cannot be generated as one schema`
    expect(
      apply(properties, {
        '^(?:type|date)$': text,
        '^union$': refTo('Value'),
        '^list$': { type: 'array', maxItems: 2 },
        '^tree$': { minProperties: 1 },
        '^lost$': refTo('Lost'),
      }),
    ).toStrictEqual({
      isSame: true,
      properties,
      warnings: [
        isLeft('^(?:type|date)$', "'type', 'date'"),
        isLeft('^union$', "'union'"),
        isLeft('^list$', "'list'"),
        isLeft('^tree$', "'tree'"),
        isLeft('^lost$', "'lost'"),
      ],
    })
  })

  it('leaves an object without properties or without patterns', () => {
    expect(apply(undefined, { '^a': { minimum: 5 } }).isSame).toBe(true)
    expect(apply({ ab: { type: 'integer' } }, undefined).isSame).toBe(true)
  })
})
