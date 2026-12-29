import { describe, expect, it, spyOn } from 'bun:test'

import type { OpenAPI, Schema } from '../../openapi/index.js'
import { applyTogether } from './together.js'

const SCHEMAS: { readonly [name: string]: Schema } = {
  Count: { type: 'integer', minimum: 0, maximum: 10 },
  Name: { type: 'string', minLength: 1 },
  Color: { type: 'string', enum: ['red', 'green', 'blue'] },
  Tags: { type: 'array', items: { type: 'string', minLength: 1 } },
  Pet: {
    type: 'object',
    required: ['name'],
    properties: { name: { type: 'string' }, born: { type: 'string', format: 'date' } },
  },
  Owner: { type: 'object', properties: { pet: { $ref: '#/components/schemas/Pet' } } },
}

const to = (name: string) => ({ $ref: `#/components/schemas/${name}` as const })

const DOG: Schema = {
  description: 'a dog',
  allOf: [to('Pet'), { type: 'object', properties: { bark: { type: 'string' } } }],
}
const TAGGED: Schema = { type: 'object', properties: { tag: { type: 'string' } } }

/** What an intersection has whose objects Elysia must not close. */
const OPEN = { elysiaMeta: 'Intersect' } as const

/** What a schema of the document becomes, and what is reported on the way. */
function apply(schema: Schema, schemas: { readonly [name: string]: Schema } = {}) {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const joined = applyTogether({
      components: { schemas: { ...SCHEMAS, ...schemas, It: schema } },
    })
    return {
      schema: joined.components?.schemas?.It,
      warnings: warn.mock.calls.map(([message]: readonly unknown[]) => String(message)),
    }
  } finally {
    warn.mockRestore()
  }
}

describe('applyTogether', () => {
  it.each<[string, Schema]>([
    ['beside a $ref', { ...to('Count'), maximum: 5 }],
    ['beside an allOf', { allOf: [to('Count')], maximum: 5 }],
    ['in a member of an allOf', { allOf: [to('Count'), { maximum: 5 }] }],
    ['beside the $ref of a member', { allOf: [{ ...to('Count'), maximum: 5 }] }],
  ])('writes a component and the keywords %s as one schema', (_, schema) => {
    const applied = apply(schema)
    const [member = applied.schema] = applied.schema?.allOf ?? []
    expect(member).toStrictEqual({ type: 'integer', minimum: 0, maximum: 5 })
    expect(applied.warnings).toStrictEqual([])
  })

  it('keeps the stricter of two bounds, whichever is written last', () => {
    expect(apply({ ...to('Count'), maximum: 20 }).schema?.maximum).toBe(10)
    expect(
      apply({ allOf: [{ type: 'integer' }, { minimum: 5 }, { minimum: 3 }] }).schema,
    ).toStrictEqual({ type: 'integer', minimum: 5 })
  })

  it("reads OpenAPI 3.0's boolean exclusive bounds", () => {
    expect(
      apply(
        { ...to('Positive'), maximum: 5, exclusiveMaximum: true },
        { Positive: { type: 'number', minimum: 0, exclusiveMinimum: true } },
      ).schema,
    ).toStrictEqual({ type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 5 })
  })

  it('leaves the integers of an integer and a number', () => {
    expect(apply({ allOf: [to('Count'), { type: 'number', maximum: 5 }] }).schema?.type).toBe(
      'integer',
    )
  })

  // A literal is all the generators check where there is one, so the members the other keywords
  // refuse have to go.
  it.each<[string, Schema, readonly string[]]>([
    ['another enum', { enum: ['red', 'black'] }, ['red']],
    ['a const', { const: 'green' }, ['green']],
    ['a length', { maxLength: 4 }, ['red', 'blue']],
    ['a length in characters', { minLength: 5 }, ['green']],
    ['a pattern', { pattern: 'e$' }, ['blue']],
  ])('keeps the members of an enum that %s allows', (_, keywords, members) => {
    expect(apply({ ...to('Color'), ...keywords }).schema?.enum).toStrictEqual(members)
  })

  it('allows nothing where one of them does not, also in a property', () => {
    const none: Schema = { enum: [] }
    expect(apply({ allOf: [none, { type: 'integer', maximum: 5 }] })).toStrictEqual({
      schema: none,
      warnings: [],
    })
    const object = (properties: Schema['properties']): Schema => ({ type: 'object', properties })
    const [open, closed] = [
      { id: { type: 'integer' }, name: { type: 'string' } },
      { id: none },
    ] as const
    const allOf = [object({ data: object(open) }), object({ data: object(closed) })]
    expect(apply({ allOf })).toStrictEqual({
      schema: object({ data: object({ id: none, name: { type: 'string' } }) }),
      warnings: [],
    })
  })

  it('matches every pattern at once', () => {
    const pattern =
      apply(
        { allOf: [to('Slug'), { pattern: '[0-9]' }, { pattern: 'b$' }] },
        { Slug: { type: 'string', pattern: '^a' } },
      ).schema?.pattern ?? ''
    const matching = ['a1b', 'a\n1b', 'a1', 'ab', '1b'].map((v) => new RegExp(pattern, 'u').test(v))
    expect(matching).toStrictEqual([true, true, false, false, false])
  })

  it.each([
    [4, 6, 12],
    [2, 6, 6],
    [0.2, 0.3, 0.6],
  ])('counts in steps of both %d and %d', (a, b, multipleOf) => {
    const Rate: Schema = { type: 'number', multipleOf: a }
    expect(apply({ ...to('Rate'), multipleOf: b }, { Rate }).schema).toStrictEqual({
      type: 'number',
      multipleOf,
    })
  })

  it('keeps the members of an enum that a format allows', () => {
    const dates: Schema = { enum: ['2020-01-01', 'soon'] }
    for (const day of [{ type: 'string', format: 'date' } satisfies Schema, to('Day')]) {
      const { schema, warnings } = apply(
        { allOf: [day, dates] },
        { Day: { type: 'string', format: 'date' } },
      )
      expect(schema?.enum).toStrictEqual(['2020-01-01'])
      expect(warnings).toStrictEqual([])
    }
  })

  it('joins the items of an array with those beside it', () => {
    expect(apply({ ...to('Tags'), maxItems: 2, items: { maxLength: 3 } }).schema).toStrictEqual({
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 3 },
      maxItems: 2,
    })
  })

  it('requires and narrows the properties a component declares', () => {
    expect(
      apply({ ...to('Pet'), required: ['born'], properties: { name: { maxLength: 9 } } }).schema,
    ).toStrictEqual({
      type: 'object',
      required: ['name', 'born'],
      properties: {
        name: { type: 'string', maxLength: 9 },
        born: { type: 'string', format: 'date' },
      },
    })
  })

  it('adds the properties written beside a component to a copy of it', () => {
    const tag = { properties: { tag: { type: 'string' } }, required: ['tag'] } satisfies Schema
    const joined = {
      type: 'object',
      required: ['name', 'tag'],
      properties: { ...SCHEMAS.Pet?.properties, ...tag.properties },
    } satisfies Schema
    expect(apply({ ...to('Pet'), ...tag }).schema).toStrictEqual(joined)
    expect(apply({ description: 'tagged', allOf: [to('Pet')], ...tag }).schema).toStrictEqual({
      ...joined,
      description: 'tagged',
    })
  })

  // `additionalProperties: {}`, as ASP.NET writes it, allows anything.
  it.each<[string, Schema]>([
    ['an empty', {}],
    ['a nullable', { nullable: true }],
  ])('adds a property to a component that %s additionalProperties leaves open', (_, any) => {
    const Problem: Schema = {
      type: 'object',
      properties: { title: { type: 'string' } },
      additionalProperties: any,
    }
    const { schema, warnings } = apply(
      {
        allOf: [to('Problem')],
        properties: { errors: { type: 'object' } },
        additionalProperties: {},
      },
      { Problem },
    )
    expect(Object.keys(schema?.properties ?? {})).toStrictEqual(['title', 'errors'])
    expect(warnings).toStrictEqual([])
  })

  it('holds a new property to what the component allows any other', () => {
    const Labels: Schema = {
      type: 'object',
      additionalProperties: { type: 'string', minLength: 1 },
    }
    expect(
      apply(
        { ...to('Labels'), properties: { app: { maxLength: 9 } }, required: ['app'] },
        { Labels },
      ).schema,
    ).toStrictEqual({
      ...Labels,
      properties: { app: { type: 'string', minLength: 1, maxLength: 9 } },
      required: ['app'],
    })
    expect(apply({ ...to('Labels'), minProperties: 1 }, { Labels }).schema).toStrictEqual({
      ...Labels,
      minProperties: 1,
    })
  })

  // The generators would trip over them: a reference and an `allOf` hid them so far.
  it.each<[string, unknown, Schema]>([
    ['a copy', { ...to('Count'), maximum: 5, required: true }, { ...SCHEMAS.Count, maximum: 5 }],
    [
      'the only member with something to check',
      { allOf: [{ type: 'string' }, { minLength: 1, pattern: null }, { required: true }] },
      { type: 'string', minLength: 1 },
    ],
    [
      'the schema an allOf describes',
      { allOf: [{ type: 'object' }, { description: 'any', required: true }], properties: null },
      { type: 'object', description: 'any' },
    ],
  ])('drops a keyword written as something else from %s', (_, slip, joined) => {
    expect(apply(slip as Schema).schema).toStrictEqual(joined)
  })

  // OpenAPI 3.1 writes a schema that allows anything, or nothing, as a boolean.
  it('reads a boolean schema', () => {
    const [anything, nothing] = [true, false] as unknown as readonly [Schema, Schema]
    const Loose: Schema = { type: 'object', properties: { meta: anything } }
    const own: Schema = { type: 'object', properties: { meta: { type: 'string' } } }
    expect(apply({ ...to('Loose'), ...own }, { Loose }).schema).toStrictEqual(own)
    const listed = { allOf: [to('Pet'), { type: 'object', properties: { name: anything } }] }
    expect(apply(listed as Schema).schema).toStrictEqual(SCHEMAS.Pet)
    const refused = apply({ ...to('Pet'), properties: { name: nothing } })
    expect(refused.schema).toStrictEqual(to('Pet'))
    expect(refused.warnings).toHaveLength(1)
  })

  it.each<[string, Schema]>([
    ['beside the component', { ...to('Owner'), properties: { pet: { required: ['born'] } } }],
    [
      'in a member of an allOf',
      { allOf: [to('Owner'), { properties: { pet: { required: ['born'] } } }] },
    ],
    [
      'beside its type',
      {
        allOf: [
          to('Owner'),
          { type: 'object', properties: { pet: { type: 'object', required: ['born'] } } },
        ],
      },
    ],
  ])('narrows a property of a property written %s', (_, schema) => {
    const pet = apply(schema).schema?.properties?.pet
    expect(pet?.required).toStrictEqual(['name', 'born'])
    expect(pet?.allOf).toBeUndefined()
  })

  it('narrows the elements of an array that another member declares', () => {
    const Owners: Schema = {
      type: 'object',
      properties: { pets: { type: 'array', items: to('Pet') } },
    }
    const pets: Schema = { type: 'array', items: { required: ['born'] } }
    const { schema } = apply(
      { allOf: [to('Owners'), { type: 'object', properties: { pets } }] },
      { Owners },
    )
    expect(schema?.properties?.pets?.items).toHaveProperty('required', ['name', 'born'])
  })

  it('writes an object that both sides declare once, all the way down', () => {
    const Deep: Schema = {
      type: 'object',
      properties: {
        inner: {
          type: 'object',
          properties: { n: { type: 'integer' }, born: { type: 'string', format: 'date' } },
        },
      },
    }
    const inner = { type: 'object', properties: { n: { maximum: 5 }, born: { description: 'x' } } }
    expect(
      apply({ ...to('Deep'), properties: { inner } } as Schema, { Deep }).schema?.properties?.inner
        ?.properties,
    ).toStrictEqual({
      n: { type: 'integer', maximum: 5 },
      born: { type: 'string', format: 'date', description: 'x' },
    })
  })

  it('holds the elements of an array to the type either side gives them', () => {
    const items = (own: Schema) => apply({ ...to('Tags'), items: own }).schema?.items
    expect(items({ type: 'string' })).toStrictEqual({ type: 'string', minLength: 1 })
    expect(items(to('Name'))).toStrictEqual({ type: 'string', minLength: 1 })
    expect(
      apply(
        { ...to('Counts'), items: to('Count') },
        { Counts: { type: 'array', items: { type: 'number' } } },
      ).schema?.items,
    ).toStrictEqual(to('Count'))
  })

  // Elysia reads an intersection of objects by where and when it is used, one object always alike.
  it.each<[string, readonly Schema[], readonly string[]]>([
    [
      'a component and more properties',
      [to('Pet'), { type: 'object', properties: { bark: { type: 'string' } } }],
      ['name', 'born', 'bark'],
    ],
    ['two components', [to('Owner'), to('Dog')], ['pet', 'name', 'born', 'bark']],
    [
      'a component that extends another',
      [to('Dog'), to('Tagged')],
      ['name', 'born', 'bark', 'tag'],
    ],
    ['objects without a component', [TAGGED, { properties: { bark: {} } }], ['tag', 'bark']],
    [
      'objects that name no type',
      [{ properties: { a: {} } }, { properties: { b: {} } }],
      ['a', 'b'],
    ],
    [
      'maps that name no type',
      [{ additionalProperties: { type: 'string' } }, { additionalProperties: { minLength: 1 } }],
      [],
    ],
  ])('writes %s listed in an allOf as one object', (_, allOf, names) => {
    const { schema, warnings } = apply({ allOf }, { Dog: DOG, Tagged: TAGGED })
    expect(schema).not.toHaveProperty('allOf')
    expect(schema?.type).toBe('object')
    expect(Object.keys(schema?.properties ?? {})).toStrictEqual([...names])
    expect(warnings).toStrictEqual([])
  })

  it('holds a property that two objects of an allOf declare to both', () => {
    const declarations: readonly Schema[] = [
      { type: 'object', properties: { a: { type: 'string' }, n: { type: 'integer' } } },
      { type: 'object', properties: { b: { type: 'string' }, n: { type: 'integer', minimum: 1 } } },
    ]
    const allOf = declarations.map((at): Schema => ({ type: 'object', properties: { at } }))
    expect(apply({ allOf }).schema?.properties?.at?.properties).toStrictEqual({
      a: { type: 'string' },
      n: { type: 'integer', minimum: 1 },
      b: { type: 'string' },
    })
  })

  it('says what a component says of itself only while it declares no more', () => {
    const said: Schema = {
      title: 'Pet',
      description: 'a pet',
      default: { name: 'Rex' },
      deprecated: true,
      'x-readonly': true,
      'x-error-message': 'no pet',
    }
    const extended = (own: Schema) => {
      const schemas = { Pet: { ...SCHEMAS.Pet, ...said }, Dog: DOG }
      const { schema } = apply({ allOf: [to('Pet'), own] }, schemas)
      const { type: _type, required: _required, properties, ...rest } = schema ?? {}
      expect(properties).toHaveProperty('name')
      return rest
    }
    expect(extended({ properties: { name: { minLength: 1 } } })).toStrictEqual(said)
    expect(extended(TAGGED)).toStrictEqual({})
    expect(extended(to('Dog'))).toStrictEqual({ description: 'a dog' })
    expect(extended({ ...TAGGED, title: 'Tagged' })).toStrictEqual({ title: 'Tagged' })
  })

  it('describes a property as the last declaration of it does', () => {
    const at = (id: Schema): Schema => ({ type: 'object', properties: { id } })
    const base = at({ type: 'string', description: 'any', 'x-error-message': 'bad id' })
    const own = at({
      type: 'string',
      minLength: 3,
      description: 'long',
      'x-error-message': 'short',
    })
    const id = (...allOf: readonly Schema[]) => apply({ allOf }).schema?.properties?.id
    expect(id(base, own)).toMatchObject({ description: 'long', 'x-error-message': 'short' })
    expect(id(own, base)).toMatchObject({ description: 'any', 'x-error-message': 'bad id' })
  })

  it.each<[string, Schema, Schema, Partial<Schema>]>([
    [
      'the default that fits',
      { enum: ['dog'], default: 'dog' },
      { default: 'a' },
      { default: 'dog' },
    ],
    [
      'the last of two',
      { default: 'a', example: 'b' },
      { default: 'c' },
      { default: 'c', example: 'b' },
    ],
    ['no example of another format', { example: '123' }, { format: 'uuid' }, {}],
    // Elysia fills it in, so dropping one that has the format would refuse a value that has none.
    [
      'a default whose format cannot be told',
      { default: 'a@b.co' },
      { format: 'email' },
      { default: 'a@b.co' },
    ],
    [
      'an example that is a date',
      { example: '2020-01-01' },
      { format: 'date' },
      { example: '2020-01-01' },
    ],
    ['no example that is none', { example: 'soon' }, { format: 'date' }, {}],
    [
      'no example that is too short',
      { examples: ['a', 'abc'] },
      { minLength: 2 },
      { examples: ['abc'] },
    ],
  ])('gives a property that two objects declare %s', (_, first, second, given) => {
    const allOf = [first, second].map((id): Schema => ({
      type: 'object',
      properties: { id: { type: 'string', ...id } },
    }))
    const { default: fallback, example, examples } = apply({ allOf }).schema?.properties?.id ?? {}
    const found = Object.entries({ default: fallback, example, examples })
    expect(Object.fromEntries(found.filter(([, value]) => value !== undefined))).toStrictEqual(
      given,
    )
  })

  it('refers to a component where another declaration of the property only repeats it', () => {
    const object = (properties: Schema['properties']): Schema => ({ type: 'object', properties })
    const id: Schema = { type: 'integer' }
    const Comment = object({ id, text: { type: 'string' }, parent: object({ id }) })
    const reply = (parent: Schema) =>
      apply({ allOf: [to('Comment'), object({ parent })] }, { Comment }).schema?.properties?.parent
    expect(reply(to('Comment'))).toStrictEqual(to('Comment'))
    // The component is copied to hold what it does not say itself.
    const at = object({ id: { type: 'integer', minimum: 1 } })
    expect(reply({ allOf: [to('Comment'), at] })?.properties?.id).toHaveProperty('minimum', 1)
  })

  it('copies a component to keep what another declaration of the property adds to it', () => {
    const { Pet } = SCHEMAS
    const at = (pet: Schema): Schema => ({ type: 'object', properties: { pet } })
    const pet = (component: Schema, declared: Schema) =>
      apply({ allOf: [at(to('Pet')), at(declared)] }, { Pet: component }).schema?.properties?.pet
    expect(pet({ ...Pet }, { ...Pet, description: 'mine' })).toStrictEqual({
      ...to('Pet'),
      description: 'mine',
    })
    expect(pet({ ...Pet }, { ...Pet, default: { name: 'Rex' } })).toStrictEqual({
      ...Pet,
      default: { name: 'Rex' },
    })
    // The component also takes `null`, which the other declaration refuses.
    expect(pet({ ...Pet, nullable: true }, { ...Pet })).toStrictEqual({ ...Pet })
  })

  it('gives a property the default of a declaration that is a union', () => {
    const at = (note: Schema): Schema => ({ type: 'object', properties: { note } })
    const Note: Schema = { anyOf: [{ type: 'string' }, { type: 'null' }], default: null }
    const note = (...declared: readonly Schema[]) =>
      apply({ allOf: declared.map(at) }, { Note }).schema?.properties?.note
    expect(note(Note, { ...Note, description: 'mine' })).toHaveProperty('default', null)
    expect(note(to('Note'), { nullable: true, type: 'string' })).toHaveProperty('default', null)
    // Filled in, it would only be refused.
    expect(note(Note, { type: 'string' })).not.toHaveProperty('default')
  })

  it.each<[string, Schema]>([
    ['in place', { type: 'string', default: '', description: 'any label' }],
    ['by a component', to('Label')],
  ])('does not say of a property what a map says of any other %s', (_, additionalProperties) => {
    const Label: Schema = { type: 'string', default: '', description: 'any label' }
    const own: Schema = { type: 'object', properties: { size: {}, name: { maxLength: 9 } } }
    const allOf = [{ type: 'object', additionalProperties } as const, own]
    expect(apply({ allOf }, { Label }).schema).toStrictEqual({
      type: 'object',
      additionalProperties,
      properties: { size: { type: 'string' }, name: { type: 'string', maxLength: 9 } },
    })
  })

  it('stays an intersection where a literal would have to be held to its properties', () => {
    const literal: Schema = { type: 'object', const: { size: 1 } }
    const small: Schema = { type: 'object', properties: { size: { type: 'number', maximum: 0 } } }
    const allOf = [literal, small]
    expect(apply({ allOf })).toStrictEqual({ schema: { allOf, ...OPEN }, warnings: [] })
  })

  // Elysia would fill in the default of the other member, which the literal refuses.
  it('writes a literal alone that the other members take with all that is in it', () => {
    const [one, two] = [{ size: 1 }, { size: 2, name: 'b' }]
    const others: Schema = {
      type: 'object',
      properties: { size: { type: 'integer', maximum: 1 }, name: { type: 'string', default: 'a' } },
    }
    for (const allOf of [
      [{ const: one }, others],
      [others, { enum: [one, two] as never }],
    ]) {
      const schema: Schema = { ...others, enum: [one] as never }
      expect(apply({ allOf })).toStrictEqual({ schema, warnings: [] })
    }
    // What that says of the literal is not read.
    const allOf = [{ const: one }, { ...others, unevaluatedProperties: false }]
    expect(apply({ allOf })).toStrictEqual({ schema: { allOf }, warnings: [] })
  })

  it('stays an intersection where a property would be a copy of the object it is in', () => {
    const boss = (own: Schema): Schema => ({ type: 'object', properties: { boss: own } })
    const phone: Schema = { type: 'object', properties: { phone: { type: 'string' } } }
    const allOf = [to('Person'), boss(to('It'))]
    const { schema } = apply({ allOf }, { Person: boss(phone) })
    expect(schema).toStrictEqual({ allOf })
    expect(apply({ allOf }, { Person: boss(boss(phone)) }).schema).toStrictEqual({ allOf })
  })

  it('keeps the checks beside a transform that only one of two declarations has', () => {
    const own: Schema = { type: 'string', 'x-transform': 't.Transform(t.String())' }
    const allOf = [own, { type: 'string', minLength: 2 } as const].map((n): Schema => ({
      type: 'object',
      properties: { n },
    }))
    expect(apply({ allOf }).schema).toStrictEqual({ allOf })
  })

  it('refers to a component whose copy would be too deep for what it says further inside', () => {
    const extending = (name: string, properties: Schema['properties']): Schema => ({
      allOf: [to(name), { type: 'object', properties }],
    })
    const object = (properties: Schema['properties']): Schema => ({ type: 'object', properties })
    const { schema, warnings } = apply(extending('Base', { total: { type: 'number' } }), {
      Address: object({ floor: { ...to('Count'), maximum: 5 } }),
      Customer: object({ address: extending('Address', { zip: { type: 'string' } }) }),
      Base: object({ customer: extending('Customer', { vat: { type: 'string' } }) }),
    })
    const address = schema?.properties?.customer?.properties?.address
    expect(address?.allOf?.[0]).toStrictEqual(to('Address'))
    expect(warnings).toStrictEqual([])
  })

  it('refers to a component whose copy would hold a copy of the schema it is in', () => {
    const object = (properties: Schema['properties']): Schema => ({ type: 'object', properties })
    const author: Schema = { allOf: [to('User'), object({ role: { type: 'string' } })] }
    const { schema, warnings } = apply(object({ text: { type: 'string' }, author }), {
      User: object({ pinned: { ...to('It'), required: ['text'] } }),
    })
    expect(schema?.properties?.author).toStrictEqual({ ...author, ...OPEN })
    expect(warnings).toStrictEqual([])
  })

  it('refers to it beside a union as well', () => {
    const object = (properties: Schema['properties']): Schema => ({ type: 'object', properties })
    const oneOf = [object({ cash: { type: 'boolean' } }), object({ card: { type: 'string' } })]
    const allOf = [to('Base'), object({ total: { type: 'number' } }), { oneOf }]
    const { schema, warnings } = apply(
      { allOf },
      {
        Address: object({ floor: { ...to('Count'), maximum: 5 } }),
        Customer: object({ address: { ...to('Address'), required: ['floor'] } }),
        Base: object({ customer: { ...to('Customer'), required: ['address'] } }),
      },
    )
    expect(schema).toStrictEqual({ allOf, ...OPEN })
    expect(warnings).toStrictEqual([])
  })

  it('keeps an example given for the schema as a whole, whatever its format', () => {
    const Mail: Schema = { type: 'string', format: 'email', example: 'a@b.c' }
    const example = 'x@y.z'
    expect(apply({ ...to('Mail'), maxLength: 9, example }, { Mail }).schema?.example).toBe(example)
    expect(
      apply({ allOf: [{ example }, to('Mail'), { maxLength: 9 }] }, { Mail }).schema?.example,
    ).toBe(example)
  })

  it('requires what another member of an allOf declares', () => {
    const tagged: Schema = {
      type: 'object',
      properties: { tag: { type: 'string' } },
      required: ['tag', 'born'],
    }
    expect(apply({ allOf: [to('Pet'), tagged] }).schema?.required).toStrictEqual([
      'name',
      'tag',
      'born',
    ])
  })

  it.each<[string, Schema]>([
    ['a reference with a description', { ...to('Pet'), description: 'a pet', nullable: true }],
    ['a reference that repeats its type', { ...to('Pet'), type: 'object' }],
    ['one reference in an allOf', { allOf: [to('Pet')], description: 'a pet' }],
    ['a component in a property', { type: 'object', properties: { pet: to('Pet') } }],
    // Written on a property as on a parameter, it lists no name.
    ['a required that is no list', { ...to('Pet'), required: true } as unknown as Schema],
    ['a keyword left empty', { ...to('Pet'), properties: null } as unknown as Schema],
    [
      'strings of two formats',
      {
        allOf: [
          { type: 'string', format: 'email' },
          { type: 'string', format: 'uuid' },
        ],
      },
    ],
    ['an enum and a format', { allOf: [to('Host'), { type: 'string', format: 'ipv4' }] }],
    ['a not', { allOf: [to('Rate'), { not: { const: 5 } }] }],
    ['a not of a nullable integer', { allOf: [to('Maybe'), { not: { const: 0 } }] }],
    ['a union and a type', { allOf: [to('Either'), { type: 'string' }] }],
  ])('returns %s as it is', (_, schema) => {
    const { schema: joined, warnings } = apply(schema, {
      Host: { type: 'string', enum: ['127.0.0.1', 'localhost'] },
      Rate: { type: 'number' },
      Maybe: { type: ['integer', 'null'] },
      Either: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
    })
    expect(joined).toBe(schema)
    expect(warnings).toStrictEqual([])
  })

  // Elysia closes the object otherwise, which refuses the undeclared keys that it removes elsewhere.
  it('marks an intersection of an object with a not', () => {
    const allOf = [to('Pet'), { not: { required: ['born'] } }]
    expect(apply({ allOf })).toStrictEqual({ schema: { allOf, ...OPEN }, warnings: [] })
  })

  // TypeBox hands a list in an intersection over as an object where anything beside it is converted.
  it('leaves out a not beside a list', () => {
    const list: Schema = { type: 'array', items: { type: 'string' } }
    expect(apply({ allOf: [list, { not: { contains: { const: 'x' } } }] })).toStrictEqual({
      schema: list,
      warnings: [
        '[asphodelos] not written with other keywords is left out: they cannot be generated as one schema',
      ],
    })
  })

  it('leaves out a not that would refuse more, as a part of it is left out', () => {
    const not: Schema = { allOf: [{ required: ['a'] }, { not: { required: ['b'] } }] }
    expect(apply({ type: 'object', not })).toStrictEqual({
      schema: { type: 'object' },
      warnings: [
        '[asphodelos] required written with other keywords is left out: they cannot be generated as one schema',
        '[asphodelos] a not is left out with it, as it would refuse more then',
      ],
    })
  })

  it('keeps what is joined where it cannot be intersected with a union', () => {
    const union: Schema = { anyOf: [{ type: 'integer' }, { type: 'string' }] }
    const { schema, warnings } = apply({
      description: 'x',
      allOf: [to('Count'), { maximum: 5 }, union],
    })
    expect(schema).toStrictEqual({ type: 'integer', minimum: 0, maximum: 5, description: 'x' })
    expect(warnings).toStrictEqual([
      '[asphodelos] anyOf written with Count is left out: they cannot be generated as one schema',
    ])
  })

  it('joins the members beside a union and intersects them with it', () => {
    const union: Schema = {
      oneOf: [{ required: ['a'], properties: { a: {} } }, { type: 'object' }],
    }
    const tagged: Schema = { type: 'object', properties: { tag: {} }, required: ['tag', 'born'] }
    const { schema, warnings } = apply({ description: 'x', allOf: [to('Pet'), union, tagged] })
    expect(schema).toStrictEqual({
      description: 'x',
      allOf: [
        {
          type: 'object',
          required: ['name', 'tag', 'born'],
          properties: { ...SCHEMAS.Pet?.properties, tag: {} },
        },
        union,
      ],
      ...OPEN,
    })
    expect(warnings).toStrictEqual([])
  })

  // The generators read nothing beside a union.
  it.each<[string, Schema, Schema]>([
    [
      'an object whose branches require one of its properties',
      { ...TAGGED, anyOf: [{ required: ['tag'] }, { required: ['id'] }] },
      {
        type: 'object',
        anyOf: [
          { ...TAGGED, required: ['tag'] },
          { ...TAGGED, required: ['id'] },
        ],
      },
    ],
    [
      'an object whose branches say more, that is open for what they declare only',
      {
        ...TAGGED,
        required: ['tag'],
        additionalProperties: false,
        description: 'x',
        'x-oneOf-message': 'one of them',
        oneOf: [
          { title: 'A', properties: { a: {} }, required: ['a'] },
          { type: 'object', properties: { tag: { minLength: 2 } } },
        ],
      },
      {
        type: 'object',
        description: 'x',
        'x-oneOf-message': 'one of them',
        oneOf: [
          {
            title: 'A',
            type: 'object',
            properties: { ...TAGGED.properties, a: {} },
            required: ['tag', 'a'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: { tag: { type: 'string', minLength: 2 } },
            required: ['tag'],
            additionalProperties: false,
          },
        ],
      },
    ],
    [
      'a type and a bound',
      { type: ['integer', 'null'], minimum: 1, anyOf: [{ maximum: 3 }, { minimum: 7 }] },
      {
        type: 'integer',
        nullable: true,
        anyOf: [
          { type: 'integer', minimum: 1, maximum: 3 },
          { type: 'integer', minimum: 7 },
        ],
      },
    ],
    [
      'a type for branches without one, but no more for `null`',
      { type: 'string', maxLength: 9, anyOf: [{ format: 'uuid' }, { type: 'null' }] },
      {
        type: 'string',
        anyOf: [{ type: 'string', format: 'uuid', maxLength: 9 }, { type: 'null' }],
      },
    ],
    [
      // Elysia would keep undeclared keys in an intersection, and read no date.
      'an object whose branches are components',
      { ...TAGGED, nullable: true, required: ['tag'], oneOf: [to('Pet'), { type: 'null' }] },
      {
        type: 'object',
        nullable: true,
        oneOf: [
          {
            type: 'object',
            properties: { ...TAGGED.properties, ...SCHEMAS.Pet?.properties },
            required: ['tag', 'name'],
          },
          { type: 'null' },
        ],
      },
    ],
    [
      'other types than an object',
      { ...TAGGED, type: ['object', 'string'], anyOf: [to('Name'), to('Pet')] },
      {
        type: ['object', 'string'],
        anyOf: [
          { ...SCHEMAS.Name, ...TAGGED, type: 'string' },
          {
            type: 'object',
            properties: { ...TAGGED.properties, ...SCHEMAS.Pet?.properties },
            required: ['name'],
          },
        ],
      },
    ],
  ])('writes into each branch of a union what is beside it: %s', (_, schema, written) => {
    expect(apply(schema)).toStrictEqual({ schema: written, warnings: [] })
  })

  // Nothing else than an intersection holds a value to a `not` as well.
  it('intersects an object with the not beside it', () => {
    const not: Schema = { required: ['a', 'b'] }
    const message = { 'x-not-message': 'not both' }
    expect(apply({ ...TAGGED, not, ...message, title: 'x' })).toStrictEqual({
      schema: { title: 'x', allOf: [TAGGED, { not, ...message }], ...OPEN },
      warnings: [],
    })
  })

  it('says what is not read beside a union', () => {
    const left = (what: string, name = 'other keywords') =>
      `[asphodelos] ${what} written with ${name} is left out: they cannot be generated as one schema`
    // Such a document means the type of each branch, and the other one is held to what it can be.
    const list: Schema = { type: 'array', items: { type: 'string' } }
    expect(apply({ ...list, oneOf: [{ type: 'object' }, { maxItems: 2 }] })).toStrictEqual({
      schema: { type: 'array', oneOf: [{ type: 'object' }, { ...list, maxItems: 2 }] },
      warnings: [left('items')],
    })
    const Closed: Schema = { type: 'object', properties: { a: {} }, additionalProperties: false }
    const Either: Schema = { anyOf: [to('Pet'), to('Owner')] }
    for (const name of ['Name', 'Closed', 'Either']) {
      const schema: Schema = { ...TAGGED, oneOf: [to(name), { type: 'null' }] }
      expect(apply(schema, { Closed, Either })).toStrictEqual({
        schema,
        warnings: [left('properties', name)],
      })
    }
    const both: Schema = { oneOf: [to('Pet')], anyOf: [{ required: ['name'] }], not: {} }
    expect(apply(both)).toStrictEqual({ schema: both, warnings: [left('anyOf, not')] })
  })

  it.each<[string, Schema]>([
    ['is a component', { type: 'object', oneOf: [to('Pet'), to('Owner')] }],
    ['requires the same', { type: 'object', required: ['name'], oneOf: [to('Pet')] }],
    ['says so itself', { type: 'string', anyOf: [{ type: 'string', maxLength: 2 }] }],
    ['is any value', { description: 'x', anyOf: [{}, to('Pet')] }],
    ['is not there', { ...TAGGED, oneOf: [] }],
  ])('leaves a union beside a type alone where a branch %s', (_, schema) => {
    expect(apply(schema)).toStrictEqual({ schema, warnings: [] })
  })

  // At the top of a body or a response Elysia closes each object, which refuses what another
  // declares then. The schema says so for `t.Intersect` to keep them open.
  it.each<[string, readonly Schema[], boolean]>([
    ['a branch declares more', [to('Pet'), { oneOf: [TAGGED, to('Owner')] }], true],
    ['a branch is an object without any', [to('Pet'), { anyOf: [{ type: 'object' }] }], true],
    ['a branch is a component with a union', [to('Pet'), { anyOf: [to('Kinds')] }], true],
    ['a branch is a map', [to('Pet'), { anyOf: [{ additionalProperties: TAGGED }] }], true],
    [
      'a branch allows any other',
      [to('Pet'), { anyOf: [{ ...SCHEMAS.Pet, additionalProperties: true }] }],
      true,
    ],
    ['a branch cannot be read', [to('Pet'), { anyOf: [to('Owner/properties/pet')] }], true],
    ['the branches only require', [to('Pet'), { anyOf: [{ required: ['born'] }] }], false],
    ['they declare the same', [to('Pet'), { anyOf: [SCHEMAS.Pet ?? {}] }], false],
    ['all are maps', [to('Tagged'), { anyOf: [{ additionalProperties: TAGGED }] }], false],
    ['none is an object', [{ anyOf: [to('Count'), to('Name')] }, { oneOf: [to('Name')] }], false],
  ])('marks an intersection with a union where %s', (_, allOf, isOpen) => {
    const Kinds: Schema = { oneOf: [TAGGED, to('Kinds')] }
    const Tagged: Schema = { type: 'object', additionalProperties: TAGGED }
    const { schema } = apply({ allOf }, { Kinds, Tagged })
    expect(schema).toEqual({ allOf, ...(isOpen ? OPEN : {}) })
  })

  it('keeps what a member with nothing to check says of the schema', () => {
    expect(apply({ allOf: [to('Count'), { description: 'how many' }] }).schema).toStrictEqual({
      ...to('Count'),
      description: 'how many',
    })
    expect(
      apply({ allOf: [{ type: 'integer' }, { minimum: 1 }, { default: 7 }] }).schema,
    ).toStrictEqual({ type: 'integer', minimum: 1, default: 7 })
    expect(
      apply({ title: 'Pet', allOf: [{ title: 'It' }, to('Pet'), { type: 'object' }] }).schema,
    ).toStrictEqual({ ...to('Pet'), title: 'Pet' })
  })

  // The generators read no `default` beside a reference.
  it('copies a component to give it the default of an allOf', () => {
    const members = [to('Count'), { description: 'how many' }]
    const joined = { ...SCHEMAS.Count, description: 'how many', default: 7 }
    expect(apply({ allOf: members, default: 7 }).schema).toStrictEqual(joined)
    expect(apply({ allOf: [...members, { default: 7 }] }).schema).toStrictEqual(joined)
    const Either: Schema = { oneOf: [{ type: 'string' }, { type: 'integer' }] }
    const union: Schema = { allOf: [to('Either'), { description: 'any' }], default: 'x' }
    expect(apply(union, { Either }).schema).toBe(union)
  })

  it.each<[string, Schema, Schema]>([
    ['is wider than', { type: ['number', 'null'], minimum: 1 }, { type: 'integer', minimum: 1 }],
    ['refuses no null for', { type: 'integer', nullable: true }, { type: 'integer' }],
    ['does not name', { minimum: 1 }, { type: 'integer', minimum: 1 }],
  ])('reads a type in a member of an allOf that the component %s', (_, Rate, joined) => {
    expect(apply({ allOf: [to('Rate'), { type: 'integer' }] }, { Rate }).schema).toStrictEqual(
      joined,
    )
  })

  it('reads a type beside an allOf that names none', () => {
    expect(apply({ type: 'string', allOf: [{ minLength: 1 }] }).schema).toStrictEqual({
      type: 'string',
      minLength: 1,
    })
    const [a, b]: readonly Schema[] = ['a', 'b'].map((name) => ({
      type: 'object',
      properties: { [name]: { type: 'string' } },
    }))
    expect(apply({ type: 'object', allOf: [a ?? {}, b ?? {}] }).schema).toStrictEqual({
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
    })
  })

  it('uses a verbatim transform for the whole schema', () => {
    const transform = { 'x-transform': 't.String()' }
    expect(apply({ ...to('Count'), maximum: 5, ...transform }).warnings).toStrictEqual([])
    expect(
      apply({ allOf: [{ type: 'string' }, { minLength: 1 }, transform] }).schema?.['x-transform'],
    ).toBe('t.String()')
  })

  it.each<[string, Schema, boolean]>([
    ['the schema says so', { ...to('Count'), maximum: 5, nullable: true }, true],
    ['its types name null', { ...to('Count'), maximum: 5, type: ['integer', 'null'] }, true],
    ['the component is', { ...to('Maybe'), maximum: 5 }, true],
    ['the component is, around another', { ...to('Around'), maximum: 5 }, true],
    ['a member is', { allOf: [{ ...to('Count'), nullable: true }, { maximum: 5 }] }, true],
    ['the component is, but an enum is not', { ...to('Maybe'), enum: [1, 2] }, false],
    ['neither is', { ...to('Count'), maximum: 5 }, false],
  ])('is nullable where %s', (_, schema, isNullable) => {
    const { schema: joined } = apply(schema, {
      Maybe: { type: ['integer', 'null'] },
      Around: { nullable: true, allOf: [to('Count')] },
    })
    expect(joined?.type).toBe('integer')
    expect(joined?.nullable).toBe(isNullable ? true : undefined)
  })

  it('keeps a default and the examples of the component only while they fit', () => {
    const Size: Schema = { type: 'integer', default: 8, example: 3, examples: [8, 4] }
    expect(apply({ ...to('Size'), maximum: 5 }, { Size }).schema).toStrictEqual({
      type: 'integer',
      maximum: 5,
      example: 3,
      examples: [4],
    })
    expect(apply({ ...to('Size'), maximum: 3 }, { Size }).schema).not.toHaveProperty('examples')
    expect(apply({ ...to('Size'), maximum: 9 }, { Size }).schema?.default).toBe(8)
    expect(apply({ ...to('Count'), maximum: 5, default: 8 }).schema).not.toHaveProperty('default')
  })

  it('keeps a default that leaves the required properties to their own', () => {
    const Theme: Schema = {
      type: 'object',
      required: ['theme'],
      properties: { theme: { type: 'string', default: 'dark' } },
    }
    const allOf = [to('Theme'), { type: 'object', properties: { size: {} } } as const]
    expect(apply({ allOf, default: {} }, { Theme }).schema?.default).toStrictEqual({})
    expect(apply({ allOf, example: {} }, { Theme }).schema).not.toHaveProperty('example')
  })

  it('leaves out a null default where null is refused', () => {
    const Maybe: Schema = { type: ['integer', 'null'], default: null }
    expect(apply({ ...to('Maybe'), maximum: 5 }, { Maybe }).schema).toHaveProperty('default', null)
    expect(
      apply({ ...to('Maybe'), type: 'integer', maximum: 5 }, { Maybe }).schema,
    ).not.toHaveProperty('default')
  })

  it('counts the characters of a literal, not its code units', () => {
    const Mood: Schema = { type: 'string', enum: ['😀', 'ab'] }
    expect(apply({ ...to('Mood'), maxLength: 1 }, { Mood }).schema?.enum).toStrictEqual(['😀'])
    expect(apply({ ...to('Mood'), pattern: '^.$' }, { Mood }).schema?.enum).toStrictEqual(['😀'])
  })

  it('counts the steps of a fraction', () => {
    expect(
      apply(
        { ...to('Rate'), multipleOf: 0.1 },
        { Rate: { type: 'number', enum: [0.3, 0.7, 0.75] } },
      ).schema?.enum,
    ).toStrictEqual([0.3, 0.7])
  })

  // Read apart from the component, the keyword would refuse the component's own properties.
  it('closes a copy of the component with additionalProperties beside it', () => {
    expect(apply({ ...to('Pet'), additionalProperties: false }).schema).toStrictEqual({
      ...SCHEMAS.Pet,
      additionalProperties: false,
    })
  })

  it.each<[string, readonly Schema[]]>([
    ['first', [to('Closed'), to('Open')]],
    ['last', [to('Open'), to('Closed')]],
  ])('does not open a closed component listed %s', (_, allOf) => {
    const { schema, warnings } = apply(
      { allOf, required: ['id'] },
      {
        Open: { type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } } },
        Closed: {
          type: 'object',
          properties: { id: { type: 'string' } },
          additionalProperties: false,
        },
      },
    )
    expect(schema).toStrictEqual({ allOf })
    expect(warnings).toHaveLength(1)
  })

  // Read strictly, it would also hold for the properties of the component it is written beside,
  // also where that component is met a second time.
  it('starts additionalProperties past the properties of the component it is beside', () => {
    const Lists: Schema = {
      ...to('Pet'),
      additionalProperties: { type: 'array', items: { type: 'string' } },
    }
    const { schema, warnings } = apply(
      { ...to('Both'), required: ['born'] },
      { Lists, Both: { allOf: [to('Pet'), to('Lists')] } },
    )
    expect(schema).toStrictEqual({
      ...SCHEMAS.Pet,
      required: ['name', 'born'],
      additionalProperties: { type: 'array', items: { type: 'string' } },
    })
    expect(warnings).toStrictEqual([])
  })

  it('joins an object whose message is given in a transform', () => {
    const Dependent: Schema = {
      type: 'object',
      properties: { a: { type: 'string' } },
      dependentRequired: { a: ['b'] },
      'x-dependentRequired-message': 'a needs b',
    }
    const own: Schema = { type: 'object', properties: { b: { type: 'string' } } }
    expect(apply({ allOf: [to('Dependent'), own] }, { Dependent }).schema).toStrictEqual({
      ...Dependent,
      properties: { ...Dependent.properties, ...own.properties },
    })
  })

  it('tells a property named like what every object inherits from a declared one', () => {
    const Closed: Schema = { type: 'object', properties: { a: {} }, additionalProperties: false }
    const inherited: Schema = { type: 'string' }
    const keywords: Schema = { properties: { constructor: inherited } }
    expect(apply({ ...to('Closed'), ...keywords }, { Closed }).warnings).toHaveLength(1)
    expect(Object.keys(apply({ ...to('Pet'), ...keywords }).schema?.properties ?? {})).toContain(
      'constructor',
    )
    expect(apply({ ...to('toString'), maxLength: 3 }).schema).toStrictEqual(to('toString'))
  })

  it('takes the message of a keyword from the side whose value is kept', () => {
    const Few: Schema = { ...SCHEMAS.Count, 'x-maximum-message': 'at most 10' }
    const message = (keywords: Schema) =>
      apply({ ...to('Few'), ...keywords }, { Few }).schema?.['x-maximum-message']
    expect(message({ maximum: 5 })).toBeUndefined()
    expect(message({ maximum: 5, 'x-maximum-message': 'at most 5' })).toBe('at most 5')
    expect(message({ maximum: 20, 'x-maximum-message': 'at most 20' })).toBe('at most 10')
  })

  it('takes the message of a value that both sides make from the side that has one', () => {
    const Known: Schema = { ...SCHEMAS.Color, 'x-enum-message': 'bad color' }
    const message = (keywords: Schema) =>
      apply({ ...to('Known'), enum: ['red', 'black'], ...keywords }, { Known }).schema?.[
        'x-enum-message'
      ]
    expect(message({})).toBe('bad color')
    expect(message({ 'x-enum-message': 'red only' })).toBe('red only')
  })

  it('keeps the message of a const', () => {
    const only: Schema = { const: 'red', 'x-const-message': 'red only' }
    expect(apply({ allOf: [to('Color'), only] }).schema).toStrictEqual({
      type: 'string',
      enum: ['red'],
      'x-const-message': 'red only',
      'x-enum-message': 'red only',
    })
  })

  it('reads what a string starts with, includes and ends with as a pattern', () => {
    const Code: Schema = { type: 'string', 'x-startsWith': 'A' }
    expect(apply({ ...to('Code'), maxLength: 3 }, { Code }).schema).toStrictEqual({
      type: 'string',
      pattern: '^A',
      maxLength: 3,
    })
    expect(apply({ ...to('Name'), 'x-endsWith': 'z' }).schema).toStrictEqual({
      type: 'string',
      minLength: 1,
      pattern: 'z$',
    })
    const { pattern = '' } =
      apply({ allOf: [to('Code'), { type: 'string', 'x-endsWith': 'z' }] }, { Code }).schema ?? {}
    expect(['Az', 'Ab', 'bz'].map((value) => new RegExp(pattern, 'u').test(value))).toStrictEqual([
      true,
      false,
      false,
    ])
  })

  // Enforced with a message, in a transform around the object.
  it('joins what the presence of a property requires', () => {
    const Dependent: Schema = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
      dependentRequired: { a: ['b'] },
      'x-dependentRequired-message': 'a needs b',
    }
    const needs = (dependentRequired: Schema['dependentRequired']) =>
      apply({ ...to('Dependent'), dependentRequired }, { Dependent }).schema
    expect(needs({ b: ['a'] })).toStrictEqual({
      ...Dependent,
      dependentRequired: { a: ['b'], b: ['a'] },
    })
    expect(needs({ a: ['c'] })?.dependentRequired).toStrictEqual({ a: ['b', 'c'] })
  })

  // What has no one schema is left out, as it was before, and said so.
  it.each<[string, Schema, string]>([
    ['another format', { ...to('Email'), format: 'uuid' }, 'format written with Email'],
    // A back reference is counted within its own pattern.
    ['a back reference', { ...to('Slug'), pattern: '(b)\\1' }, 'pattern written with Slug'],
    // An enum is checked without the format beside it.
    ['an enum of a format', { ...to('Email'), enum: ['a@b.c'] }, 'enum written with Email'],
    // A date is read without the checks of a string.
    ['a date', { ...to('Slug'), format: 'date' }, 'format written with Slug'],
    ['the length of a date', { ...to('Day'), maxLength: 9 }, 'maxLength written with Day'],
    ['a union', { ...to('Either'), maxLength: 3 }, 'maxLength written with Either'],
    [
      'a closed object',
      { ...to('Closed'), properties: { b: {} } },
      'properties written with Closed',
    ],
    ['no common member', { ...to('Color'), enum: ['black'] }, 'enum written with Color'],
    ['a not', { ...to('Name'), not: { const: 'x' } }, 'not written with Name'],
    ['a verbatim transform', { ...to('Custom'), maxLength: 3 }, 'maxLength written with Custom'],
    [
      'another type',
      { allOf: [to('Count'), { type: 'string', maxLength: 3 }] },
      'maxLength written with Count',
    ],
  ])('leaves out %s, with a warning', (_, schema, reported) => {
    const { schema: joined, warnings } = apply(schema, {
      Email: { type: 'string', format: 'email' },
      Slug: { type: 'string', pattern: '^a' },
      Day: { type: 'string', format: 'date' },
      Either: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
      Closed: { type: 'object', properties: { a: {} }, additionalProperties: false },
      Custom: { type: 'string', 'x-transform': 't.String()' },
    })
    expect(Object.keys(joined ?? {})).toStrictEqual(['$ref'])
    expect(warnings).toStrictEqual([
      `[asphodelos] ${reported} is left out: they cannot be generated as one schema`,
    ])
  })

  // Main merged scalars without a component, so no app had to load an intersection of them; a
  // number in one does not load where it arrives as text.
  it('keeps one of two scalars that contradict each other', () => {
    const allOf: readonly Schema[] = [{ type: 'number' }, { type: 'string', enum: ['a', 'b'] }]
    expect(apply({ allOf })).toStrictEqual({
      schema: { type: 'number' },
      warnings: [
        '[asphodelos] enum written with other keywords is left out: they cannot be generated as one schema',
      ],
    })
  })

  // The intersection stays, and checks what each member gives a type.
  it.each<[string, Schema, string]>([
    [
      'requires a property that it types otherwise',
      {
        type: 'object',
        properties: { tag: { type: 'string' } },
        required: ['born'],
        additionalProperties: { type: 'integer' },
      },
      'required',
    ],
    [
      'narrows a property of a closed component',
      {
        type: 'object',
        properties: { name: { maxLength: 9 }, tag: { type: 'string' } },
        additionalProperties: false,
      },
      'properties',
    ],
  ])('reports what an intersection does not check of a member that %s', (_, member, keyword) => {
    const listed: Schema = { allOf: [to('Pet'), member] }
    const { schema, warnings } = apply(listed)
    expect(schema).toStrictEqual({ ...listed, ...OPEN })
    expect(warnings).toStrictEqual([
      `[asphodelos] ${keyword} written with Pet is left out: they cannot be generated as one schema`,
    ])
  })

  // `Mixed` allows no `n`: an integer that is a string. It stays the intersection that refuses it.
  it('leaves out the keywords of members that contradict each other', () => {
    const Mixed: Schema = {
      allOf: [
        { type: 'object', properties: { n: { type: 'integer' }, name: { type: 'string' } } },
        { type: 'object', additionalProperties: { type: 'string' } },
      ],
    }
    const { schema, warnings } = apply({ ...to('Mixed'), required: ['name'] }, { Mixed })
    expect(schema).toStrictEqual(to('Mixed'))
    expect(warnings).toStrictEqual([
      '[asphodelos] required written with Mixed is left out: they cannot be generated as one schema',
    ])
  })

  // An intersection of objects does not load in a query, and beside a `$ref` there was none.
  it('joins a component with the allOf beside it, or leaves that out', () => {
    const schemas: { readonly [name: string]: Schema } = {
      Paging: { type: 'object', properties: { page: { type: 'integer' } } },
      Either: { oneOf: [to('Pet'), to('Owner')] },
    }
    expect(
      Object.keys(
        apply({ ...to('Owner'), allOf: [to('Paging')] }, schemas).schema?.properties ?? {},
      ),
    ).toStrictEqual(['pet', 'page'])
    expect(apply({ ...to('Owner'), allOf: [to('Either')] }, schemas)).toStrictEqual({
      schema: to('Owner'),
      warnings: [
        '[asphodelos] Either written with Owner, Either is left out: they cannot be generated as one schema',
      ],
    })
  })

  it.each<[string, readonly Schema[], string]>([
    [
      'keywords without a type',
      [to('Id'), { minLength: 2 }, { maxLength: 4 }],
      'minLength, maxLength written with Id',
    ],
    [
      'a property that only the union gives a type',
      [to('Kinds'), { type: 'object', properties: { name: { maxLength: 4 } } }],
      'properties written with Kinds',
    ],
  ])('reports beside a union %s', (_, allOf, reported) => {
    const { schema, warnings } = apply(
      { allOf },
      { Id: { oneOf: [{ type: 'string' }, { type: 'integer' }] }, Kinds: { anyOf: [to('Pet')] } },
    )
    expect(schema).toStrictEqual(allOf.length > 2 ? to('Id') : { allOf, ...OPEN })
    expect(warnings).toStrictEqual([
      `[asphodelos] ${reported} is left out: they cannot be generated as one schema`,
    ])
  })

  it('does not copy a component into itself', () => {
    const Node: Schema = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        next: { $ref: '#/components/schemas/Node', required: ['id'] },
      },
    }
    const outside = apply({ $ref: '#/components/schemas/Node', required: ['id'] }, { Node })
    expect(outside.schema?.required).toStrictEqual(['id'])
    expect(outside.schema?.properties?.next).toStrictEqual({
      $ref: '#/components/schemas/Node',
    })
    expect(outside.warnings).toStrictEqual([
      '[asphodelos] required written with Node is left out: they cannot be generated as one schema',
    ])
  })

  it('copies a component again into a property written beside it', () => {
    const friend: Schema = { ...to('Pet'), required: ['born'] }
    const { schema, warnings } = apply({ ...to('Pet'), properties: { friend } })
    expect(schema?.properties?.friend?.required).toStrictEqual(['name', 'born'])
    expect(warnings).toStrictEqual([])
  })

  // Every copy would hold a copy of each component it names, and the document grow without end.
  it('copies components into one another only so deep', () => {
    const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']
    const All = Object.fromEntries(
      names.map((name): [string, Schema] => {
        const others = names.filter((other) => other !== name)
        const required = others.map((other) => [other, { ...to(other), required: ['id'] }])
        const properties = { id: { type: 'string' }, ...Object.fromEntries(required) }
        return [name, { type: 'object', properties }]
      }),
    )
    const { schema, warnings } = apply({ ...to('A'), required: ['id'] }, All)
    const deep = schema?.properties?.B?.properties?.C
    expect(deep?.required).toStrictEqual(['id'])
    expect(deep?.properties?.D).toStrictEqual(to('D'))
    expect(warnings).toContain(
      '[asphodelos] required written with D is left out: they cannot be generated as one schema',
    )
  })

  // What another component declares with a copy of itself is no further into what is written here.
  it('ends where two components lead back to one another through a nested allOf', () => {
    const object = (properties: Schema['properties']): Schema => ({ type: 'object', properties })
    const within = object({ c: object({ a: to('S') }) })
    const { schema } = apply(
      { allOf: [to('S'), object({ a: { minProperties: 1 } })] },
      { S: { allOf: [to('T')] }, T: object({ a: { allOf: [to('T'), within] }, c: to('T') }) },
    )
    expect(schema?.properties?.a).toHaveProperty('minProperties', 1)
  })

  it('reads a component once, however many ways lead to it', () => {
    const levels = Array.from({ length: 40 }, (_, level): [string, Schema] => {
      const next = [to(`L${level + 1}`), to(`R${level + 1}`)]
      return [`L${level}`, { allOf: next }]
    })
    const Diamond = Object.fromEntries([
      ...levels,
      ...levels.map(([name, schema]): [string, Schema] => [name.replace('L', 'R'), schema]),
      ['L40', { type: 'object', properties: { id: { type: 'string' } } }],
      ['R40', { type: 'object', properties: { tag: { type: 'string' } } }],
    ] satisfies [string, Schema][])
    expect(apply({ ...to('L0'), required: ['id'] }, Diamond).schema).toStrictEqual({
      type: 'object',
      properties: { id: { type: 'string' }, tag: { type: 'string' } },
      required: ['id'],
    })
  })

  it('leaves data and names that look like keywords alone', () => {
    const looksLike = { allOf: [to('Count'), { maximum: 5 }] }
    const schema = {
      type: 'object',
      example: looksLike,
      default: looksLike,
      'x-note': looksLike,
      properties: {
        allOf: { type: 'array' },
        $ref: { type: 'string' },
        maximum: { type: 'number' },
      },
    } as unknown as Schema
    expect(apply(schema).schema).toBe(schema)
  })

  it('reaches every schema of the document', () => {
    const schema = { ...to('Count'), maximum: 5 }
    const content = { 'application/json': { schema } }
    const joined = applyTogether({
      paths: {
        '/x': {
          post: {
            parameters: [{ name: 'q', in: 'query', schema }],
            requestBody: { content },
            responses: { '200': { description: 'OK', content, headers: { 'x-n': { schema } } } },
          },
        },
      },
      components: { schemas: SCHEMAS, parameters: { P: { name: 'p', in: 'query', schema } } },
    } as unknown as OpenAPI)
    expect(JSON.stringify(joined).match(/"minimum":0,"maximum":5/gu)).toHaveLength(5)
    expect(joined.components?.schemas?.Pet).toBe(SCHEMAS.Pet)
  })

  it('names a reference to no component by its pointer', () => {
    const pointer: Schema = { $ref: '#/components/schemas/Pet/properties/name' }
    expect(apply({ allOf: [pointer], maxLength: 3 })).toStrictEqual({
      schema: pointer,
      warnings: [
        '[asphodelos] maxLength written with #/components/schemas/Pet/properties/name is left out: they cannot be generated as one schema',
      ],
    })
  })

  it('leaves an allOf that is no list to the generators', () => {
    const slip = { allOf: { '3': { type: 'string' } }, maxLength: 3 } as unknown as Schema
    expect(apply(slip).schema).toBe(slip)
  })

  it('returns a document without components as it is', () => {
    const openAPI: OpenAPI = { openapi: '3.1.0', paths: {} }
    expect(applyTogether(openAPI)).toBe(openAPI)
  })
})
