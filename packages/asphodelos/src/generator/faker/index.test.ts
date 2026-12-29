import { describe, expect, it } from 'bun:test'

import { joinPatterns } from '../../helper/pattern.js'
import type { Schema } from '../../openapi/index.js'
import { collectSchemaRefs, makeMockFunctions, mockName, schemaToFaker } from './index.js'

/** A schema that no value fits. */
const NONE: Schema = { enum: [] }

describe('schemaToFaker — primitives', () => {
  it('string (no constraints) → bounded alpha', () => {
    expect(schemaToFaker({ type: 'string' })).toBe(
      'faker.string.alpha({ length: { min: 5, max: 20 } })',
    )
  })

  it('string honors minLength/maxLength', () => {
    expect(schemaToFaker({ type: 'string', minLength: 2, maxLength: 4 })).toBe(
      'faker.string.alpha({ length: { min: 2, max: 4 } })',
    )
  })

  it('integer (no constraints) → int 1..1000', () => {
    expect(schemaToFaker({ type: 'integer' })).toBe('faker.number.int({ min: 1, max: 1000 })')
  })

  it('integer honors minimum/maximum', () => {
    expect(schemaToFaker({ type: 'integer', minimum: 5, maximum: 9 })).toBe(
      'faker.number.int({ min: 5, max: 9 })',
    )
  })

  it('number → float', () => {
    expect(schemaToFaker({ type: 'number' })).toBe(
      'faker.number.float({ min: 1, max: 1000, fractionDigits: 2 })',
    )
  })

  it('boolean → datatype.boolean', () => {
    expect(schemaToFaker({ type: 'boolean' })).toBe('faker.datatype.boolean()')
  })

  it('unknown shape → undefined', () => {
    expect(schemaToFaker({})).toBe('undefined')
  })
})

describe('schemaToFaker — format mapping', () => {
  it('format:email → faker.internet.email()', () => {
    expect(schemaToFaker({ type: 'string', format: 'email' })).toBe('faker.internet.email()')
  })

  it('format:uuid → faker.string.uuid()', () => {
    expect(schemaToFaker({ type: 'string', format: 'uuid' })).toBe('faker.string.uuid()')
  })

  it('format:date-time → ISO string', () => {
    expect(schemaToFaker({ type: 'string', format: 'date-time' })).toBe(
      'faker.date.past().toISOString()',
    )
  })
})

describe('schemaToFaker — pattern / enum / const', () => {
  it('pattern → fromRegExp called with a string literal (no /.../ literal), anchors stripped', () => {
    // faker copies a string pattern's `^`/`$` into the value, which would then fail the pattern.
    expect(schemaToFaker({ type: 'string', pattern: '^a/b$' })).toBe(
      'faker.helpers.fromRegExp("a/b")',
    )
  })

  it('pattern with a line terminator stays inside the string literal (no injection)', () => {
    expect(schemaToFaker({ type: 'string', pattern: 'abc/\ndrop=1;/x' })).toBe(
      'faker.helpers.fromRegExp("abc/\\ndrop=1;/x")',
    )
  })

  it.each([
    ['a class', String.raw`^[\p{L}\p{M}\p{N}_-]+$`, '[A-Za-z0-9]+'],
    ['a property by itself', String.raw`^\p{Lu}\p{Ll}*$`, '[A-Z][a-z]*'],
    ['what a class excludes', String.raw`^[^\p{L}]{3,}$`, '[0-9]{3}'],
    ['the complement of a property', String.raw`\P{N}?`, '[A-Za-z]?'],
    // faker repeats no such character, and cannot list it in a class.
    ['a space', String.raw`^\p{L}+\p{Zs}+\p{L}+$`, '[A-Za-z]+ [A-Za-z]+'],
    ['a mark', String.raw`^\p{L}[\p{M}]?$`, '[A-Za-z]\u0300'],
    ['a script', String.raw`^\p{Script=Katakana}{2,4}$`, 'ァァ'],
    ['an escape', String.raw`^\u{1F600}$`, '😀'],
    // Outside of a class faker reads these as something else, or drops them as anchors.
    ['a currency sign', String.raw`^[0-9]+\p{Sc}$`, '[0-9]+[$]'],
    ['a mathematical sign', String.raw`^[0-9]\p{Sm}[0-9]$`, '[0-9][+][0-9]'],
    ['a class that begins with a circumflex', String.raw`^[\u{5E}\u{7C}]$`, '|'],
    ['a dash', String.raw`^\p{Pd}{2}$`, '--'],
    ['a range of emoji', '^[😀-🙏]$', '😀'],
    [
      'the classes beside it as they are',
      String.raw`^\p{Nd}[a-f\-]+\/$`,
      String.raw`[0-9][a-f\-]+/`,
    ],
  ])('a pattern that needs the u flag → characters that %s matches', (_, pattern, sampled) => {
    expect(schemaToFaker({ type: 'string', pattern })).toBe(
      `faker.helpers.fromRegExp(${JSON.stringify(sampled)})`,
    )
  })

  it('a pattern JavaScript cannot read → any string, as the model takes', () => {
    expect(schemaToFaker({ type: 'string', pattern: '(?i)abc', maxLength: 9 })).toBe(
      'faker.string.alpha({ length: { min: 5, max: 9 } })',
    )
  })

  it('patterns that hold together → a sample of each, the one that ends the value last', () => {
    const pattern = joinPatterns(joinPatterns('b$', '[0-9]') ?? '', '^a') ?? ''
    expect(schemaToFaker({ type: 'string', pattern })).toBe(
      `[faker.helpers.fromRegExp("a"), faker.helpers.fromRegExp("[0-9]"), faker.helpers.fromRegExp("b")].join('')`,
    )
    expect(
      schemaToFaker({ type: 'string', pattern: joinPatterns('^[a-z-]+$', '^pet-') ?? '' }),
    ).toBe(`[faker.helpers.fromRegExp("pet-"), faker.helpers.fromRegExp("[a-z-]+")].join('')`)
    // Nothing can be added to a value that one of them describes from start to end.
    expect(schemaToFaker({ type: 'string', pattern: joinPatterns('b', '^[a-c]{9}$') ?? '' })).toBe(
      'faker.helpers.fromRegExp("[a-c]{9}")',
    )
  })

  it('enum → arrayElement of literals as const', () => {
    expect(schemaToFaker({ enum: ['a', 'b'] })).toBe(
      'faker.helpers.arrayElement(["a", "b"] as const)',
    )
  })

  it('const → JSON literal as const', () => {
    expect(schemaToFaker({ const: 'X' })).toBe('"X" as const')
  })
})

describe('schemaToFaker — composites', () => {
  it('$ref → mock function call (dots stripped)', () => {
    expect(schemaToFaker({ $ref: '#/components/schemas/Foo.Bar' })).toBe('mockFooBar()')
  })

  it('array → Array.from with item faker', () => {
    expect(schemaToFaker({ type: 'array', items: { type: 'integer' } })).toBe(
      'Array.from({ length: faker.number.int({ min: 1, max: 5 }) }, () => (faker.number.int({ min: 1, max: 1000 })))',
    )
  })

  it('object: optional props wrapped with undefined, required not', () => {
    expect(
      schemaToFaker({
        type: 'object',
        properties: { id: { type: 'integer' }, nick: { type: 'string' } },
        required: ['id'],
      }),
    ).toBe(
      '{ id: faker.number.int({ min: 1, max: 99999 }), nick: faker.helpers.arrayElement([faker.string.alpha({ length: { min: 5, max: 20 } }), undefined]) }',
    )
  })

  it('object: nullable prop wrapped with null', () => {
    expect(
      schemaToFaker({
        type: 'object',
        properties: { a: { type: 'string', nullable: true } },
        required: ['a'],
      }),
    ).toBe(
      '{ a: faker.helpers.arrayElement([faker.string.alpha({ length: { min: 5, max: 20 } }), null]) }',
    )
  })

  it('allOf merges spread refs with own props', () => {
    expect(
      schemaToFaker({
        allOf: [{ $ref: '#/components/schemas/A' }],
        properties: { x: { type: 'integer' } },
        required: ['x'],
      }),
    ).toBe('{ ...mockA(), x: faker.number.int({ min: 1, max: 1000 }) }')
  })

  // Spread into an object, a string is an object of its characters.
  it.each<[string, readonly Schema[], string]>([
    [
      'the scalar beside a union',
      [{ anyOf: [{ type: 'string' }, { type: 'null' }] }, { type: 'string', maxLength: 3 }],
      'faker.string.alpha({ length: { min: 3, max: 3 } })',
    ],
    [
      'the literals beside a scalar',
      [{ type: 'string' }, { oneOf: [{ enum: ['a'] }, { const: 'b' }] }],
      'faker.helpers.arrayElement([faker.helpers.arrayElement(["a"] as const), "b" as const])',
    ],
    [
      'one of two unions',
      [{ anyOf: [{ type: 'null' }] }, { anyOf: [{ type: 'null' }, { type: 'array' }] }],
      'faker.helpers.arrayElement([null])',
    ],
  ])('allOf without an object mocks %s', (_, allOf, expected) => {
    expect(schemaToFaker({ allOf })).toBe(expected)
  })

  it.each<[string, Schema, string]>([
    ['the items of a list', { type: 'array', items: NONE }, '[]'],
    ['a choice as the items', { type: 'array', items: { oneOf: [NONE] } }, '[]'],
    [
      'a property',
      { type: 'object', properties: { a: { type: 'boolean' }, email: NONE }, required: ['a'] },
      '{ a: faker.datatype.boolean(), email: undefined }',
    ],
    [
      'one of a choice',
      { oneOf: [{ type: 'boolean' }, NONE] },
      'faker.helpers.arrayElement([faker.datatype.boolean()])',
    ],
  ])('leaves out %s that no value fits', (_, schema, expected) => {
    expect(schemaToFaker(schema)).toBe(expected)
  })

  it('fills an object up to as many properties as it has to have', () => {
    const required = {
      type: 'object',
      properties: { a: { type: 'boolean' } },
      required: ['a'],
    } as const
    const additionalProperties = { type: 'boolean' } as const
    expect(schemaToFaker({ ...required, minProperties: 3, additionalProperties })).toBe(
      '{ a: faker.datatype.boolean(), ...Object.fromEntries(Array.from({ length: 2 }, () => [faker.string.alpha(8), faker.datatype.boolean()] satisfies [string, unknown])) }',
    )
    const own = '{ a: faker.datatype.boolean() }'
    expect(schemaToFaker({ ...required, minProperties: 1 })).toBe(own)
    expect(schemaToFaker({ ...required, minProperties: 3, additionalProperties: false })).toBe(own)
  })

  it('oneOf → arrayElement of variants', () => {
    expect(schemaToFaker({ oneOf: [{ type: 'string' }, { type: 'integer' }] })).toBe(
      'faker.helpers.arrayElement([faker.string.alpha({ length: { min: 5, max: 20 } }), faker.number.int({ min: 1, max: 1000 })])',
    )
  })
})

describe('schemaToFaker — injection hardening', () => {
  it('mockName drops dots and neutralizes non-identifier characters', () => {
    expect(mockName('Foo.Bar')).toBe('mockFooBar')
    expect(mockName('Evil(){};x')).toBe('mockEvil_____x')
  })

  it('$ref uses the sanitized mock factory name', () => {
    expect(schemaToFaker({ $ref: '#/components/schemas/Evil(){};x' })).toBe('mockEvil_____x()')
  })

  it('a hostile object-property name is emitted as a quoted key (no breakout)', () => {
    expect(
      schemaToFaker({
        type: 'object',
        properties: { 'a:1},({}),b': { type: 'string' } },
        required: ['a:1},({}),b'],
      }),
    ).toBe('{ "a:1},({}),b": faker.string.alpha({ length: { min: 5, max: 20 } }) }')
  })
})

describe('schemaToFaker — type array & property-name hints', () => {
  it('type:[string,null] mocks the non-null member, or null', () => {
    expect(schemaToFaker({ type: ['string', 'null'] })).toBe(
      'faker.helpers.arrayElement([faker.string.alpha({ length: { min: 5, max: 20 } }), null])',
    )
  })

  it('property name hint applies (name → fullName)', () => {
    expect(schemaToFaker({ type: 'string' }, 'name')).toBe('faker.person.fullName()')
  })

  it('numeric property hint is skipped when the schema type is string', () => {
    expect(schemaToFaker({ type: 'string' }, 'id')).toBe(
      'faker.string.alpha({ length: { min: 5, max: 20 } })',
    )
  })
})

describe('schemaToFaker — constraints vs hints', () => {
  it('a host-enforced string format (email) is KEPT alongside a length constraint', () => {
    // Dropping the format for `alpha` would satisfy maxLength but always fail the
    // host's email format check. The format wins; length is best-effort.
    expect(schemaToFaker({ type: 'string', format: 'email', maxLength: 255 })).toBe(
      'faker.internet.email()',
    )
  })

  it('a numeric format hint (int32) yields to an explicit minimum', () => {
    expect(schemaToFaker({ type: 'integer', format: 'int32', minimum: 5 })).toBe(
      'faker.number.int({ min: 5, max: 1000 })',
    )
  })

  it("property hint 'price' is dropped when maximum is present", () => {
    expect(schemaToFaker({ type: 'number', maximum: 5 }, 'price')).toBe(
      'faker.number.float({ min: 1, max: 5, fractionDigits: 2 })',
    )
  })

  it("property hint 'count' is dropped when minimum/maximum are present", () => {
    expect(schemaToFaker({ type: 'integer', minimum: 5, maximum: 9 }, 'count')).toBe(
      'faker.number.int({ min: 5, max: 9 })',
    )
  })

  it('a length constraint without a declared format uses bounded alpha', () => {
    expect(schemaToFaker({ type: 'string', minLength: 2, maxLength: 4 }, 'name')).toBe(
      'faker.string.alpha({ length: { min: 2, max: 4 } })',
    )
  })
})

describe('schemaToFaker — exclusive bounds & multipleOf', () => {
  it('integer exclusiveMinimum/exclusiveMaximum (2020-12 numeric) pull inward by 1', () => {
    expect(schemaToFaker({ type: 'integer', exclusiveMinimum: 0, exclusiveMaximum: 10 })).toBe(
      'faker.number.int({ min: 1, max: 9 })',
    )
  })

  it('integer exclusiveMinimum (draft-04 boolean) pulls inward by 1', () => {
    expect(schemaToFaker({ type: 'integer', minimum: 5, exclusiveMinimum: true })).toBe(
      'faker.number.int({ min: 6, max: 1000 })',
    )
  })

  it('number exclusive bounds pull inward by 0.01', () => {
    expect(schemaToFaker({ type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 })).toBe(
      'faker.number.float({ min: 0.01, max: 0.99, fractionDigits: 2 })',
    )
  })

  it('integer multipleOf within a range emits a bounded multiplier', () => {
    expect(schemaToFaker({ type: 'integer', minimum: 1, maximum: 100, multipleOf: 10 })).toBe(
      'faker.number.int({ min: 1, max: 10 }) * 10',
    )
  })

  it('integer multipleOf without bounds uses default 1..1000 range', () => {
    expect(schemaToFaker({ type: 'integer', multipleOf: 10 })).toBe(
      'faker.number.int({ min: 1, max: 100 }) * 10',
    )
  })
})

describe('schemaToFaker — array length honors minItems/maxItems', () => {
  it('fixed length (minItems === maxItems)', () => {
    expect(
      schemaToFaker({ type: 'array', items: { type: 'integer' }, minItems: 7, maxItems: 7 }),
    ).toBe(
      'Array.from({ length: faker.number.int({ min: 7, max: 7 }) }, () => (faker.number.int({ min: 1, max: 1000 })))',
    )
  })

  it('empty array (maxItems === 0)', () => {
    expect(
      schemaToFaker({ type: 'array', items: { type: 'integer' }, minItems: 0, maxItems: 0 }),
    ).toBe(
      'Array.from({ length: faker.number.int({ min: 0, max: 0 }) }, () => (faker.number.int({ min: 1, max: 1000 })))',
    )
  })
})

describe('schemaToFaker — hints respect the declared type', () => {
  it.each([
    ['status', 'integer', 'faker.number.int({ min: 1, max: 1000 })'],
    ['createdAt', 'integer', 'faker.number.int({ min: 1, max: 1000 })'],
    ['price', 'integer', 'faker.number.int({ min: 1, max: 1000 })'],
    ['email', 'boolean', 'faker.datatype.boolean()'],
  ] as const)('ignores the %s hint on a %s', (name, type, expected) => {
    expect(schemaToFaker({ type }, name)).toBe(expected)
  })

  it('does not put a number into a string int64', () => {
    expect(schemaToFaker({ type: 'string', format: 'int64' })).toBe(
      'faker.string.alpha({ length: { min: 5, max: 20 } })',
    )
  })

  it.each([
    ['created_at', 'faker.date.past().toISOString()'],
    ['first-name', 'faker.person.firstName()'],
  ])('matches the snake/kebab-case name %s', (name, expected) => {
    expect(schemaToFaker({ type: 'string' }, name)).toBe(expected)
  })

  it.each(['constructor', 'toString', '__proto__'])(
    'does not resolve the Object.prototype member %s as a hint or format',
    (name) => {
      const alpha = 'faker.string.alpha({ length: { min: 5, max: 20 } })'
      expect(schemaToFaker({ type: 'string' }, name)).toBe(alpha)
      expect(schemaToFaker(JSON.parse(`{"type":"string","format":"${name}"}`))).toBe(alpha)
    },
  )
})

describe('schemaToFaker — maps, arrays and examples', () => {
  it('fills a map with a few entries, honoring min/maxProperties', () => {
    expect(
      schemaToFaker({
        type: 'object',
        additionalProperties: { type: 'boolean' },
        minProperties: 2,
        maxProperties: 4,
      }),
    ).toBe(
      'Object.fromEntries(Array.from({ length: faker.number.int({ min: 2, max: 4 }) }, () => [faker.string.alpha(8), faker.datatype.boolean()] satisfies [string, unknown]))',
    )
  })

  // The model reads them the same way.
  it.each<[string, Schema, Schema]>([
    ['properties', { properties: { a: { type: 'boolean' } }, required: ['a'] }, { type: 'object' }],
    ['additionalProperties', { additionalProperties: { type: 'boolean' } }, { type: 'object' }],
    ['items', { items: { type: 'boolean' } }, { type: 'array' }],
    ['prefixItems', { prefixItems: [{ type: 'boolean' }] }, { type: 'array' }],
  ])('reads a schema without a type by its %s', (_, schema, typed) => {
    expect(schemaToFaker(schema)).toContain('faker.datatype.boolean()')
    expect(schemaToFaker(schema)).toBe(schemaToFaker({ ...schema, ...typed }))
  })

  it.each<[string, Schema]>([
    ['prefixItems', { type: 'array', prefixItems: [{ type: 'boolean' }, { type: 'null' }] }],
    ['a list of items', { type: 'array', items: [{ type: 'boolean' }, { type: 'null' }] }],
  ])('fills every place of a tuple written as %s', (_, schema) => {
    expect(schemaToFaker(schema)).toBe('[faker.datatype.boolean(), null]')
  })

  it('mocks a reference by the name its component has', () => {
    const spaced: Schema = { $ref: '#/components/schemas/Foo%20Bar' }
    expect(schemaToFaker(spaced)).toBe('mockFoo_Bar()')
    expect(collectSchemaRefs(spaced)).toStrictEqual(['Foo Bar'])
    const inside: Schema = { $ref: '#/components/schemas/Foo/properties/id' }
    expect(schemaToFaker(inside)).toBe('undefined')
    expect(collectSchemaRefs(inside)).toStrictEqual([])
  })

  it('mocks nothing for a not', () => {
    const properties: Schema['properties'] = { a: { type: 'null' } }
    const object: Schema = { type: 'object', properties, required: ['a'] }
    const not: Schema = { not: { required: ['b'] }, 'x-not-message': 'no b' }
    expect(schemaToFaker({ allOf: [object, not] })).toBe('{ a: null }')
    expect(schemaToFaker({ allOf: [object, { properties: { c: { type: 'null' } } }, not] })).toBe(
      schemaToFaker({ allOf: [object, { properties: { c: { type: 'null' } } }] }),
    )
  })

  it('mocks the only member of an allOf as it is', () => {
    const described = {
      allOf: [{ $ref: '#/components/schemas/Status' }],
      description: 'the status',
    }
    expect(schemaToFaker(described as Schema)).toBe('mockStatus()')
  })

  it('gives a required property that may be anything a value', () => {
    const schema: Schema = { type: 'object', required: ['a'], properties: { a: {}, b: {} } }
    expect(schemaToFaker(schema)).toBe(
      '{ a: null, b: faker.helpers.arrayElement([undefined, undefined]) }',
    )
  })

  it('collects a component that only a map or a tuple refers to', () => {
    const [entry, place] = ['Entry', 'Place'].map((name) => ({
      $ref: `#/components/schemas/${name}` as const,
    }))
    const schema = { properties: { map: { additionalProperties: entry }, t: { items: [place] } } }
    expect(collectSchemaRefs(schema as Schema)).toStrictEqual(['Entry', 'Place'])
  })

  it('gives a map of anything the entries it needs', () => {
    expect(schemaToFaker({ type: 'object', additionalProperties: true })).toBe('{}')
    expect(schemaToFaker({ type: 'object', minProperties: 2 })).toBe(
      'Object.fromEntries(Array.from({ length: faker.number.int({ min: 2, max: 3 }) }, () => [faker.string.alpha(8), null] satisfies [string, unknown]))',
    )
  })

  // An allOf spreads the member that the union gives, and nothing unknown can be spread.
  it('types a member of a union that leads back as any', () => {
    const Tree: Schema = {
      allOf: [
        { type: 'object', properties: { id: { type: 'integer' } } },
        { oneOf: [{ $ref: '#/components/schemas/Tree' }, { type: 'object' }] },
      ],
    }
    const spec = {
      openapi: '3.1.0',
      info: { title: 'Tree', version: '1' },
      paths: {},
      components: { schemas: { Tree } },
    }
    expect(makeMockFunctions(spec, new Set(['Tree']))).toContain(
      '...faker.helpers.arrayElement<() => any>([() => ({}), ...(depth < 2 ? [() => (mockTree(depth + 1))] : [])])()',
    )
  })

  it('cuts off a component that no value ends', () => {
    const Loop: Schema = {
      type: 'object',
      required: ['next'],
      properties: { next: { $ref: '#/components/schemas/Loop' } },
    }
    const Holder: Schema = {
      type: 'object',
      properties: { loop: { $ref: '#/components/schemas/Loop' } },
    }
    const spec = {
      openapi: '3.1.0',
      info: { title: 'Loop', version: '1' },
      paths: {},
      components: { schemas: { Loop, Holder } },
    }
    expect(makeMockFunctions(spec, new Set(['Loop', 'Holder'])))
      .toBe(`function mockLoop(depth = 0): any {
  if (depth > 1) return undefined
  return { next: mockLoop(depth + 1) }
}

function mockHolder() {
  return { loop: undefined }
}`)
  })

  it('clamps arrayMin to maxItems and raises arrayMax to minItems', () => {
    expect(
      schemaToFaker({ type: 'array', items: { type: 'boolean' }, maxItems: 3 }, undefined, {
        arrayMin: 5,
      }),
    ).toBe(
      'Array.from({ length: faker.number.int({ min: 3, max: 3 }) }, () => (faker.datatype.boolean()))',
    )
    expect(
      schemaToFaker({ type: 'array', items: { type: 'boolean' }, minItems: 4 }, undefined, {
        arrayMax: 2,
      }),
    ).toBe(
      'Array.from({ length: faker.number.int({ min: 4, max: 4 }) }, () => (faker.datatype.boolean()))',
    )
  })

  it('uses a scalar example only when asked, keeping an enum example literal', () => {
    const options = { useExamples: true }
    expect(schemaToFaker({ type: 'string', examples: ['first'] }, undefined, options)).toBe(
      '"first"',
    )
    expect(
      schemaToFaker({ type: 'string', enum: ['a', 'b'], example: 'b' }, undefined, options),
    ).toBe('"b" as const')
    expect(schemaToFaker({ type: 'integer', example: 'ten' }, undefined, options)).toBe(
      'faker.number.int({ min: 1, max: 1000 })',
    )
    expect(schemaToFaker({ type: 'string', example: 'x' })).toBe(
      'faker.string.alpha({ length: { min: 5, max: 20 } })',
    )
  })
})
