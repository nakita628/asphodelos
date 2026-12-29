import { describe, expect, it } from 'bun:test'

import type { Schema } from '../../openapi/index.js'
import { takesAmong } from './literal.js'

function refTo(name: string): Schema {
  return { $ref: `#/components/schemas/${name}` }
}

const takes = takesAmong({
  Even: { type: 'integer', multipleOf: 2 },
  None: false as never,
  // One that names itself, for the value and for what is in it.
  Tree: { allOf: [refTo('Tree'), { properties: { child: refTo('Tree'), size: refTo('Even') } }] },
})

describe('takesAmong', () => {
  it.each<[Schema | boolean, readonly unknown[], readonly unknown[]]>([
    [true, [null], []],
    [false, [], [null]],
    [{ type: 'integer' }, [1], [1.5, '1', null]],
    [{ type: ['integer', 'null'] }, [1, null], ['1']],
    [{ type: 'number', nullable: true }, [1, null], ['1']],
    // A nullable schema takes `null` whatever else it says.
    [{ type: ['string', 'null'], enum: ['a'], allOf: [refTo('Even')] }, [null], ['a', 'b']],
    // Beside literals of its own a type refuses none of them.
    [{ properties: { a: { type: 'string', enum: [1, 2] } } }, [{ a: 1 }], [{ a: '1' }]],
    [{ const: { a: 1, b: [{ c: 2, d: 3 }] } }, [{ b: [{ d: 3, c: 2 }], a: 1 }], [{ a: 1 }]],
    [{ multipleOf: 0.01 }, [155_000.55, 0.3], [155_000.555]],
    [{ const: 'a', enum: ['a', 'b'] }, ['a'], ['b', 'c']],
    [{ minimum: 1, exclusiveMaximum: true, maximum: 3 }, [1, 'a'], [0, 3]],
    [{ maxLength: 1, 'x-startsWith': 'a' }, ['a', 1], ['b', 'aa']],
    [{ format: 'date' }, ['2024-01-31', 1], ['today']],
    [{ required: ['a'], maxProperties: 1 }, [{ a: 1 }, []], [{}, { a: 1, b: 1 }]],
    [{ properties: { a: { type: 'string' } } }, [{ a: 's', b: 1 }], [{ a: 1 }]],
    [{ properties: { a: {} }, additionalProperties: false }, [{ a: 1 }], [{ b: 1 }]],
    [{ additionalProperties: { type: 'string' } }, [{ b: 's' }], [{ b: 1 }]],
    [{ patternProperties: { '^a': { minimum: 2 } } }, [{ ab: 2, b: 1 }], [{ ab: 1 }]],
    [{ propertyNames: { maxLength: 1 } }, [{ a: 1 }], [{ ab: 1 }]],
    [{ dependentRequired: { a: ['b'] } }, [{ a: 1, b: 1 }, { constructor: 1 }], [{ a: 1 }]],
    [{ dependentSchemas: { a: { required: ['b'] } } }, [{ a: 1, b: 1 }, {}], [{ a: 1 }]],
    [{ items: { minimum: 2 }, minItems: 1 }, [[2, 3]], [[], [1]]],
    [{ prefixItems: [{ type: 'string' }], items: false as never }, [['a'], []], [[1], ['a', 'b']]],
    [{ uniqueItems: true }, [[1, 2]], [[{ a: 1 }, { a: 1 }]]],
    [{ allOf: [refTo('Even'), { minimum: 3 }] }, [4], [2, 5]],
    [{ anyOf: [refTo('Even'), { type: 'string' }] }, [2, 'a'], [1, null]],
    [{ not: refTo('Even') }, [1, 'a'], [2]],
    [{ properties: { a: refTo('None') } }, [{ b: 1 }], [{ a: 1 }]],
    [refTo('Tree'), [{ child: { size: 2 } }], [{ child: { child: { size: 1 } } }]],
  ])('of %j takes %j, not %j', (schema, taken, refused) => {
    expect(taken.map((value) => takes(schema, value))).toStrictEqual(taken.map(() => true))
    expect(refused.map((value) => takes(schema, value))).toStrictEqual(refused.map(() => false))
  })

  it.each<[Schema, unknown]>([
    [refTo('Lost'), 1],
    [{ if: { minimum: 1 }, else: { maximum: 2 } }, 1],
    [{ contains: { type: 'string' } }, []],
    [{ prefixItems: [{}], unevaluatedItems: false }, [1, 2]],
    [{ not: { type: 'string', format: 'uuid' } }, 'a'],
    [{ not: { type: 'string', pattern: '(?i)^b' } }, 'a'],
    // The generators take what fits two of them.
    [{ not: { oneOf: [{ type: 'string' }, { const: 'a' }] } }, 'a'],
    [{ properties: { a: {} }, unevaluatedProperties: false }, { a: 1 }],
    [{ patternProperties: { '(?i)a': {} }, additionalProperties: false }, { a: 1 }],
    [{ not: refTo('Lost') }, 1],
    [{ anyOf: [refTo('Lost'), { type: 'string' }] }, 1],
  ])('does not tell whether %j takes %j', (schema, value) => {
    expect(takes(schema, value)).toBeUndefined()
  })
})
